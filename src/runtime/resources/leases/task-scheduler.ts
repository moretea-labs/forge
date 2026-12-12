import { randomUUID } from 'crypto';
import { join } from 'path';
import { controllerSystemRoot } from '../../../effects/controller-home';
import { withControllerLock } from '../../../effects/controller-locks';
import type { ResourceClaimSpec } from '../../execution/jobs/types';
import { readJsonFile, writeJsonAtomic } from '../../shared/json-files';
import { assertHostWorkCapacity, checkHostBuildCpu, hostBuildParallelism } from './host-build-admission';
import {
  acquireExecutionLeases,
  listAllActiveExecutionLeases,
  preemptExecutionLeases,
  releaseExecutionLeases,
  type ExpectedLeaseRef,
} from './store';
import type { ExecutionLease, LeaseAcquisitionOptions, LeaseAcquisitionResult } from './types';

export type ResourceTaskPriority = 'low' | 'normal' | 'high' | 'critical';
export type ResourceTaskStatus = 'queued' | 'running' | 'completed' | 'cancelled' | 'preempted' | 'superseded' | 'expired';

export const RESOURCE_TASK_PRIORITY_WEIGHTS: Readonly<Record<ResourceTaskPriority, number>> = Object.freeze({
  low: 10,
  normal: 50,
  high: 80,
  critical: 100,
});

const DEFAULT_TASK_TTL_MS = 10 * 60_000;
const DEFAULT_QUEUE_TIMEOUT_MS = 15 * 60_000;
const MAX_TERMINAL_HISTORY = 100;
const MAX_PREEMPTION_HISTORY = 50;
const QUEUE_LOCK_TIMEOUT_MS = 10_000;

export interface ResourcePreemptionRecord {
  taskId: string;
  repoId: string;
  ownerJobId: string;
  previousPriority: ResourceTaskPriority;
  preemptedByTaskId: string;
  preemptedByJobId: string;
  preemptedByPriority: ResourceTaskPriority;
  reason: string;
  preemptedAt: string;
  releasedLeaseCount: number;
}

export interface ResourceSupersessionRecord {
  taskId: string;
  repoId: string;
  ownerJobId: string;
  dedupKey: string;
  supersededByTaskId: string;
  supersededByJobId: string;
  reason: string;
  supersededAt: string;
  releasedLeaseCount: number;
}

export interface ResourceScheduledTask {
  schemaVersion: 1;
  taskId: string;
  repoId: string;
  ownerJobId: string;
  kind: string;
  title?: string;
  priority: ResourceTaskPriority;
  priorityScore: number;
  preemptible: boolean;
  status: ResourceTaskStatus;
  claims: ResourceClaimSpec[];
  ttlMs: number;
  queueTimeoutMs: number;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  startedAt?: string;
  completedAt?: string;
  leaseRefs?: ExpectedLeaseRef[];
  lastBlockers?: LeaseAcquisitionResult['blockers'];
  cancellation?: {
    reason: string;
    cancelledAt: string;
    releasedLeaseCount: number;
  };
  dedupKey?: string;
  pid?: number;
  processId?: string;
  preemption?: ResourcePreemptionRecord;
  supersession?: ResourceSupersessionRecord;
  metadata?: Record<string, unknown>;
}

interface ResourceTaskQueueState {
  schemaVersion: 1;
  updatedAt: string;
  tasks: ResourceScheduledTask[];
  recentPreemptions: ResourcePreemptionRecord[];
  recentSupersessions?: ResourceSupersessionRecord[];
}

export interface SubmitResourceTaskInput {
  taskId?: string;
  repoId: string;
  ownerJobId?: string;
  kind: string;
  title?: string;
  claims: ResourceClaimSpec[];
  priority?: ResourceTaskPriority;
  preemptible?: boolean;
  ttlMs?: number;
  queueTimeoutMs?: number;
  allowPreemption?: boolean;
  leaseOptions?: Omit<LeaseAcquisitionOptions, 'ttlMs'>;
  dedupKey?: string;
  supersedeExisting?: boolean;
  pid?: number;
  processId?: string;
  metadata?: Record<string, unknown>;
  nowMs?: number;
  onPreempt?: (preempted: ResourceScheduledTask) => void;
  onSupersede?: (superseded: ResourceScheduledTask) => void;
}

export interface SubmitResourceTaskResult {
  task: ResourceScheduledTask;
  admitted: boolean;
  leases: ExecutionLease[];
  blockers: LeaseAcquisitionResult['blockers'];
  preemptedTasks: ResourceScheduledTask[];
  supersededTasks: ResourceScheduledTask[];
  hostCapacity: ReturnType<typeof checkHostBuildCpu>;
  recommendedParallelism: number;
}

export interface ResourceSchedulerCleanupResult {
  checkedAt: string;
  expiredQueued: number;
  staleRunningCleaned: number;
  prunedTerminal: number;
  dispatchedTaskIds: string[];
  remainingQueued: number;
  remainingRunning: number;
}

export interface ResourceSchedulerTelemetry {
  checkedAt: string;
  hostCapacity: ReturnType<typeof checkHostBuildCpu>;
  hostBuildParallelism: number;
  counts: {
    queued: number;
    running: number;
    completed: number;
    cancelled: number;
    preempted: number;
    superseded: number;
    expired: number;
    totalTracked: number;
  };
  byPriority: Record<ResourceTaskPriority, { queued: number; running: number }>;
  activeLeasesCount: number;
  queuedTasks: ResourceScheduledTask[];
  runningTasks: ResourceScheduledTask[];
  recentPreemptions: ResourcePreemptionRecord[];
  recentSupersessions: ResourceSupersessionRecord[];
}

function queueStatePath(controllerHome: string): string {
  return join(controllerSystemRoot(controllerHome), 'execution-leases', 'queue', 'tasks.json');
}

function defaultQueueState(nowIso: string): ResourceTaskQueueState {
  return {
    schemaVersion: 1,
    updatedAt: nowIso,
    tasks: [],
    recentPreemptions: [],
    recentSupersessions: [],
  };
}

function readQueueState(controllerHome: string, nowIso: string): ResourceTaskQueueState {
  const state = readJsonFile<ResourceTaskQueueState | undefined>(queueStatePath(controllerHome), undefined);
  if (!state || state.schemaVersion !== 1 || !Array.isArray(state.tasks)) {
    return defaultQueueState(nowIso);
  }
  return {
    schemaVersion: 1,
    updatedAt: state.updatedAt || nowIso,
    tasks: state.tasks,
    recentPreemptions: Array.isArray(state.recentPreemptions) ? state.recentPreemptions : [],
    recentSupersessions: Array.isArray(state.recentSupersessions) ? state.recentSupersessions : [],
  };
}

function writeQueueState(controllerHome: string, state: ResourceTaskQueueState, nowIso: string): void {
  const active = state.tasks.filter((task) => task.status === 'queued' || task.status === 'running');
  const terminal = state.tasks
    .filter((task) => task.status !== 'queued' && task.status !== 'running')
    .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))
    .slice(0, MAX_TERMINAL_HISTORY);
  writeJsonAtomic(queueStatePath(controllerHome), {
    schemaVersion: 1,
    updatedAt: nowIso,
    tasks: [...active, ...terminal],
    recentPreemptions: state.recentPreemptions.slice(-MAX_PREEMPTION_HISTORY),
    recentSupersessions: (state.recentSupersessions ?? []).slice(-MAX_PREEMPTION_HISTORY),
  } satisfies ResourceTaskQueueState);
}

function withQueueLock<T>(controllerHome: string, owner: string, fn: () => T): T {
  return withControllerLock(
    controllerHome,
    { scope: 'global', resource: 'execution-leases-queue' },
    owner,
    fn,
    QUEUE_LOCK_TIMEOUT_MS,
  );
}

function toExpectedLeaseRefs(leases: readonly ExecutionLease[]): ExpectedLeaseRef[] {
  return leases.map((lease) => ({
    leaseId: lease.leaseId,
    fencingToken: lease.fencingToken,
    repoId: lease.repoId,
    checkoutId: lease.checkoutId,
    resourceKey: lease.resourceKey,
    ownerIdentityDigest: lease.ownerIdentityDigest,
  }));
}

function defaultPreemptible(priority: ResourceTaskPriority): boolean {
  return priority === 'low' || priority === 'normal';
}

function sortQueuedTasks(tasks: ResourceScheduledTask[]): ResourceScheduledTask[] {
  return [...tasks].sort((left, right) => {
    if (right.priorityScore !== left.priorityScore) return right.priorityScore - left.priorityScore;
    return Date.parse(left.createdAt) - Date.parse(right.createdAt);
  });
}

function isNonPreemptibleSystemBlocker(resourceKey: string): boolean {
  return (
    resourceKey === 'runtime-authority' ||
    resourceKey === 'repository-writer' ||
    resourceKey === 'controller-lock'
  );
}

function tryAdmitTask(
  controllerHome: string,
  state: ResourceTaskQueueState,
  task: ResourceScheduledTask,
  options: {
    allowPreemption: boolean;
    leaseOptions?: Omit<LeaseAcquisitionOptions, 'ttlMs'>;
    nowIso: string;
    onPreempt?: (preempted: ResourceScheduledTask) => void;
  },
): {
  admitted: boolean;
  leases: ExecutionLease[];
  blockers: LeaseAcquisitionResult['blockers'];
  preemptedTasks: ResourceScheduledTask[];
} {
  const leaseOpts: LeaseAcquisitionOptions = {
    ...(options.leaseOptions ?? {}),
    ttlMs: task.ttlMs,
  };
  let acquisition = acquireExecutionLeases(controllerHome, task.repoId, task.ownerJobId, task.claims, leaseOpts);
  const preemptedTasks: ResourceScheduledTask[] = [];

  if (!acquisition.acquired && options.allowPreemption && acquisition.blockers.length > 0) {
    const hasSystemBlocker = acquisition.blockers.some((blocker) => isNonPreemptibleSystemBlocker(blocker.resourceKey));
    if (!hasSystemBlocker) {
      const candidateTargets = new Map<string, ResourceScheduledTask>();
      let allBlockersPreemptible = true;
      for (const blocker of acquisition.blockers) {
        if (blocker.resourceKey === 'host-service:ios-build:cpu-pressure') {
          const cpuVictims = state.tasks
            .filter((entry) => entry.status === 'running' && entry.preemptible && entry.priorityScore < task.priorityScore)
            .sort((left, right) => {
              if (left.priorityScore !== right.priorityScore) return left.priorityScore - right.priorityScore;
              return Date.parse(left.createdAt) - Date.parse(right.createdAt);
            });
          if (cpuVictims.length === 0) {
            allBlockersPreemptible = false;
            break;
          }
          for (const victim of cpuVictims) {
            candidateTargets.set(victim.taskId, victim);
          }
          continue;
        }
        const runningBlocker = state.tasks.find(
          (entry) => entry.status === 'running' && entry.ownerJobId === blocker.ownerJobId,
        );
        if (!runningBlocker || !runningBlocker.preemptible || runningBlocker.priorityScore >= task.priorityScore) {
          allBlockersPreemptible = false;
          break;
        }
        candidateTargets.set(runningBlocker.taskId, runningBlocker);
      }

      if (allBlockersPreemptible && candidateTargets.size > 0) {
        for (const victim of candidateTargets.values()) {
          const reason = `Preempted by higher-priority ${task.priority} task ${task.taskId} (${task.kind})`;
          const preemptResult = preemptExecutionLeases(controllerHome, victim.repoId, victim.ownerJobId, {
            preemptedByJobId: task.ownerJobId,
            reason,
            expected: victim.leaseRefs,
            options: options.leaseOptions
              ? {
                  visibility: options.leaseOptions.visibility,
                  notifyScheduler: options.leaseOptions.notifyScheduler,
                  invalidateProjection: options.leaseOptions.invalidateProjection,
                  emitRuntimeEvent: options.leaseOptions.emitRuntimeEvent,
                }
              : undefined,
          });
          const record: ResourcePreemptionRecord = {
            taskId: victim.taskId,
            repoId: victim.repoId,
            ownerJobId: victim.ownerJobId,
            previousPriority: victim.priority,
            preemptedByTaskId: task.taskId,
            preemptedByJobId: task.ownerJobId,
            preemptedByPriority: task.priority,
            reason,
            preemptedAt: options.nowIso,
            releasedLeaseCount: preemptResult.releasedCount,
          };
          victim.status = 'preempted';
          victim.updatedAt = options.nowIso;
          victim.completedAt = options.nowIso;
          victim.leaseRefs = undefined;
          victim.preemption = record;
          state.recentPreemptions.push(record);
          preemptedTasks.push({ ...victim });
          options.onPreempt?.({ ...victim });
        }
        acquisition = acquireExecutionLeases(controllerHome, task.repoId, task.ownerJobId, task.claims, leaseOpts);
      }
    }
  }

  if (acquisition.acquired) {
    task.status = 'running';
    task.startedAt = task.startedAt ?? options.nowIso;
    task.updatedAt = options.nowIso;
    task.leaseRefs = toExpectedLeaseRefs(acquisition.leases);
    task.lastBlockers = undefined;
    return {
      admitted: true,
      leases: acquisition.leases,
      blockers: [],
      preemptedTasks,
    };
  }

  task.status = 'queued';
  task.updatedAt = options.nowIso;
  task.lastBlockers = acquisition.blockers;
  return {
    admitted: false,
    leases: [],
    blockers: acquisition.blockers,
    preemptedTasks,
  };
}

function expireAndReconcileUnlocked(
  controllerHome: string,
  state: ResourceTaskQueueState,
  nowMs: number,
  nowIso: string,
): { expiredQueued: number; staleRunningCleaned: number } {
  let expiredQueued = 0;
  let staleRunningCleaned = 0;
  const activeLeases = listAllActiveExecutionLeases(controllerHome);
  const activeOwnerSet = new Set(activeLeases.map((lease) => `${lease.repoId}::${lease.ownerJobId}`));

  for (const task of state.tasks) {
    if (task.status === 'queued' && Date.parse(task.expiresAt) <= nowMs) {
      task.status = 'expired';
      task.updatedAt = nowIso;
      task.completedAt = nowIso;
      expiredQueued += 1;
    } else if (task.status === 'running') {
      const stillHoldsLease = task.claims.length === 0 || activeOwnerSet.has(`${task.repoId}::${task.ownerJobId}`);
      if (!stillHoldsLease) {
        task.status = 'expired';
        task.updatedAt = nowIso;
        task.completedAt = nowIso;
        task.leaseRefs = undefined;
        staleRunningCleaned += 1;
      }
    }
  }
  return { expiredQueued, staleRunningCleaned };
}

function dispatchQueuedUnlocked(
  controllerHome: string,
  state: ResourceTaskQueueState,
  nowIso: string,
  options: {
    allowPreemption?: boolean;
    leaseOptions?: Omit<LeaseAcquisitionOptions, 'ttlMs'>;
    onPreempt?: (preempted: ResourceScheduledTask) => void;
  } = {},
): string[] {
  const dispatched: string[] = [];
  const queued = sortQueuedTasks(state.tasks.filter((task) => task.status === 'queued'));
  for (const task of queued) {
    const result = tryAdmitTask(controllerHome, state, task, {
      allowPreemption: options.allowPreemption ?? false,
      leaseOptions: options.leaseOptions,
      nowIso,
      onPreempt: options.onPreempt,
    });
    if (result.admitted) dispatched.push(task.taskId);
  }
  return dispatched;
}

export function submitResourceTask(controllerHome: string, input: SubmitResourceTaskInput): SubmitResourceTaskResult {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const priority: ResourceTaskPriority = input.priority ?? 'normal';
  const taskId = input.taskId?.trim() || `TASK-${nowMs}-${randomUUID().slice(0, 8)}`;
  const ownerJobId = input.ownerJobId?.trim() || `scheduled-task:${taskId}`;
  const ttlMs = Math.max(5_000, input.ttlMs ?? DEFAULT_TASK_TTL_MS);
  const queueTimeoutMs = Math.max(1_000, input.queueTimeoutMs ?? DEFAULT_QUEUE_TIMEOUT_MS);

  return withQueueLock(controllerHome, `task-submit:${taskId}`, () => {
    const state = readQueueState(controllerHome, nowIso);
    expireAndReconcileUnlocked(controllerHome, state, nowMs, nowIso);

    const existing = state.tasks.find((entry) => entry.taskId === taskId);
    if (existing && (existing.status === 'queued' || existing.status === 'running')) {
      throw new Error(`RESOURCE_TASK_ALREADY_ACTIVE: ${taskId}`);
    }

    const dedupKey = input.dedupKey?.trim() || undefined;
    const supersededTasks: ResourceScheduledTask[] = [];
    if (dedupKey && input.supersedeExisting !== false) {
      for (const stale of state.tasks) {
        if (stale.taskId === taskId) continue;
        if (stale.dedupKey !== dedupKey) continue;
        if (stale.status !== 'queued' && stale.status !== 'running') continue;

        let releasedLeaseCount = 0;
        if (stale.status === 'running') {
          releasedLeaseCount = releaseExecutionLeases(
            controllerHome,
            stale.repoId,
            stale.ownerJobId,
            stale.leaseRefs,
            input.leaseOptions,
          );
        }
        const reason = `Superseded by newer task ${taskId} (${input.kind}) for dedupKey ${dedupKey}`;
        const record: ResourceSupersessionRecord = {
          taskId: stale.taskId,
          repoId: stale.repoId,
          ownerJobId: stale.ownerJobId,
          dedupKey,
          supersededByTaskId: taskId,
          supersededByJobId: ownerJobId,
          reason,
          supersededAt: nowIso,
          releasedLeaseCount,
        };
        stale.status = 'superseded';
        stale.updatedAt = nowIso;
        stale.completedAt = nowIso;
        stale.leaseRefs = undefined;
        stale.supersession = record;
        state.recentSupersessions = [...(state.recentSupersessions ?? []), record];
        supersededTasks.push({ ...stale });
        input.onSupersede?.({ ...stale });
      }
    }

    const task: ResourceScheduledTask = {
      schemaVersion: 1,
      taskId,
      repoId: input.repoId,
      ownerJobId,
      kind: input.kind,
      ...(input.title ? { title: input.title } : {}),
      ...(dedupKey ? { dedupKey } : {}),
      ...(typeof input.pid === 'number' ? { pid: input.pid } : {}),
      ...(input.processId?.trim() ? { processId: input.processId.trim() } : {}),
      priority,
      priorityScore: RESOURCE_TASK_PRIORITY_WEIGHTS[priority],
      preemptible: input.preemptible ?? defaultPreemptible(priority),
      status: 'queued',
      claims: input.claims,
      ttlMs,
      queueTimeoutMs,
      createdAt: nowIso,
      updatedAt: nowIso,
      expiresAt: new Date(nowMs + queueTimeoutMs).toISOString(),
      ...(input.metadata ? { metadata: input.metadata } : {}),
    };
    state.tasks.push(task);

    const outcome = tryAdmitTask(controllerHome, state, task, {
      allowPreemption: input.allowPreemption !== false,
      leaseOptions: input.leaseOptions,
      nowIso,
      onPreempt: input.onPreempt,
    });
    writeQueueState(controllerHome, state, nowIso);

    return {
      task: { ...task },
      admitted: outcome.admitted,
      leases: outcome.leases,
      blockers: outcome.blockers,
      preemptedTasks: outcome.preemptedTasks,
      supersededTasks,
      hostCapacity: checkHostBuildCpu(),
      recommendedParallelism: hostBuildParallelism(),
    };
  });
}

export function releaseResourceTask(
  controllerHome: string,
  taskId: string,
  options: {
    leaseOptions?: Omit<LeaseAcquisitionOptions, 'ttlMs'>;
    nowMs?: number;
    dispatchNext?: boolean;
  } = {},
): { task: ResourceScheduledTask; releasedLeaseCount: number; dispatchedTaskIds: string[] } {
  const nowMs = options.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  return withQueueLock(controllerHome, `task-release:${taskId}`, () => {
    const state = readQueueState(controllerHome, nowIso);
    const task = state.tasks.find((entry) => entry.taskId === taskId);
    if (!task) throw new Error(`RESOURCE_TASK_NOT_FOUND: ${taskId}`);

    let releasedLeaseCount = 0;
    if (task.status === 'running') {
      releasedLeaseCount = releaseExecutionLeases(
        controllerHome,
        task.repoId,
        task.ownerJobId,
        task.leaseRefs,
        options.leaseOptions,
      );
      task.status = 'completed';
      task.updatedAt = nowIso;
      task.completedAt = nowIso;
      task.leaseRefs = undefined;
    } else if (task.status === 'queued') {
      task.status = 'completed';
      task.updatedAt = nowIso;
      task.completedAt = nowIso;
    }

    expireAndReconcileUnlocked(controllerHome, state, nowMs, nowIso);
    const dispatchedTaskIds =
      options.dispatchNext === false
        ? []
        : dispatchQueuedUnlocked(controllerHome, state, nowIso, {
            allowPreemption: false,
            leaseOptions: options.leaseOptions,
          });
    writeQueueState(controllerHome, state, nowIso);
    return {
      task: { ...task },
      releasedLeaseCount,
      dispatchedTaskIds,
    };
  });
}

export function updateResourceTaskPriority(
  controllerHome: string,
  taskId: string,
  priority: ResourceTaskPriority,
  options: {
    preemptible?: boolean;
    extendQueueTimeoutMs?: number;
    triggerPreemption?: boolean;
    leaseOptions?: Omit<LeaseAcquisitionOptions, 'ttlMs'>;
    nowMs?: number;
    onPreempt?: (preempted: ResourceScheduledTask) => void;
  } = {},
): {
  task: ResourceScheduledTask;
  admitted: boolean;
  leases: ExecutionLease[];
  preemptedTasks: ResourceScheduledTask[];
} {
  const nowMs = options.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  return withQueueLock(controllerHome, `task-priority:${taskId}`, () => {
    const state = readQueueState(controllerHome, nowIso);
    expireAndReconcileUnlocked(controllerHome, state, nowMs, nowIso);
    const task = state.tasks.find((entry) => entry.taskId === taskId);
    if (!task) throw new Error(`RESOURCE_TASK_NOT_FOUND: ${taskId}`);
    if (task.status !== 'queued' && task.status !== 'running') {
      throw new Error(`RESOURCE_TASK_TERMINAL: cannot update priority for ${task.status} task ${taskId}`);
    }

    task.priority = priority;
    task.priorityScore = RESOURCE_TASK_PRIORITY_WEIGHTS[priority];
    if (options.preemptible !== undefined) {
      task.preemptible = options.preemptible;
    } else if (priority === 'high' || priority === 'critical') {
      task.preemptible = false;
    }
    if (options.extendQueueTimeoutMs !== undefined) {
      const nextTimeout = Math.max(1_000, options.extendQueueTimeoutMs);
      task.queueTimeoutMs = nextTimeout;
      task.expiresAt = new Date(nowMs + nextTimeout).toISOString();
    }
    task.updatedAt = nowIso;

    let admitted = task.status === 'running';
    let leases: ExecutionLease[] = [];
    let preemptedTasks: ResourceScheduledTask[] = [];
    if (task.status === 'queued') {
      const attempt = tryAdmitTask(controllerHome, state, task, {
        allowPreemption: options.triggerPreemption !== false,
        leaseOptions: options.leaseOptions,
        nowIso,
        onPreempt: options.onPreempt,
      });
      admitted = attempt.admitted;
      leases = attempt.leases;
      preemptedTasks = attempt.preemptedTasks;
    }

    writeQueueState(controllerHome, state, nowIso);
    return {
      task: { ...task },
      admitted,
      leases,
      preemptedTasks,
    };
  });
}

export function cancelResourceTask(
  controllerHome: string,
  taskId: string,
  reason = 'Cancelled by caller',
  options: {
    leaseOptions?: Omit<LeaseAcquisitionOptions, 'ttlMs'>;
    nowMs?: number;
    dispatchNext?: boolean;
  } = {},
): {
  task: ResourceScheduledTask;
  cancelled: boolean;
  releasedLeaseCount: number;
  dispatchedTaskIds: string[];
} {
  const nowMs = options.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();

  return withQueueLock(controllerHome, `task-cancel:${taskId}`, () => {
    const state = readQueueState(controllerHome, nowIso);
    const task = state.tasks.find((entry) => entry.taskId === taskId);
    if (!task) throw new Error(`RESOURCE_TASK_NOT_FOUND: ${taskId}`);

    if (task.status !== 'queued' && task.status !== 'running') {
      return {
        task: { ...task },
        cancelled: false,
        releasedLeaseCount: 0,
        dispatchedTaskIds: [],
      };
    }

    let releasedLeaseCount = 0;
    if (task.status === 'running') {
      releasedLeaseCount = releaseExecutionLeases(
        controllerHome,
        task.repoId,
        task.ownerJobId,
        task.leaseRefs,
        options.leaseOptions,
      );
    }

    task.status = 'cancelled';
    task.updatedAt = nowIso;
    task.completedAt = nowIso;
    task.leaseRefs = undefined;
    task.cancellation = {
      reason,
      cancelledAt: nowIso,
      releasedLeaseCount,
    };

    expireAndReconcileUnlocked(controllerHome, state, nowMs, nowIso);
    const dispatchedTaskIds =
      options.dispatchNext === false
        ? []
        : dispatchQueuedUnlocked(controllerHome, state, nowIso, {
            allowPreemption: false,
            leaseOptions: options.leaseOptions,
          });
    writeQueueState(controllerHome, state, nowIso);

    return {
      task: { ...task },
      cancelled: true,
      releasedLeaseCount,
      dispatchedTaskIds,
    };
  });
}

export function cleanupExpiredResourceTasks(
  controllerHome: string,
  nowMs = Date.now(),
  options: { leaseOptions?: Omit<LeaseAcquisitionOptions, 'ttlMs'>; dispatchWaiting?: boolean } = {},
): ResourceSchedulerCleanupResult {
  const nowIso = new Date(nowMs).toISOString();
  return withQueueLock(controllerHome, 'task-cleanup', () => {
    const state = readQueueState(controllerHome, nowIso);
    const beforeCount = state.tasks.length;
    const { expiredQueued, staleRunningCleaned } = expireAndReconcileUnlocked(controllerHome, state, nowMs, nowIso);
    const dispatchedTaskIds =
      options.dispatchWaiting === false
        ? []
        : dispatchQueuedUnlocked(controllerHome, state, nowIso, {
            allowPreemption: false,
            leaseOptions: options.leaseOptions,
          });

    const activeTasks = state.tasks.filter((task) => task.status === 'queued' || task.status === 'running');
    const terminalTasks = state.tasks.filter((task) => task.status !== 'queued' && task.status !== 'running');
    const retainedTerminal = [...terminalTasks]
      .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))
      .slice(0, MAX_TERMINAL_HISTORY);
    const prunedTerminal = Math.max(0, terminalTasks.length - retainedTerminal.length);
    state.tasks = [...activeTasks, ...retainedTerminal];

    if (
      expiredQueued > 0 ||
      staleRunningCleaned > 0 ||
      dispatchedTaskIds.length > 0 ||
      beforeCount !== state.tasks.length
    ) {
      writeQueueState(controllerHome, state, nowIso);
    }

    return {
      checkedAt: nowIso,
      expiredQueued,
      staleRunningCleaned,
      prunedTerminal,
      dispatchedTaskIds,
      remainingQueued: activeTasks.filter((task) => task.status === 'queued').length,
      remainingRunning: activeTasks.filter((task) => task.status === 'running').length,
    };
  });
}

export function getResourceSchedulerTelemetry(controllerHome: string, nowMs = Date.now()): ResourceSchedulerTelemetry {
  const nowIso = new Date(nowMs).toISOString();
  const state = withQueueLock(controllerHome, 'task-telemetry', () => readQueueState(controllerHome, nowIso));
  const activeLeases = listAllActiveExecutionLeases(controllerHome);
  const queuedTasks = sortQueuedTasks(state.tasks.filter((task) => task.status === 'queued'));
  const runningTasks = state.tasks
    .filter((task) => task.status === 'running')
    .sort((left, right) => right.priorityScore - left.priorityScore);

  const counts = {
    queued: queuedTasks.length,
    running: runningTasks.length,
    completed: 0,
    cancelled: 0,
    preempted: 0,
    superseded: 0,
    expired: 0,
    totalTracked: state.tasks.length,
  };
  const byPriority: ResourceSchedulerTelemetry['byPriority'] = {
    low: { queued: 0, running: 0 },
    normal: { queued: 0, running: 0 },
    high: { queued: 0, running: 0 },
    critical: { queued: 0, running: 0 },
  };
  for (const task of state.tasks) {
    if (task.status === 'queued') byPriority[task.priority].queued += 1;
    else if (task.status === 'running') byPriority[task.priority].running += 1;
    else if (task.status === 'completed') counts.completed += 1;
    else if (task.status === 'cancelled') counts.cancelled += 1;
    else if (task.status === 'preempted') counts.preempted += 1;
    else if (task.status === 'superseded') counts.superseded += 1;
    else if (task.status === 'expired') counts.expired += 1;
  }

  return {
    checkedAt: nowIso,
    hostCapacity: checkHostBuildCpu(),
    hostBuildParallelism: hostBuildParallelism(),
    counts,
    byPriority,
    activeLeasesCount: activeLeases.length,
    queuedTasks,
    runningTasks,
    recentPreemptions: state.recentPreemptions.slice(-20),
    recentSupersessions: (state.recentSupersessions ?? []).slice(-20),
  };
}


export function getResourceTask(controllerHome: string, taskId: string, nowMs = Date.now()): ResourceScheduledTask | undefined {
  const nowIso = new Date(nowMs).toISOString();
  return withQueueLock(controllerHome, `task-get:${taskId}`, () => {
    const state = readQueueState(controllerHome, nowIso);
    const task = state.tasks.find((entry) => entry.taskId === taskId);
    return task ? { ...task } : undefined;
  });
}

export function bindResourceTaskProcess(
  controllerHome: string,
  taskId: string,
  binding: { pid?: number; processId?: string; nowMs?: number },
): ResourceScheduledTask | undefined {
  const nowMs = binding.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  return withQueueLock(controllerHome, `task-bind:${taskId}`, () => {
    const state = readQueueState(controllerHome, nowIso);
    const task = state.tasks.find((entry) => entry.taskId === taskId);
    if (!task) return undefined;
    if (typeof binding.pid === 'number') task.pid = binding.pid;
    if (binding.processId?.trim()) task.processId = binding.processId.trim();
    task.updatedAt = nowIso;
    writeQueueState(controllerHome, state, nowIso);
    return { ...task };
  });
}

export function tryPromoteResourceTask(
  controllerHome: string,
  taskId: string,
  options: {
    allowPreemption?: boolean;
    leaseOptions?: Omit<LeaseAcquisitionOptions, 'ttlMs'>;
    nowMs?: number;
    onPreempt?: (preempted: ResourceScheduledTask) => void;
  } = {},
): {
  task?: ResourceScheduledTask;
  admitted: boolean;
  leases: ExecutionLease[];
  blockers: LeaseAcquisitionResult['blockers'];
  preemptedTasks: ResourceScheduledTask[];
} {
  const nowMs = options.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  return withQueueLock(controllerHome, `task-promote:${taskId}`, () => {
    const state = readQueueState(controllerHome, nowIso);
    expireAndReconcileUnlocked(controllerHome, state, nowMs, nowIso);
    const task = state.tasks.find((entry) => entry.taskId === taskId);
    if (!task) {
      writeQueueState(controllerHome, state, nowIso);
      return { admitted: false, leases: [], blockers: [], preemptedTasks: [] };
    }
    if (task.status !== 'queued') {
      writeQueueState(controllerHome, state, nowIso);
      return {
        task: { ...task },
        admitted: task.status === 'running',
        leases: [],
        blockers: task.lastBlockers ?? [],
        preemptedTasks: [],
      };
    }
    const outcome = tryAdmitTask(controllerHome, state, task, {
      allowPreemption: options.allowPreemption !== false,
      leaseOptions: options.leaseOptions,
      nowIso,
      onPreempt: options.onPreempt,
    });
    writeQueueState(controllerHome, state, nowIso);
    return {
      task: { ...task },
      admitted: outcome.admitted,
      leases: outcome.leases,
      blockers: outcome.blockers,
      preemptedTasks: outcome.preemptedTasks,
    };
  });
}

export { assertHostWorkCapacity, checkHostBuildCpu, hostBuildParallelism };
