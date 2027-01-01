import type { ChildProcess } from 'child_process';
import { resolve } from 'path';
import { listRepositories } from '../../repositories/registry';
import { writeAgentExecutableReadinessSnapshot } from '../../agents/executable-resolver';
import { assertRuntimeMayWrite, getRuntimeWriteClaim, runtimeWriteClaimEnvironment } from '../../root/write-fence';
import { isProcessAlive } from '../../shared/process-tree';
import { readSchedulerWakeSignal, waitForSchedulerWakeSignal } from './wake-signal';
import { cleanupControllerRuntimeState } from '../runtime-cleanup';
import { gcTerminalProcesses } from '../../execution/process-runtime/gc';
import { runSchedulerPeriodicCleanup } from './maintenance';
import { listScheduleScopeIds } from '../../../../packages/kernel/scheduler/api/index';
import { isModelOwnedRepoReadyForConductor } from '../../shared/delegation-guard';
import { listRequirements } from '../persistence/requirement-store';
import { tickSchedules } from '../../workflow/schedules/engine';
import {
  dispatchAuthorizedCrossProjectRequirements,
  type CrossProjectAutopilotDispatchResult,
} from '../../autopilot/cross-project-dispatch';
import { tickConductorBrainRepos } from '../../autopilot/conductor-brain';
import { sampleRepositoryGitStatusForRepositories } from '../../projections/git-status-sampler';
import {
  refreshSchedulerRepositoryProjections,
  selectSchedulerDirtyProjectionRepositories,
} from './projection-refresh';
import { cleanupSchedulerWorkerProcesses } from './worker-process';
import { spawnSchedulerPeriodicCleanup, type SchedulerPeriodicCleanupSpawnResult } from './periodic-cleanup-process';
import { normalizeSchedulerConfig, type SchedulerConfig } from './config';
import { readSchedulerHealthSnapshot, writeSchedulerHealthSnapshot } from './state';
import {
  cleanupExpiredResourceTasks,
  getResourceSchedulerTelemetry,
  type ResourceSchedulerTelemetry,
} from '../../resources/leases/task-scheduler';
export { normalizeSchedulerConfig } from './config';
export type { SchedulerConfig } from './config';
export {
  buildSchedulerHealthSnapshot,
  readSchedulerHealthSnapshot,
} from './state';
export type {
  SchedulerHealthSnapshot,
  SchedulerStateSnapshotInput,
} from './state';
export { cleanupExpiredResourceTasks, getResourceSchedulerTelemetry };
export type { ResourceSchedulerTelemetry };

const CLOSED_REQUIREMENT_STATES = new Set(['done', 'completed', 'cancelled', 'canceled', 'superseded']);

function computeModelOwnedReadyRepoIds(
  controllerHome: string,
  repositories: ReturnType<typeof listRepositories>,
  nowMs: number,
): string[] {
  const ready: string[] = [];
  let requirements: ReturnType<typeof listRequirements>;
  try {
    requirements = listRequirements({ controllerHome }, 5_000);
  } catch {
    return ready;
  }
  const openRepoIds = new Set(
    requirements
      .map((item) => item.value)
      .filter((req) => !req.archivedAt && req.repoId && !CLOSED_REQUIREMENT_STATES.has(req.state))
      .map((req) => req.repoId as string),
  );
  for (const repo of repositories) {
    if (!openRepoIds.has(repo.repoId)) continue;
    if (isModelOwnedRepoReadyForConductor(controllerHome, repo.repoId, nowMs)) {
      ready.push(repo.repoId);
    }
  }
  return ready.sort();
}

const SCHEDULE_TICK_INTERVAL_MS = 30_000;
export const SCHEDULER_RECONCILIATION_INTERVAL_MS = 5_000;
const RUNTIME_CLEANUP_INTERVAL_MS = Math.max(30_000, Number(process.env.FORGE_RUNTIME_CLEANUP_INTERVAL_MS ?? 60_000));

function remainingRecurringDeadlineMs(nowMs: number, lastRanAt: number, intervalMs: number): number {
  if (lastRanAt <= 0) return intervalMs;
  const elapsed = Math.max(0, nowMs - lastRanAt);
  return elapsed < intervalMs ? intervalMs - elapsed : intervalMs;
}

export function schedulerIdleWaitDelayMs(input: { nowMs: number; lastScheduleTickAt: number }): number {
  // Idle execution is event-driven. ExecutionJob/lease/policy mutations and
  // check Process terminal persistence wake the scheduler immediately through
  // the existing notification revision. The 30-second schedule cadence is the
  // bounded idle lost-event safety deadline.
  return remainingRecurringDeadlineMs(input.nowMs, input.lastScheduleTickAt, SCHEDULE_TICK_INTERVAL_MS);
}

export function schedulerActiveWaitDelayMs(input: { nowMs: number; lastReconcileAt: number }): number {
  // Active execution uses the same canonical wake notifications as idle
  // execution. A full scheduler tick is only the lost-event safety net, bounded
  // by the existing reconciliation cadence instead of the legacy 250ms poll.
  return remainingRecurringDeadlineMs(input.nowMs, input.lastReconcileAt, SCHEDULER_RECONCILIATION_INTERVAL_MS);
}
export interface SchedulerRuntimeBinding {
  controllerPid?: number;
  runtimeSourceRoot?: string;
  workerEntrypoint?: string;
  workerExecutable?: string;
  periodicCleanupExecutable?: string;
  /** Canonical in-process Runtime isolates periodic cleanup from the public event loop. */
  isolatePeriodicCleanup?: boolean;
  /** Canonical Runtime treats a tick failure as a whole-Runtime failure. */
  fatalOnTickError?: boolean;
  /** Test seam for the existing Requirement dispatch stage; production uses the canonical Autopilot adapter. */
  requirementDispatch?: typeof dispatchAuthorizedCrossProjectRequirements;
  /** Optional seam for the active Conductor Brain planning round on model_owned_auto repos. */
  conductorBrainTick?: typeof tickConductorBrainRepos;
}

export class GlobalScheduler {
  private readonly controllerHome: string;
  private readonly maintenanceChildren = new Map<string, ChildProcess>();
  private readonly config: SchedulerConfig;
  private readonly controllerPid: number;
  private readonly runtimeSourceRoot?: string;
  private readonly periodicCleanupExecutable?: string;
  private readonly isolatePeriodicCleanup: boolean;
  private readonly fatalOnTickError: boolean;
  private requirementDispatch = dispatchAuthorizedCrossProjectRequirements;
  private conductorBrainTick = tickConductorBrainRepos;
  private lastRequirementDispatch = 0;
  private lastDispatchAt?: string;
  private lastScheduleTick = 0;
  private lastReconcile = 0;
  private lastPersistedAt = 0;
  private readonly loopStartedAt = new Date().toISOString();
  private lastHeartbeatAt = this.loopStartedAt;
  private lastTickAt = this.loopStartedAt;
  private lastReconcileAt: string | undefined;
  private lastModelOwnedReadyRepoIds: string[] | undefined;
  private lastConductorBrainAt: string | undefined;
  private lastConductorBrainSummary: string | undefined;
  private lastCleanupAt = 0;
  private runtimeCleanup = cleanupControllerRuntimeState;
  private processGc = gcTerminalProcesses;
  private periodicCleanupSpawn = spawnSchedulerPeriodicCleanup;
  private repositoryList = listRepositories;

  constructor(controllerHome: string, config: Partial<SchedulerConfig> = {}, runtime: SchedulerRuntimeBinding = {}) {
    this.controllerHome = controllerHome;
    this.controllerPid = runtime.controllerPid ?? process.pid;
    this.config = normalizeSchedulerConfig(config);
    this.runtimeSourceRoot = runtime.runtimeSourceRoot ? resolve(runtime.runtimeSourceRoot) : undefined;
    this.periodicCleanupExecutable = runtime.periodicCleanupExecutable
      ? resolve(runtime.periodicCleanupExecutable)
      : undefined;
    this.isolatePeriodicCleanup = runtime.isolatePeriodicCleanup === true;
    this.fatalOnTickError = runtime.fatalOnTickError === true;
    this.requirementDispatch = runtime.requirementDispatch ?? dispatchAuthorizedCrossProjectRequirements;
    this.conductorBrainTick = runtime.conductorBrainTick ?? tickConductorBrainRepos;
  }

  private persistState(force = false): void {
    const now = Date.now();
    if (!force && now - this.lastPersistedAt < 1_000) return;
    this.lastPersistedAt = now;
    writeSchedulerHealthSnapshot(
      this.controllerHome,
      {
        loopStartedAt: this.loopStartedAt,
        lastHeartbeatAt: this.lastHeartbeatAt,
        heartbeatTimeoutMs: this.config.heartbeatTimeoutMs,
        lastTickAt: this.lastTickAt,
        lastDispatchAt: this.lastDispatchAt,
        lastReconcileAt: this.lastReconcileAt,
        ...(this.lastModelOwnedReadyRepoIds ? { modelOwnedReadyRepoIds: this.lastModelOwnedReadyRepoIds } : {}),
        ...(this.lastConductorBrainAt ? { lastConductorBrainAt: this.lastConductorBrainAt } : {}),
        ...(this.lastConductorBrainSummary ? { lastConductorBrainSummary: this.lastConductorBrainSummary } : {}),
      },
      now,
    );
  }

  private pidAlive(pid: number | undefined): boolean {
    return isProcessAlive(pid);
  }

  private launchPeriodicCleanup(nowMs: number): boolean {
    const key = 'periodic-runtime-cleanup';
    const tracked = this.maintenanceChildren.get(key);
    if (tracked?.pid && this.pidAlive(tracked.pid)) return false;
    if (tracked) this.maintenanceChildren.delete(key);

    const fence = assertRuntimeMayWrite('cleanup', this.controllerHome);
    if (!fence.allowed) return false;
    const writeClaim = getRuntimeWriteClaim();
    const spawned: SchedulerPeriodicCleanupSpawnResult = this.periodicCleanupSpawn({
      controllerHome: this.controllerHome,
      controllerPid: this.controllerPid,
      nowMs,
      cleanupIntervalMs: RUNTIME_CLEANUP_INTERVAL_MS,
      runtimeSourceRoot: this.periodicCleanupExecutable ? undefined : this.runtimeSourceRoot,
      cleanupExecutable: this.periodicCleanupExecutable,
      writeClaimEnvironment: writeClaim ? runtimeWriteClaimEnvironment(writeClaim) : {},
    });
    if (!spawned.ok) {
      console.error('[forge cleanup] failed to launch isolated periodic cleanup:', spawned.startupError);
      return false;
    }
    const child = spawned.child;
    this.maintenanceChildren.set(key, child);
    const clear = () => {
      if (this.maintenanceChildren.get(key) === child) this.maintenanceChildren.delete(key);
    };
    child.once('error', (error) => {
      clear();
      console.error('[forge cleanup] isolated periodic cleanup process failed:', error.message);
    });
    child.once('close', (code, signal) => {
      clear();
      if (code !== 0) {
        console.error(
          '[forge cleanup] isolated periodic cleanup exited unsuccessfully:',
          `code=${code ?? 'null'} signal=${signal ?? 'none'}`,
        );
      }
    });
    return true;
  }

  getResourceTelemetry(nowMs?: number): ResourceSchedulerTelemetry {
    return getResourceSchedulerTelemetry(this.controllerHome, nowMs);
  }

  async tick(): Promise<{ activeJobs: number }> {
    const now = Date.now();
    this.lastHeartbeatAt = new Date(now).toISOString();
    this.persistState();
    let dispatchedActiveRequirements = 0;
    const repositories = this.repositoryList(this.controllerHome).filter((repo) => repo.enabled && !repo.removedAt);
    if (now - this.lastCleanupAt >= RUNTIME_CLEANUP_INTERVAL_MS) {
      // Advance the interval before cleanup so a failing pass cannot create a
      // tight retry loop on every scheduler tick. Canonical Runtime launches the
      // synchronous cleanup scanner in a release-fenced child so recursive FS,
      // process-table and legacy reconciliation work cannot block MCP traffic.
      this.lastCleanupAt = now;
      if (this.isolatePeriodicCleanup) {
        this.launchPeriodicCleanup(now);
      } else {
        await runSchedulerPeriodicCleanup({
          controllerHome: this.controllerHome,
          controllerPid: this.controllerPid,
          nowMs: now,
          cleanupIntervalMs: RUNTIME_CLEANUP_INTERVAL_MS,
          repositories,
          runtimeCleanup: this.runtimeCleanup,
          processGc: this.processGc,
        });
      }
    }
    if (now - this.lastReconcile >= SCHEDULER_RECONCILIATION_INTERVAL_MS) {
      this.lastReconcile = now;
      this.lastReconcileAt = new Date(now).toISOString();
      try {
        cleanupExpiredResourceTasks(this.controllerHome, now);
      } catch (error) {
        console.error('[forge scheduler] Resource task reconciliation deferred:', error);
      }
    }
    // Dispatch Requirements before best-effort Git projection sampling. A
    // stale/slow projection for one repository must not starve independent
    // authorized Requirements in this scheduler cycle.
    // Requirement dispatch reuses the existing Runtime Scheduler. Only exact,
    // unexpired user-issued Autopilot grants may start a loop; blocked or
    // unauthorized candidates are local decisions and never stop the scan.
    if (now - this.lastRequirementDispatch >= SCHEDULE_TICK_INTERVAL_MS) {
      this.lastRequirementDispatch = now;
      this.lastDispatchAt = new Date(now).toISOString();
      try {
        const dispatch: CrossProjectAutopilotDispatchResult = this.requirementDispatch({
          controllerHome: this.controllerHome,
          repositories,
          nowMs: now,
        });
        dispatchedActiveRequirements = dispatch.startedRequirementIds.length + dispatch.resumedRequirementIds.length;
        if (dispatchedActiveRequirements > 0) {
          console.info(
            '[forge scheduler] Requirement Autopilot dispatch:',
            `started=${dispatch.startedRequirementIds.length}`,
            `resumed=${dispatch.resumedRequirementIds.length}`,
            `ready=${dispatch.selection.ready.length}`,
            `capacity=${dispatch.hostSlots}`,
          );
        }
      } catch (error) {
        console.error('[forge scheduler] Requirement dispatch deferred:', error);
      }
      this.persistState(true);
    }
    // Refresh only on actual invalidation. Idle repositories are not Git
    // polling targets; callers request fresh Git state when they need it.
    const dirtyProjectionRepositories = selectSchedulerDirtyProjectionRepositories(this.controllerHome, repositories);
    if (dirtyProjectionRepositories.length > 0) {
      await sampleRepositoryGitStatusForRepositories(this.controllerHome, dirtyProjectionRepositories);
    }
    // Canonical Requirements own task progress, the Conductor coordinates
    // model-owned work selection, and Workflow Runtime owns durable execution.
    // Schedules tick both registered repository scopes and any instance-scoped
    // or repo-less schedules (e.g. standalone assistants or Micro-Apps).
    if (now - this.lastScheduleTick >= SCHEDULE_TICK_INTERVAL_MS) {
      const scheduleScopes = [
        ...new Set([...repositories.map((repo) => repo.repoId), ...listScheduleScopeIds(this.controllerHome)]),
      ];
      await tickSchedules(this.controllerHome, scheduleScopes);
      this.lastModelOwnedReadyRepoIds = computeModelOwnedReadyRepoIds(this.controllerHome, repositories, now);
      if (this.lastModelOwnedReadyRepoIds.length > 0) {
        try {
          const brainResults = await this.conductorBrainTick(this.controllerHome, this.lastModelOwnedReadyRepoIds, {
            nowMs: now,
          });
          const active = brainResults.filter((r) => r.outcome !== 'skipped');
          if (active.length > 0) {
            this.lastConductorBrainAt = new Date(now).toISOString();
            this.lastConductorBrainSummary = active
              .map(
                (r) =>
                  `${r.repoId}:${r.outcome}${r.admittedCount ? `(${r.admittedCount})` : ''}${r.reason ? `:${r.reason}` : ''}`,
              )
              .join(', ')
              .slice(0, 300);
          }
        } catch (error) {
          console.error('[forge scheduler] Conductor brain tick deferred:', error);
        }
      }
      this.lastScheduleTick = now;
    }
    refreshSchedulerRepositoryProjections({
      controllerHome: this.controllerHome,
      repositories,
      dirtyRepositories: dirtyProjectionRepositories,
      projectionRefreshRepoIds: new Set<string>(),
      controllerPid: this.controllerPid,
    });
    const completedAt = new Date().toISOString();
    this.lastHeartbeatAt = completedAt;
    this.lastTickAt = completedAt;
    this.persistState();
    let activeResourceTasks = 0;
    try {
      const telemetry = this.getResourceTelemetry(Date.now());
      activeResourceTasks = telemetry.counts.running + telemetry.counts.queued;
    } catch {
      activeResourceTasks = 0;
    }
    const activeJobs = activeResourceTasks + dispatchedActiveRequirements + this.maintenanceChildren.size;
    return { activeJobs };
  }

  async run(signal?: AbortSignal): Promise<void> {
    try {
      writeAgentExecutableReadinessSnapshot(this.controllerHome);
    } catch (error) {
      console.error(
        '[forge scheduler] Agent executable readiness probe failed:',
        error instanceof Error ? error.message : String(error),
      );
    }
    this.lastHeartbeatAt = new Date().toISOString();
    this.persistState(true);
    const heartbeatTimer = setInterval(() => {
      this.lastHeartbeatAt = new Date().toISOString();
      // Do NOT mirror heartbeat into lastTickAt: lastTickAt must strictly
      // reflect completed ticks so stalled tick loops are observable (#746).
      this.persistState(true);
    }, this.config.heartbeatIntervalMs);
    heartbeatTimer.unref?.();
    let activeJobs = 0;
    try {
      while (!signal?.aborted) {
        const wakeRevisionBeforeTick = readSchedulerWakeSignal(this.controllerHome).revision;
        let tickFailed = false;
        try {
          activeJobs = (await this.tick()).activeJobs;
        } catch (error) {
          if (this.fatalOnTickError) throw error;
          tickFailed = true;
          this.lastHeartbeatAt = new Date().toISOString();
          this.persistState(true);
          console.error('[forge scheduler] tick failed:', error);
        }
        const now = Date.now();
        const delayMs = tickFailed
          ? this.config.pollIntervalMs
          : activeJobs > 0
            ? schedulerActiveWaitDelayMs({
                nowMs: now,
                lastReconcileAt: this.lastReconcile,
              })
            : schedulerIdleWaitDelayMs({
                nowMs: now,
                lastScheduleTickAt: this.lastScheduleTick,
              });
        const waitResult = await waitForSchedulerWakeSignal(
          this.controllerHome,
          wakeRevisionBeforeTick,
          delayMs,
          signal,
          {
            // fs.watch is authoritative for ordinary wakeups. Polling is only a
            // lost-event safety net, so active execution must not regress to a
            // 250ms JSON-read loop after removing the full-tick poll.
            fallbackPollMs: Math.min(5_000, Math.max(1_000, delayMs)),
          },
        );
        if (waitResult === 'aborted') break;
      }
    } finally {
      clearInterval(heartbeatTimer);
      await cleanupSchedulerWorkerProcesses(this.maintenanceChildren);
    }
  }
}
