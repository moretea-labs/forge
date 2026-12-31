import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'bun:test';
import { ForgeExecutorDispatcher } from '../../src/runtime/autopilot/executor-dispatch';
import { startForgeDispatchServer } from '../../adapters/mcp/transports/dispatch-http';
import {
  admitConductorDecision,
  listConductorDecisions,
  setBotRepoPolicy,
  upsertBotProfile,
} from '../../src/runtime/bots';
import { createRequirement } from '../../src/runtime/control-plane/persistence/requirement-store';

const tempHomes: string[] = [];

function createTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-dispatch-cond-'));
  tempHomes.push(dir);
  return dir;
}

afterEach(() => {
  while (tempHomes.length > 0) rmSync(tempHomes.pop()!, { recursive: true, force: true });
});

const CALM_HOST = { loadPerCore: 0.1, freeMemoryRatio: 0.7, heavyLocalBusy: false, writePressureHigh: false };

describe('ForgeExecutorDispatcher unified Conductor unit lifecycle', () => {
  it('claims distinct same-lane units atomically, releases on lease release/expiry, and keeps project open until all units finish', async () => {
    const home = createTempHome();
    const now = 1_767_200_000_000;
    upsertBotProfile(home, {
      botId: 'builder-u',
      name: 'Builder',
      playbooks: ['implement'],
      defaultRepoId: 'repo-cond',
    });
    setBotRepoPolicy(home, {
      repoId: 'repo-cond',
      enforcementMode: 'advisory',
      stage: null,
      delegationEnvelope: {
        mode: 'full_delegation',
        maxEffectClass: 'workspace_write',
        allowParallelUnits: true,
        maxParallelUnits: 3,
      },
      now: new Date(now),
    });
    createRequirement(
      { controllerHome: home },
      {
        repoId: 'repo-cond',
        requirementId: 'REQ-COND-1',
        title: 'Auth refactor',
        outcomeStatement: 'Clean auth',
        acceptanceCriteria: ['tests pass'],
      },
    );
    const admitted = admitConductorDecision(home, {
      repoId: 'repo-cond',
      summary: 'Two parallel disjoint implement units',
      units: [
        {
          unitId: 'u-a',
          playbookId: 'implement',
          requirementId: 'REQ-COND-1',
          rationale: 'Module A',
          claims: ['src/a'],
        },
        {
          unitId: 'u-b',
          playbookId: 'implement',
          requirementId: 'REQ-COND-2',
          rationale: 'Module B',
          claims: ['src/b'],
        },
      ],
      hostPressure: CALM_HOST,
      now: new Date(now),
    });

    const dispatcher = new ForgeExecutorDispatcher({
      controllerHome: home,
      loadProjects: () => [
        { id: 'condapp', name: 'CondApp', repositoryId: 'repo-cond', status: 'ready', priority: 30 },
      ],
      defaultMaxConcurrentPerAccount: 1,
      defaultMaxAccountsPerProject: 3,
      leaseTtlMs: 60_000,
      hostPressureOverride: CALM_HOST,
    });

    const sync1 = dispatcher.sync({
      executorId: 'exec-1',
      enabledProjects: ['condapp'],
      workers: [
        { workerId: 'w1', accountId: 'google:a@test.com', email: 'a@test.com', authUserIndex: 0, status: 'idle' },
        { workerId: 'w2', accountId: 'google:b@test.com', email: 'b@test.com', authUserIndex: 1, status: 'idle' },
      ],
      now,
    });
    expect(sync1.assignments).toHaveLength(2);
    expect(sync1.assignments.map((a) => a.conductorUnitId)).toEqual(['u-a', 'u-b']);

    // Persisted conductor units are both claimed atomically.
    const afterClaim = listConductorDecisions(home, 'repo-cond', 1)[0]!;
    expect(afterClaim.admittedUnits.find((u) => u.unitId === 'u-a')?.status).toBe('claimed');
    expect(afterClaim.admittedUnits.find((u) => u.unitId === 'u-b')?.status).toBe('claimed');

    // Releasing lease 1 releases u-a back to pending immediately.
    const leaseA = sync1.assignments[0]!;
    const leaseB = sync1.assignments[1]!;
    dispatcher.release({ leaseId: leaseA.leaseId, reason: 'quota_exhausted', now: now + 1000 });
    expect(listConductorDecisions(home, 'repo-cond', 1)[0]!.admittedUnits.find((u) => u.unitId === 'u-a')?.status).toBe(
      'pending',
    );

    // Worker 3 picks up u-a cleanly without conflicting with claimed u-b.
    const sync2 = dispatcher.sync({
      executorId: 'exec-2',
      enabledProjects: ['condapp'],
      workers: [
        { workerId: 'w3', accountId: 'google:c@test.com', email: 'c@test.com', authUserIndex: 0, status: 'idle' },
      ],
      now: now + 2000,
    });
    expect(sync2.assignments).toHaveLength(1);
    expect(sync2.assignments[0]?.conductorUnitId).toBe('u-a');

    // Completing u-a with outcomeVerdict MUST NOT mark project completed while u-b is active.
    const compA = dispatcher.complete({
      leaseId: sync2.assignments[0]!.leaseId,
      status: 'completed',
      outcomeVerdict: 'delivered',
      summary: 'Module A shipped',
      evidenceRefs: ['commit:aaa'],
      userVisibleValue: true,
      now: now + 3000,
    });
    expect(compA.ok).toBe(true);
    const midState = dispatcher.getState(now + 3000);
    expect(midState.projects.find((p) => p.id === 'condapp')?.status).toBe('running');
    expect(listConductorDecisions(home, 'repo-cond', 1)[0]!.outcome).toBeUndefined();

    // Completing u-b seals the parent Conductor decision outcome cleanly.
    dispatcher.complete({
      leaseId: leaseB.leaseId,
      status: 'completed',
      outcomeVerdict: 'progressed',
      summary: 'Module B validated',
      evidenceRefs: ['commit:bbb'],
      now: now + 4000,
    });
    const finalDecision = listConductorDecisions(home, 'repo-cond', 1)[0]!;
    expect(finalDecision.decisionId).toBe(admitted.decision.decisionId);
    expect(finalDecision.outcome?.verdict).toBe('progressed');
    expect(finalDecision.outcome?.evidenceRefs).toEqual(['commit:aaa', 'commit:bbb']);

    // HTTP /v1/dispatch/conductor exposes live multi-project overview.
    const server = await startForgeDispatchServer({ port: 0, dispatcher });
    try {
      const resp = await fetch(`http://${server.host}:${server.port}/v1/dispatch/conductor`);
      expect(resp.status).toBe(200);
      const body = (await resp.json()) as {
        ok: boolean;
        projects: Array<{ repoId: string; deliveredCount: number; needsConductorDecision: boolean }>;
      };
      expect(body.ok).toBe(true);
      const row = body.projects.find((p) => p.repoId === 'repo-cond');
      expect(row?.needsConductorDecision).toBe(true);
    } finally {
      await server.close();
    }
  });
});
