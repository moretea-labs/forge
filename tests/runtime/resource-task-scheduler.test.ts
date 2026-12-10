import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ensureControllerHome } from '../../src/effects/controller-home';
import { readRuntimeEvents } from '../../src/runtime/evidence/event-ledger';
import { GlobalScheduler } from '../../src/runtime/control-plane/global-scheduler/scheduler';
import { setHostBuildCpuProbeForTest } from '../../src/runtime/resources/leases/host-build-admission';
import {
  acquireExecutionLeases,
  listActiveLeases,
  releaseExecutionLeases,
} from '../../src/runtime/resources/leases/store';
import {
  assertHostWorkCapacity,
  cancelResourceTask,
  cleanupExpiredResourceTasks,
  getResourceSchedulerTelemetry,
  hostBuildParallelism,
  releaseResourceTask,
  submitResourceTask,
  updateResourceTaskPriority,
} from '../../src/runtime/resources/leases/task-scheduler';

const roots: string[] = [];

function createHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'forge-resource-scheduler-'));
  roots.push(home);
  ensureControllerHome(home);
  return home;
}

const EPHEMERAL_OPTIONS = {
  visibility: 'ephemeral' as const,
  notifyScheduler: false,
  invalidateProjection: false,
  emitRuntimeEvent: false,
};

beforeEach(() => {
  setHostBuildCpuProbeForTest(() => ({ cpus: 10, load: 2, memoryFreePercent: 55 }));
});

afterEach(() => {
  setHostBuildCpuProbeForTest(undefined);
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('Resource task scheduler, preemption, cancellation, and telemetry', () => {
  test('admits and releases leases while reflecting host capacity and parallelism', () => {
    const home = createHome();
    expect(() => assertHostWorkCapacity()).not.toThrow();
    expect(hostBuildParallelism()).toBe(6);

    const submitted = submitResourceTask(home, {
      taskId: 'build-1',
      repoId: 'repo-ios',
      kind: 'ios.build',
      priority: 'normal',
      claims: [{ resourceKey: 'host-service:ios-build', mode: 'write' }],
      leaseOptions: EPHEMERAL_OPTIONS,
    });
    expect(submitted.admitted).toBe(true);
    expect(submitted.task.status).toBe('running');
    expect(submitted.recommendedParallelism).toBe(6);
    expect(listActiveLeases(home, 'repo-ios').length).toBe(1);

    const released = releaseResourceTask(home, 'build-1', { leaseOptions: EPHEMERAL_OPTIONS });
    expect(released.releasedLeaseCount).toBe(1);
    expect(released.task.status).toBe('completed');
    expect(listActiveLeases(home, 'repo-ios').length).toBe(0);

    setHostBuildCpuProbeForTest(() => ({ cpus: 10, load: 9, memoryFreePercent: 50 }));
    expect(() => assertHostWorkCapacity()).toThrow('HOST_RESOURCE_PRESSURE');
    const pressureBlocked = submitResourceTask(home, {
      taskId: 'build-overloaded',
      repoId: 'repo-ios',
      kind: 'ios.build',
      priority: 'high',
      claims: [{ resourceKey: 'host-service:ios-build', mode: 'write' }],
      leaseOptions: EPHEMERAL_OPTIONS,
    });
    expect(pressureBlocked.admitted).toBe(false);
    expect(pressureBlocked.task.status).toBe('queued');
    expect(pressureBlocked.blockers[0]?.resourceKey).toBe('host-service:ios-build:cpu-pressure');
  });

  test('preempts lower-priority preemptible task, records preemption, and cleans holder leases', () => {
    const home = createHome();
    const preemptCallbacks: string[] = [];

    const low = submitResourceTask(home, {
      taskId: 'low-task',
      repoId: 'repo-a',
      kind: 'ios.xcode_test',
      priority: 'low',
      preemptible: true,
      claims: [{ resourceKey: 'host-service:ios-simulator-test:udid:SIM-1', mode: 'write' }],
      leaseOptions: { visibility: 'durable' },
    });
    expect(low.admitted).toBe(true);
    expect(listActiveLeases(home, 'repo-a').length).toBe(1);

    const critical = submitResourceTask(home, {
      taskId: 'critical-task',
      repoId: 'repo-b',
      kind: 'ios.smoke_review',
      priority: 'critical',
      claims: [{ resourceKey: 'host-service:ios-simulator-test:udid:SIM-1', mode: 'write' }],
      leaseOptions: { visibility: 'durable' },
      onPreempt: (victim) => preemptCallbacks.push(victim.taskId),
    });

    expect(critical.admitted).toBe(true);
    expect(critical.task.status).toBe('running');
    expect(critical.preemptedTasks.map((entry) => entry.taskId)).toEqual(['low-task']);
    expect(preemptCallbacks).toEqual(['low-task']);
    expect(listActiveLeases(home, 'repo-a').length).toBe(0);
    expect(listActiveLeases(home, 'repo-b').length).toBe(1);

    const events = readRuntimeEvents(home, 'repo-a', { entityType: 'lease' });
    expect(events.some((event) => event.eventType === 'lease_preempted')).toBe(true);

    const telemetry = getResourceSchedulerTelemetry(home);
    expect(telemetry.counts.running).toBe(1);
    expect(telemetry.counts.preempted).toBe(1);
    expect(telemetry.recentPreemptions.length).toBe(1);
    expect(telemetry.recentPreemptions[0]?.preemptedByTaskId).toBe('critical-task');
    expect(telemetry.recentPreemptions[0]?.releasedLeaseCount).toBe(1);
  });

  test('does not preempt non-preemptible or equal-priority holders', () => {
    const home = createHome();

    const pinnedNormal = submitResourceTask(home, {
      taskId: 'pinned-normal',
      repoId: 'repo-a',
      kind: 'ios.build',
      priority: 'normal',
      preemptible: false,
      claims: [{ resourceKey: 'host-service:ios-build', mode: 'write' }],
      leaseOptions: EPHEMERAL_OPTIONS,
    });
    expect(pinnedNormal.admitted).toBe(true);

    const highWaiting = submitResourceTask(home, {
      taskId: 'high-waiting',
      repoId: 'repo-b',
      kind: 'ios.build',
      priority: 'high',
      claims: [{ resourceKey: 'host-service:ios-build', mode: 'write' }],
      leaseOptions: EPHEMERAL_OPTIONS,
    });
    expect(highWaiting.admitted).toBe(false);
    expect(highWaiting.task.status).toBe('queued');
    expect(highWaiting.preemptedTasks.length).toBe(0);
  });

  test('supports dynamic priority refresh, task cancellation, and next-in-queue dispatch', () => {
    const home = createHome();

    const holder = submitResourceTask(home, {
      taskId: 'holder',
      repoId: 'repo-a',
      kind: 'ios.build',
      priority: 'normal',
      preemptible: true,
      claims: [{ resourceKey: 'host-service:ios-build', mode: 'write' }],
      leaseOptions: EPHEMERAL_OPTIONS,
    });
    expect(holder.admitted).toBe(true);

    const queuedA = submitResourceTask(home, {
      taskId: 'queued-a',
      repoId: 'repo-b',
      kind: 'ios.build',
      priority: 'low',
      claims: [{ resourceKey: 'host-service:ios-build', mode: 'write' }],
      allowPreemption: false,
      leaseOptions: EPHEMERAL_OPTIONS,
    });
    const queuedB = submitResourceTask(home, {
      taskId: 'queued-b',
      repoId: 'repo-c',
      kind: 'ios.build',
      priority: 'low',
      claims: [{ resourceKey: 'host-service:ios-build', mode: 'write' }],
      allowPreemption: false,
      leaseOptions: EPHEMERAL_OPTIONS,
    });
    expect(queuedA.admitted).toBe(false);
    expect(queuedB.admitted).toBe(false);

    // Cancel queued-a before it runs
    const cancelledQueued = cancelResourceTask(home, 'queued-a', 'No longer needed', {
      leaseOptions: EPHEMERAL_OPTIONS,
    });
    expect(cancelledQueued.cancelled).toBe(true);
    expect(cancelledQueued.task.status).toBe('cancelled');
    expect(cancelledQueued.releasedLeaseCount).toBe(0);

    // Promote queued-b to high without triggering immediate preemption, then cancel holder to dispatch queued-b
    const refreshed = updateResourceTaskPriority(home, 'queued-b', 'high', {
      triggerPreemption: false,
      leaseOptions: EPHEMERAL_OPTIONS,
    });
    expect(refreshed.task.priority).toBe('high');
    expect(refreshed.task.preemptible).toBe(false);
    expect(refreshed.admitted).toBe(false);

    const cancelledHolder = cancelResourceTask(home, 'holder', 'Superseded commit', {
      leaseOptions: EPHEMERAL_OPTIONS,
    });
    expect(cancelledHolder.cancelled).toBe(true);
    expect(cancelledHolder.releasedLeaseCount).toBe(1);
    expect(cancelledHolder.dispatchedTaskIds).toEqual(['queued-b']);

    // Dynamic priority escalation WITH preemption enabled immediately preempts a preemptible running task
    const holder2 = submitResourceTask(home, {
      taskId: 'holder-2',
      repoId: 'repo-d',
      kind: 'ios.simulator',
      priority: 'low',
      preemptible: true,
      claims: [{ resourceKey: 'host-service:ios-simulator-test:udid:SIM-2', mode: 'write' }],
      leaseOptions: EPHEMERAL_OPTIONS,
    });
    expect(holder2.admitted).toBe(true);

    const waiter2 = submitResourceTask(home, {
      taskId: 'waiter-2',
      repoId: 'repo-e',
      kind: 'ios.simulator',
      priority: 'low',
      claims: [{ resourceKey: 'host-service:ios-simulator-test:udid:SIM-2', mode: 'write' }],
      allowPreemption: false,
      leaseOptions: EPHEMERAL_OPTIONS,
    });
    expect(waiter2.admitted).toBe(false);

    const escalated = updateResourceTaskPriority(home, 'waiter-2', 'critical', {
      triggerPreemption: true,
      leaseOptions: EPHEMERAL_OPTIONS,
    });
    expect(escalated.admitted).toBe(true);
    expect(escalated.preemptedTasks.map((entry) => entry.taskId)).toEqual(['holder-2']);
  });

  test('cleans up expired queued tasks, reconciles stale running tasks, and integrates with GlobalScheduler telemetry', () => {
    const home = createHome();
    const baseMs = Date.parse('2026-12-01T10:00:00.000Z');

    // External lease holds resource so queued task stays queued
    const external = acquireExecutionLeases(
      home,
      'repo-ext',
      'external-job',
      [{ resourceKey: 'host-service:ios-build', mode: 'write' }],
      { ...EPHEMERAL_OPTIONS, ttlMs: 30_000 },
    );
    expect(external.acquired).toBe(true);

    const queued = submitResourceTask(home, {
      taskId: 'expiring-waiter',
      repoId: 'repo-wait',
      kind: 'ios.build',
      priority: 'normal',
      claims: [{ resourceKey: 'host-service:ios-build', mode: 'write' }],
      queueTimeoutMs: 5_000,
      allowPreemption: false,
      nowMs: baseMs,
      leaseOptions: EPHEMERAL_OPTIONS,
    });
    expect(queued.admitted).toBe(false);

    // Running task whose lease is later removed externally
    const staleRunner = submitResourceTask(home, {
      taskId: 'stale-runner',
      repoId: 'repo-stale',
      kind: 'ios.simulator',
      priority: 'normal',
      claims: [{ resourceKey: 'host-service:ios-simulator-test:udid:SIM-STALE', mode: 'write' }],
      nowMs: baseMs,
      leaseOptions: EPHEMERAL_OPTIONS,
    });
    expect(staleRunner.admitted).toBe(true);
    releaseExecutionLeases(
      home,
      'repo-stale',
      staleRunner.task.ownerJobId,
      staleRunner.task.leaseRefs,
      EPHEMERAL_OPTIONS,
    );

    const cleanup = cleanupExpiredResourceTasks(home, baseMs + 10_000, { leaseOptions: EPHEMERAL_OPTIONS });
    expect(cleanup.expiredQueued).toBe(1);
    expect(cleanup.staleRunningCleaned).toBe(1);
    expect(cleanup.remainingQueued).toBe(0);
    expect(cleanup.remainingRunning).toBe(0);

    const scheduler = new GlobalScheduler(home);
    const telemetry = scheduler.getResourceTelemetry(baseMs + 10_000);
    expect(telemetry.counts.expired).toBe(2);
    expect(telemetry.activeLeasesCount).toBe(1);
    expect(telemetry.hostCapacity.allowed).toBe(true);

    releaseExecutionLeases(home, 'repo-ext', 'external-job', external.leases, EPHEMERAL_OPTIONS);
  });

  test('GlobalScheduler.tick reports real activeJobs from running/queued resource tasks and reconciles stale tasks (#746)', async () => {
    const home = createHome();
    const nowMs = Date.now();

    // Admit one active running resource task (with live lease)
    const active = submitResourceTask(home, {
      taskId: 'active-build-746',
      repoId: 'repo-746',
      kind: 'ios.build',
      priority: 'normal',
      claims: [{ resourceKey: 'host-service:ios-build', mode: 'write' }],
      nowMs,
      leaseOptions: { ...EPHEMERAL_OPTIONS, ttlMs: 60_000 },
    });
    expect(active.admitted).toBe(true);

    const scheduler = new GlobalScheduler(home, { pollIntervalMs: 50 });
    const firstTick = await scheduler.tick();
    expect(firstTick.activeJobs).toBeGreaterThanOrEqual(1);

    // Release lease externally so the running task becomes stale; next tick after reconciliation clears it.
    releaseExecutionLeases(home, 'repo-746', active.task.ownerJobId, active.task.leaseRefs, EPHEMERAL_OPTIONS);
    const cleaned = cleanupExpiredResourceTasks(home, Date.now(), { leaseOptions: EPHEMERAL_OPTIONS });
    expect(cleaned.staleRunningCleaned).toBe(1);

    const idleTick = await scheduler.tick();
    expect(idleTick.activeJobs).toBe(0);
  });
});
