import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ensureForgeInstanceIdentity } from '../../packages/kernel/identity/api/index';
import { SEMANTIC_SCOPE_KEY } from '../../src/effects/controller-home';
import { GlobalScheduler } from '../../src/runtime/control-plane/global-scheduler/scheduler';
import { touchSchedulerWakeSignal } from '../../src/runtime/control-plane/global-scheduler/wake-signal';
import type { Requirement } from '../../src/runtime/control-plane/persistence/requirement-store';
import { writeControlPlaneRecord } from '../../src/runtime/control-plane/persistence/sqlite-store';
import {
  exportSemanticSyncBundle,
  importSemanticSyncBundle,
} from '../../src/runtime/control-plane/workspace/semantic-sync-service';
import {
  writeProjectIdentity,
  writeProjectPlacement,
  writeWorkspaceIdentity,
} from '../../src/runtime/control-plane/workspace/workspace-store';
import {
  effectiveResourceTaskPriorityScore,
  getResourceSchedulerTelemetry,
  releaseResourceTask,
  RESOURCE_TASK_PRIORITY_WEIGHTS,
  submitResourceTask,
} from '../../src/runtime/resources/leases/task-scheduler';

const roots: string[] = [];

function tempControllerHome(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function makeRequirement(requirementId: string, projectId: string, outcomeStatement: string, revision: number): Requirement {
  return {
    schemaVersion: 1,
    requirementId,
    projectId,
    legacyAliases: [],
    title: `Requirement ${requirementId}`,
    outcomeStatement,
    acceptanceCriteria: ['Verified'],
    requiredDeliveryReferences: [],
    state: 'active',
    needsAttention: false,
    revision,
    createdAt: '2027-01-01T00:00:00.000Z',
    updatedAt: `2027-01-01T00:0${revision}:00.000Z`,
    auditRefs: [],
  };
}

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

describe('Refs #754 substrate convergence (A12, A13, A15, A16)', () => {
  test('A12: GlobalScheduler wakes immediately when a wake signal arrives during tick()', async () => {
    const controllerHome = tempControllerHome('forge-754-a12-');
    const abort = new AbortController();
    let tickCount = 0;
    const scheduler = new GlobalScheduler(controllerHome, { pollIntervalMs: 5_000, heartbeatIntervalMs: 60_000 });
    scheduler.tick = async () => {
      tickCount += 1;
      if (tickCount === 1) {
        touchSchedulerWakeSignal(controllerHome, 'in-flight-wake');
      } else if (tickCount >= 2) {
        abort.abort();
      }
      return { activeJobs: 0 };
    };

    const startedAt = Date.now();
    await scheduler.run(abort.signal);
    const elapsedMs = Date.now() - startedAt;

    expect(tickCount).toBeGreaterThanOrEqual(2);
    expect(elapsedMs).toBeLessThan(2_000);
  });

  test('A13: task-scheduler bounded aging prevents normal/low starvation while keeping critical precedence', () => {
    const controllerHome = tempControllerHome('forge-754-a13-');
    const t0 = Date.parse('2027-01-01T00:00:00.000Z');
    const claims = [{ resourceKey: 'shared-build-slot', mode: 'exclusive' as const }];

    const holder = submitResourceTask(controllerHome, {
      taskId: 'holder',
      repoId: 'repo-a',
      kind: 'build',
      priority: 'high',
      preemptible: false,
      claims,
      nowMs: t0,
    });
    expect(holder.admitted).toBe(true);

    const normalQueued = submitResourceTask(controllerHome, {
      taskId: 'normal-waiting',
      repoId: 'repo-a',
      kind: 'test',
      priority: 'normal',
      claims,
      nowMs: t0 + 1_000,
    });
    expect(normalQueued.admitted).toBe(false);

    const t4m = t0 + 4 * 60_000 + 2_000;
    const freshHigh = submitResourceTask(controllerHome, {
      taskId: 'high-fresh',
      repoId: 'repo-a',
      kind: 'test',
      priority: 'high',
      claims,
      nowMs: t4m,
    });
    expect(freshHigh.admitted).toBe(false);

    expect(
      effectiveResourceTaskPriorityScore(
        {
          priority: 'normal',
          priorityScore: RESOURCE_TASK_PRIORITY_WEIGHTS.normal,
          createdAt: new Date(t0 + 1_000).toISOString(),
        },
        t4m,
      ),
    ).toBe(90);
    expect(
      effectiveResourceTaskPriorityScore(
        {
          priority: 'critical',
          priorityScore: RESOURCE_TASK_PRIORITY_WEIGHTS.critical,
          createdAt: new Date(t4m).toISOString(),
        },
        t4m,
      ),
    ).toBe(100);

    const telemetry = getResourceSchedulerTelemetry(controllerHome, t4m);
    expect(telemetry.queuedTasks.map((t) => t.taskId)).toEqual(['normal-waiting', 'high-fresh']);

    const released = releaseResourceTask(controllerHome, 'holder', { nowMs: t4m });
    expect(released.dispatchedTaskIds).toEqual(['normal-waiting']);
  });

  test('A15/A16: semantic-sync exports SEMANTIC_SCOPE_KEY plans cleanly and rejects stale source revisions', () => {
    const sourceHome = tempControllerHome('forge-754-sync-src-');
    const targetHome = tempControllerHome('forge-754-sync-dst-');
    const sourceInstance = ensureForgeInstanceIdentity({
      controllerHome: sourceHome,
      preferredInstanceId: 'src-forge-754',
      now: () => '2027-01-01T00:00:00.000Z',
    });
    ensureForgeInstanceIdentity({
      controllerHome: targetHome,
      preferredInstanceId: 'dst-forge-754',
      now: () => '2027-01-01T00:00:00.000Z',
    });

    writeWorkspaceIdentity({
      controllerHome: sourceHome,
      value: { workspaceId: 'ws-sync', title: 'Sync WS' },
      expectedRevision: null,
    });
    writeProjectIdentity({
      controllerHome: sourceHome,
      value: {
        projectId: 'proj-target',
        workspaceId: 'ws-sync',
        displayName: 'Target Project',
        sourceFingerprint: 'a'.repeat(64),
      },
      expectedRevision: null,
    });
    writeProjectPlacement({
      controllerHome: sourceHome,
      value: {
        projectId: 'proj-target',
        forgeInstanceId: sourceInstance.instanceId,
        repositoryId: 'repo-target',
      },
      expectedRevision: null,
    });

    const reqRecord = writeControlPlaneRecord(sourceHome, {
      namespace: 'requirement',
      scope: 'controller',
      key: 'req-target-1',
      schemaVersion: 1,
      value: makeRequirement('req-target-1', 'proj-target', 'v1 outcome', 1),
      expectedRevision: null,
    });

    writeControlPlaneRecord(sourceHome, {
      namespace: 'plan_contract',
      scope: SEMANTIC_SCOPE_KEY,
      key: 'plan-semantic-1',
      schemaVersion: 1,
      action: 'plan_create',
      expectedRevision: null,
      value: {
        schemaVersion: 1,
        planId: 'plan-semantic-1',
        repoId: 'repo-target',
        requirementId: 'req-target-1',
        scopeKey: 'repo-target',
        sourceRevision: 'main',
        goal: 'Semantic-scoped plan',
        nonGoals: [],
        assumptions: [],
        resolvedDecisions: [],
        stopConditions: [],
        replanConditions: [],
        status: 'executing',
        steps: [],
        createdAt: '2027-01-01T00:00:00.000Z',
        updatedAt: '2027-01-01T00:00:00.000Z',
      },
    });

    const bundleV1 = exportSemanticSyncBundle({
      controllerHome: sourceHome,
      workspaceId: 'ws-sync',
      projectId: 'proj-target',
    });
    expect(bundleV1.records.some((r) => r.kind === 'plan' && r.id === 'plan-semantic-1')).toBe(true);
    expect(bundleV1.records.some((r) => r.kind === 'requirement' && r.id === 'req-target-1')).toBe(true);

    const receipt1 = importSemanticSyncBundle({ controllerHome: targetHome, bundle: bundleV1 });
    expect(receipt1.applied).toContain('requirement:req-target-1');
    expect(receipt1.applied).toContain('plan:plan-semantic-1');

    const receiptDup = importSemanticSyncBundle({ controllerHome: targetHome, bundle: bundleV1 });
    expect(receiptDup.applied).toEqual([]);
    expect(receiptDup.converged).toContain('requirement:req-target-1');

    writeControlPlaneRecord(sourceHome, {
      namespace: 'requirement',
      scope: 'controller',
      key: 'req-target-1',
      schemaVersion: 1,
      value: makeRequirement('req-target-1', 'proj-target', 'v2 outcome', 2),
      expectedRevision: reqRecord.revision,
    });
    const bundleV2 = exportSemanticSyncBundle({
      controllerHome: sourceHome,
      workspaceId: 'ws-sync',
      projectId: 'proj-target',
      targetReplicaRevisions: receipt1.replicaRevisions,
    });
    const receipt2 = importSemanticSyncBundle({ controllerHome: targetHome, bundle: bundleV2 });
    expect(receipt2.applied).toContain('requirement:req-target-1');

    expect(() =>
      importSemanticSyncBundle({
        controllerHome: targetHome,
        bundle: bundleV1,
      }),
    ).toThrow(/SEMANTIC_SYNC_STALE_SOURCE_REVISION/);
  });
});
