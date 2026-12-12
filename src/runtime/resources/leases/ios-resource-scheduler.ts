import { randomUUID } from 'crypto';
import type { ResourceClaimSpec } from '../../execution/jobs/types';
import { IOS_SIMULATOR_TEST_RESOURCE } from '../claims/conflicts';
import {
  bindResourceTaskProcess,
  cancelResourceTask,
  getResourceSchedulerTelemetry,
  getResourceTask,
  releaseResourceTask,
  submitResourceTask,
  tryPromoteResourceTask,
  type ResourceScheduledTask,
  type ResourceSchedulerTelemetry,
  type ResourceTaskPriority,
} from './task-scheduler';
import type { ExecutionLease, LeaseAcquisitionOptions, LeaseAcquisitionResult } from './types';

export type IosResourceTier = 'interactive_device' | 'ci_verify' | 'background_index';

export interface IosResourceTaskDescriptor {
  repoId: string;
  kind?: string;
  title?: string;
  tier?: IosResourceTier;
  urgent?: boolean;
  projectPath?: string;
  scheme?: string;
  bundleId?: string;
  destinationUDID?: string;
  dedupKey?: string;
  supersedeExisting?: boolean;
  allowPreemption?: boolean;
  ttlMs?: number;
  queueTimeoutMs?: number;
  extraClaims?: ResourceClaimSpec[];
  metadata?: Record<string, unknown>;
}

export interface AcquireIosResourceSlotOptions extends IosResourceTaskDescriptor {
  taskId?: string;
  ownerJobId?: string;
  pid?: number;
  processId?: string;
  waitForSlotMs?: number;
  pollIntervalMs?: number;
  throwOnQueueTimeout?: boolean;
  signal?: AbortSignal;
  leaseOptions?: Omit<LeaseAcquisitionOptions, 'ttlMs'>;
  onPreempt?: (preempted: ResourceScheduledTask) => void;
  onSupersede?: (superseded: ResourceScheduledTask) => void;
}

export interface IosResourceSlotHandle {
  admitted: boolean;
  queued: boolean;
  supersededWhileWaiting?: boolean;
  timedOut?: boolean;
  task: ResourceScheduledTask;
  leases: ExecutionLease[];
  blockers: LeaseAcquisitionResult['blockers'];
  preemptedTasks: ResourceScheduledTask[];
  supersededTasks: ResourceScheduledTask[];
  recommendedParallelism: number;
  bindProcess: (binding: { pid?: number; processId?: string }) => ResourceScheduledTask | undefined;
  release: () => { task: ResourceScheduledTask; releasedLeaseCount: number; dispatchedTaskIds: string[] };
  cancel: (reason?: string) => { task: ResourceScheduledTask; cancelled: boolean; releasedLeaseCount: number; dispatchedTaskIds: string[] };
}

export interface IosProcessSignalHooks {
  killProcess?: (pid: number, signal: NodeJS.Signals) => void;
}

let signalHooks: IosProcessSignalHooks = {};

export function setIosProcessSignalHooksForTest(next?: IosProcessSignalHooks): void {
  signalHooks = next ?? {};
}

export function signalIosTaskProcess(pid: number | undefined, signal: NodeJS.Signals): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    if (signalHooks.killProcess) {
      signalHooks.killProcess(pid, signal);
    } else {
      process.kill(pid, signal);
    }
    return true;
  } catch {
    return false;
  }
}

export function suspendIosTaskProcess(pid: number | undefined): boolean {
  return signalIosTaskProcess(pid, 'SIGSTOP');
}

export function resumeIosTaskProcess(pid: number | undefined): boolean {
  return signalIosTaskProcess(pid, 'SIGCONT');
}

export function terminateIosTaskProcess(pid: number | undefined): boolean {
  return signalIosTaskProcess(pid, 'SIGTERM');
}

export function resolveIosTierPriority(
  tier: IosResourceTier = 'ci_verify',
  urgent = false,
): { priority: ResourceTaskPriority; preemptible: boolean } {
  switch (tier) {
    case 'interactive_device':
      return { priority: urgent ? 'critical' : 'high', preemptible: false };
    case 'background_index':
      return { priority: 'low', preemptible: true };
    case 'ci_verify':
    default:
      return { priority: 'normal', preemptible: true };
  }
}

function normalizeToken(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  return trimmed.replace(/[^a-zA-Z0-9._:/-]+/g, '_');
}

export function buildIosResourceDedupKey(input: {
  repoId: string;
  projectPath?: string;
  scheme?: string;
  bundleId?: string;
  destinationUDID?: string;
  kind?: string;
}): string {
  if (input.bundleId?.trim() && input.destinationUDID?.trim()) {
    return `ios:bundle:${normalizeToken(input.bundleId)}:device:${normalizeToken(input.destinationUDID)}`;
  }
  if (input.bundleId?.trim()) {
    return `ios:bundle:${normalizeToken(input.bundleId)}`;
  }
  const repo = normalizeToken(input.repoId) ?? 'default';
  const scheme = normalizeToken(input.scheme);
  const udid = normalizeToken(input.destinationUDID);
  const project = normalizeToken(input.projectPath);
  if (scheme && udid) return `ios:repo:${repo}:scheme:${scheme}:device:${udid}`;
  if (project && scheme) return `ios:repo:${repo}:project:${project}:scheme:${scheme}`;
  if (scheme) return `ios:repo:${repo}:scheme:${scheme}`;
  if (udid) return `ios:repo:${repo}:device:${udid}`;
  return `ios:repo:${repo}:kind:${normalizeToken(input.kind) ?? 'ios-build'}`;
}

export function buildIosResourceClaims(input: {
  destinationUDID?: string;
  isPhysicalDevice?: boolean;
  includeBuildClaim?: boolean;
  extraClaims?: ResourceClaimSpec[];
}): ResourceClaimSpec[] {
  const claims: ResourceClaimSpec[] = [];
  if (input.includeBuildClaim !== false) {
    claims.push({ resourceKey: 'host-service:ios-build', mode: 'write' });
  }
  const udid = input.destinationUDID?.trim();
  if (udid) {
    claims.push({
      resourceKey: input.isPhysicalDevice
        ? `host-service:ios-device:udid:${udid}`
        : `${IOS_SIMULATOR_TEST_RESOURCE}:udid:${udid}`,
      mode: 'write',
    });
  }
  for (const extra of input.extraClaims ?? []) {
    if (!claims.some((c) => c.resourceKey === extra.resourceKey && c.mode === extra.mode)) {
      claims.push(extra);
    }
  }
  return claims;
}

export function inferIosResourceSpecFromCommand(
  command: string | readonly string[],
  context: {
    repoId: string;
    bundleId?: string;
    scheme?: string;
    destinationUDID?: string;
    tier?: IosResourceTier;
  },
): IosResourceTaskDescriptor | undefined {
  const text = Array.isArray(command) ? command.join(' ') : String(command);
  const isXcodebuild = /(?:^|\s|[/\\])xcodebuild(?:\s|$)/.test(text);
  const isDevicectl = /devicectl/.test(text);
  const isSimctl = /simctl/.test(text);
  const isSwiftBuildOrTest = /(?:^|\s|[/\\])swift\s+(?:build|test)\b/.test(text);

  if (!isXcodebuild && !isDevicectl && !isSimctl && !isSwiftBuildOrTest) {
    return undefined;
  }

  const schemeMatch = /-scheme\s+['"]?([^\s'"]+)['"]?/.exec(text);
  const projectMatch = /-(?:project|workspace)\s+['"]?([^\s'"]+)['"]?/.exec(text);
  const udidMatch = /(?:--device\s+['"]?([0-9A-Za-z-]+)['"]?|id=([0-9A-Za-z-]+))/.exec(text);
  const bundleMatch = /(?:PRODUCT_BUNDLE_IDENTIFIER=|bundle_id=|--bundle-id\s+)['"]?([a-zA-Z0-9._-]+)['"]?/.exec(text);

  const scheme = context.scheme ?? schemeMatch?.[1];
  const projectPath = projectMatch?.[1];
  const destinationUDID = context.destinationUDID ?? udidMatch?.[1] ?? udidMatch?.[2];
  const bundleId = context.bundleId ?? bundleMatch?.[1];

  let tier: IosResourceTier = context.tier ?? 'ci_verify';
  if (!context.tier) {
    if (isDevicectl || /\b(install|launch)\b/.test(text)) {
      tier = 'interactive_device';
    } else if (/resolvePackageDependencies|\bswift\s+build\b/.test(text)) {
      tier = 'background_index';
    }
  }

  const kind = isDevicectl
    ? 'ios.device_action'
    : isSimctl
      ? 'ios.simulator_action'
      : isSwiftBuildOrTest
        ? 'ios.swift_build'
        : 'ios.xcodebuild';

  return {
    repoId: context.repoId,
    kind,
    tier,
    projectPath,
    scheme,
    bundleId,
    destinationUDID,
    dedupKey: buildIosResourceDedupKey({
      repoId: context.repoId,
      projectPath,
      scheme,
      bundleId,
      destinationUDID,
      kind,
    }),
  };
}

function defaultEvictionHandler(
  victim: ResourceScheduledTask,
  userHandler?: (task: ResourceScheduledTask) => void,
): void {
  if (typeof victim.pid === 'number') {
    terminateIosTaskProcess(victim.pid);
  }
  userHandler?.(victim);
}

export async function acquireIosResourceSlot(
  controllerHome: string,
  options: AcquireIosResourceSlotOptions,
): Promise<IosResourceSlotHandle> {
  const { priority, preemptible } = resolveIosTierPriority(options.tier, options.urgent);
  const dedupKey =
    options.dedupKey?.trim() ||
    buildIosResourceDedupKey({
      repoId: options.repoId,
      projectPath: options.projectPath,
      scheme: options.scheme,
      bundleId: options.bundleId,
      destinationUDID: options.destinationUDID,
      kind: options.kind,
    });
  const isPhysicalDevice =
    options.tier === 'interactive_device' ||
    Boolean(options.destinationUDID && !options.destinationUDID.includes('-0000-'));
  const claims = buildIosResourceClaims({
    destinationUDID: options.destinationUDID,
    isPhysicalDevice,
    extraClaims: options.extraClaims,
  });

  const taskId = options.taskId?.trim() || `IOS-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const initial = submitResourceTask(controllerHome, {
    taskId,
    repoId: options.repoId,
    ownerJobId: options.ownerJobId,
    kind: options.kind ?? 'ios.build',
    title: options.title,
    dedupKey,
    supersedeExisting: options.supersedeExisting !== false,
    pid: options.pid,
    processId: options.processId,
    claims,
    priority,
    preemptible,
    ttlMs: options.ttlMs,
    queueTimeoutMs: options.queueTimeoutMs,
    allowPreemption: options.allowPreemption !== false,
    leaseOptions: options.leaseOptions,
    metadata: {
      iosTier: options.tier ?? 'ci_verify',
      ...(options.scheme ? { scheme: options.scheme } : {}),
      ...(options.bundleId ? { bundleId: options.bundleId } : {}),
      ...(options.destinationUDID ? { destinationUDID: options.destinationUDID } : {}),
      ...(options.projectPath ? { projectPath: options.projectPath } : {}),
      ...(options.metadata ?? {}),
    },
    onPreempt: (victim) => defaultEvictionHandler(victim, options.onPreempt),
    onSupersede: (victim) => defaultEvictionHandler(victim, options.onSupersede),
  });

  const makeHandle = (
    task: ResourceScheduledTask,
    admitted: boolean,
    leases: ExecutionLease[],
    blockers: LeaseAcquisitionResult['blockers'],
    preemptedTasks: ResourceScheduledTask[],
    supersededTasks: ResourceScheduledTask[],
    extra: { supersededWhileWaiting?: boolean; timedOut?: boolean } = {},
  ): IosResourceSlotHandle => ({
    admitted,
    queued: !admitted && task.status === 'queued',
    ...extra,
    task,
    leases,
    blockers,
    preemptedTasks,
    supersededTasks,
    recommendedParallelism: initial.recommendedParallelism,
    bindProcess: (binding) => bindResourceTaskProcess(controllerHome, task.taskId, binding),
    release: () => releaseResourceTask(controllerHome, task.taskId, { leaseOptions: options.leaseOptions }),
    cancel: (reason?: string) =>
      cancelResourceTask(controllerHome, task.taskId, reason, { leaseOptions: options.leaseOptions }),
  });

  if (initial.admitted) {
    return makeHandle(
      initial.task,
      true,
      initial.leases,
      initial.blockers,
      initial.preemptedTasks,
      initial.supersededTasks,
    );
  }

  const waitMs = Math.max(0, options.waitForSlotMs ?? 0);
  if (waitMs === 0) {
    return makeHandle(
      initial.task,
      false,
      [],
      initial.blockers,
      initial.preemptedTasks,
      initial.supersededTasks,
    );
  }

  const pollIntervalMs = Math.max(25, Math.min(options.pollIntervalMs ?? 250, 2_000));
  const deadline = Date.now() + waitMs;
  let currentTask = initial.task;
  let latestBlockers = initial.blockers;
  const allPreempted = [...initial.preemptedTasks];

  while (Date.now() < deadline) {
    if (options.signal?.aborted) {
      cancelResourceTask(controllerHome, taskId, 'Aborted while waiting in iOS resource queue', {
        leaseOptions: options.leaseOptions,
      });
      throw new Error(`IOS_RESOURCE_ABORTED: ${taskId}`);
    }

    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));

    const latest = getResourceTask(controllerHome, taskId);
    if (!latest || latest.status === 'superseded') {
      if (options.throwOnQueueTimeout !== false) {
        throw new Error(`IOS_TASK_SUPERSEDED: ${taskId} was evicted by a newer request for ${dedupKey}`);
      }
      return makeHandle(
        latest ?? currentTask,
        false,
        [],
        latestBlockers,
        allPreempted,
        initial.supersededTasks,
        { supersededWhileWaiting: true },
      );
    }
    if (latest.status === 'cancelled' || latest.status === 'expired' || latest.status === 'preempted') {
      throw new Error(`IOS_TASK_${latest.status.toUpperCase()}: ${taskId}`);
    }

    const promoted = tryPromoteResourceTask(controllerHome, taskId, {
      allowPreemption: options.allowPreemption !== false,
      leaseOptions: options.leaseOptions,
      onPreempt: (victim) => defaultEvictionHandler(victim, options.onPreempt),
    });
    if (promoted.task) currentTask = promoted.task;
    latestBlockers = promoted.blockers;
    if (promoted.preemptedTasks.length > 0) allPreempted.push(...promoted.preemptedTasks);

    if (promoted.admitted) {
      return makeHandle(
        currentTask,
        true,
        promoted.leases,
        [],
        allPreempted,
        initial.supersededTasks,
      );
    }
  }

  cancelResourceTask(controllerHome, taskId, 'Timed out waiting in iOS resource queue', {
    leaseOptions: options.leaseOptions,
  });
  if (options.throwOnQueueTimeout !== false) {
    const blockerText = latestBlockers.map((b) => b.resourceKey).join(', ') || 'host_capacity';
    throw new Error(`IOS_RESOURCE_QUEUE_TIMEOUT: ${taskId} timed out after ${waitMs}ms (blockers: ${blockerText})`);
  }
  return makeHandle(currentTask, false, [], latestBlockers, allPreempted, initial.supersededTasks, {
    timedOut: true,
  });
}

export function getIosResourceSchedulerStatus(controllerHome: string, nowMs?: number): ResourceSchedulerTelemetry {
  return getResourceSchedulerTelemetry(controllerHome, nowMs);
}
