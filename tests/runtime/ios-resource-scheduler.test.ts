import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ensureControllerHome } from '../../src/effects/controller-home';
import { setHostBuildCpuProbeForTest } from '../../src/runtime/resources/leases/host-build-admission';
import { listActiveLeases } from '../../src/runtime/resources/leases/store';
import {
  acquireIosResourceSlot,
  buildIosResourceDedupKey,
  getIosResourceSchedulerStatus,
  inferIosResourceSpecFromCommand,
  setIosProcessSignalHooksForTest,
} from '../../src/runtime/resources/leases/ios-resource-scheduler';

const roots: string[] = [];

function createHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'forge-ios-scheduler-'));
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
  setHostBuildCpuProbeForTest(() => ({ cpus: 10, load: 2, memoryFreePercent: 60 }));
  setIosProcessSignalHooksForTest(undefined);
});

afterEach(() => {
  setHostBuildCpuProbeForTest(undefined);
  setIosProcessSignalHooksForTest(undefined);
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('iOS Resource Scheduler (queueing, dedup supersede, tiered preemption)', () => {
  test('queues under CPU pressure and admits once host headroom recovers', async () => {
    const home = createHome();
    let overloaded = true;
    setHostBuildCpuProbeForTest(() =>
      overloaded ? { cpus: 10, load: 9.2, memoryFreePercent: 55 } : { cpus: 10, load: 3.0, memoryFreePercent: 55 },
    );

    const queued = await acquireIosResourceSlot(home, {
      taskId: 'ios-queued-only',
      repoId: 'PulseMetronomeApp',
      scheme: 'PulseMetronome',
      bundleId: 'com.greyson.PulseMetronome',
      destinationUDID: '00008150-000429063E01401C',
      tier: 'interactive_device',
      waitForSlotMs: 0,
      leaseOptions: EPHEMERAL_OPTIONS,
    });
    expect(queued.admitted).toBe(false);
    expect(queued.queued).toBe(true);
    expect(queued.task.status).toBe('queued');
    queued.cancel('cleanup');

    setTimeout(() => {
      overloaded = false;
    }, 80);

    const awaited = await acquireIosResourceSlot(home, {
      taskId: 'ios-wait-admit',
      repoId: 'PulseMetronomeApp',
      scheme: 'PulseMetronome',
      bundleId: 'com.greyson.PulseMetronome',
      destinationUDID: '00008150-000429063E01401C',
      tier: 'interactive_device',
      waitForSlotMs: 2_000,
      pollIntervalMs: 30,
      leaseOptions: EPHEMERAL_OPTIONS,
    });
    expect(awaited.admitted).toBe(true);
    expect(awaited.task.status).toBe('running');
    expect(listActiveLeases(home, 'PulseMetronomeApp').length).toBeGreaterThanOrEqual(1);
    awaited.release();
    expect(listActiveLeases(home, 'PulseMetronomeApp').length).toBe(0);
  });

  test('supersedes stale running and queued tasks with the same bundleId/device and signals old PID', async () => {
    const home = createHome();
    const signals: Array<{ pid: number; signal: string }> = [];
    setIosProcessSignalHooksForTest({
      killProcess: (pid, signal) => {
        signals.push({ pid, signal });
      },
    });

    const first = await acquireIosResourceSlot(home, {
      taskId: 'ios-run-1',
      repoId: 'PulseMetronomeApp',
      scheme: 'PulseMetronome',
      bundleId: 'com.greyson.PulseMetronome',
      destinationUDID: '00008150-000429063E01401C',
      tier: 'interactive_device',
      pid: 4242,
      waitForSlotMs: 0,
      leaseOptions: EPHEMERAL_OPTIONS,
    });
    expect(first.admitted).toBe(true);

    // Same bundleId + device arrives: must evict first, release its leases, send SIGTERM to pid 4242, and admit second
    const second = await acquireIosResourceSlot(home, {
      taskId: 'ios-run-2',
      repoId: 'PulseMetronomeApp',
      scheme: 'PulseMetronome',
      bundleId: 'com.greyson.PulseMetronome',
      destinationUDID: '00008150-000429063E01401C',
      tier: 'interactive_device',
      pid: 5353,
      waitForSlotMs: 0,
      leaseOptions: EPHEMERAL_OPTIONS,
    });
    expect(second.admitted).toBe(true);
    expect(second.supersededTasks.map((t) => t.taskId)).toEqual(['ios-run-1']);
    expect(signals).toEqual([{ pid: 4242, signal: 'SIGTERM' }]);

    const telemetry = getIosResourceSchedulerStatus(home);
    expect(telemetry.counts.superseded).toBe(1);
    expect(telemetry.counts.running).toBe(1);
    expect(telemetry.runningTasks[0]?.taskId).toBe('ios-run-2');

    // Now test queued task getting superseded while waiting
    setHostBuildCpuProbeForTest(() => ({ cpus: 10, load: 9.5, memoryFreePercent: 55 }));
    const waitingPromise = acquireIosResourceSlot(home, {
      taskId: 'ios-wait-old',
      repoId: 'PulseMetronomeApp',
      bundleId: 'com.greyson.Leafspan',
      destinationUDID: 'SIM-IPAD-1',
      tier: 'ci_verify',
      waitForSlotMs: 2_000,
      pollIntervalMs: 30,
      leaseOptions: EPHEMERAL_OPTIONS,
    });

    await new Promise((r) => setTimeout(r, 60));
    const replacement = await acquireIosResourceSlot(home, {
      taskId: 'ios-wait-new',
      repoId: 'PulseMetronomeApp',
      bundleId: 'com.greyson.Leafspan',
      destinationUDID: 'SIM-IPAD-1',
      tier: 'ci_verify',
      waitForSlotMs: 0,
      leaseOptions: EPHEMERAL_OPTIONS,
    });
    expect(replacement.supersededTasks.map((t) => t.taskId)).toEqual(['ios-wait-old']);
    await expect(waitingPromise).rejects.toThrow('IOS_TASK_SUPERSEDED');

    second.release();
    replacement.cancel('done');
  });

  test('interactive_device preempts background_index on device conflict and CPU pressure', async () => {
    const home = createHome();
    const signals: Array<{ pid: number; signal: string }> = [];
    setIosProcessSignalHooksForTest({
      killProcess: (pid, signal) => {
        signals.push({ pid, signal });
      },
    });

    const bg = await acquireIosResourceSlot(home, {
      taskId: 'bg-index-1',
      repoId: 'Leafspan',
      scheme: 'Leafspan',
      tier: 'background_index',
      pid: 7777,
      waitForSlotMs: 0,
      leaseOptions: EPHEMERAL_OPTIONS,
    });
    expect(bg.admitted).toBe(true);

    // Simulate CPU pressure while bg-index-1 is running; interactive_device should preempt bg-index-1
    let preempted = false;
    setHostBuildCpuProbeForTest(() =>
      preempted ? { cpus: 10, load: 4.0, memoryFreePercent: 60 } : { cpus: 10, load: 9.0, memoryFreePercent: 60 },
    );

    const interactive = await acquireIosResourceSlot(home, {
      taskId: 'interactive-device-1',
      repoId: 'PulseMetronomeApp',
      scheme: 'PulseMetronome',
      bundleId: 'com.greyson.PulseMetronome',
      destinationUDID: '00008150-000429063E01401C',
      tier: 'interactive_device',
      waitForSlotMs: 0,
      leaseOptions: EPHEMERAL_OPTIONS,
      onPreempt: () => {
        preempted = true;
      },
    });

    expect(interactive.preemptedTasks.map((t) => t.taskId)).toEqual(['bg-index-1']);
    expect(signals).toEqual([{ pid: 7777, signal: 'SIGTERM' }]);
    expect(interactive.admitted).toBe(true);
    interactive.release();
  });

  test('infers tier, scheme, UDID, and dedupKey from iOS build/device commands', () => {
    const devSpec = inferIosResourceSpecFromCommand(
      'xcrun devicectl device install app --device 00008150-000429063E01401C /tmp/App.app',
      { repoId: 'PulseMetronomeApp', bundleId: 'com.greyson.PulseMetronome' },
    );
    expect(devSpec?.tier).toBe('interactive_device');
    expect(devSpec?.destinationUDID).toBe('00008150-000429063E01401C');
    expect(devSpec?.dedupKey).toBe('ios:bundle:com.greyson.PulseMetronome:device:00008150-000429063E01401C');

    const xcSpec = inferIosResourceSpecFromCommand(
      'xcodebuild -project PulseMetronome.xcodeproj -scheme PulseMetronome -destination id=00008150-000429063E01401C build',
      { repoId: 'PulseMetronomeApp' },
    );
    expect(xcSpec?.scheme).toBe('PulseMetronome');
    expect(xcSpec?.destinationUDID).toBe('00008150-000429063E01401C');
    expect(xcSpec?.dedupKey).toBe(
      buildIosResourceDedupKey({
        repoId: 'PulseMetronomeApp',
        scheme: 'PulseMetronome',
        destinationUDID: '00008150-000429063E01401C',
      }),
    );
  });
});
