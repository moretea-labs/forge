import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'bun:test';
import {
  resetConductorBrainThrottleForTests,
  runConductorBrainRoundForRepo,
} from '../../src/runtime/autopilot/conductor-brain';
import { listConductorDecisions, setBotRepoPolicy, upsertBotProfile } from '../../src/runtime/bots';

const tempHomes: string[] = [];

function createTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-cond-brain-'));
  tempHomes.push(dir);
  return dir;
}

afterEach(() => {
  resetConductorBrainThrottleForTests();
  while (tempHomes.length > 0) rmSync(tempHomes.pop()!, { recursive: true, force: true });
});

describe('Active Conductor Brain loop', () => {
  it('stays disabled by default and never makes implicit model calls', async () => {
    const home = createTempHome();
    const res = await runConductorBrainRoundForRepo(home, 'repo-brain', { enabled: false });
    expect(res).toMatchObject({ repoId: 'repo-brain', outcome: 'skipped', reason: 'brain_disabled' });
  });

  it('skips supervised repos and admits structured decisions with cooldown throttling for model_owned_auto repos', async () => {
    const home = createTempHome();
    const nowMs = Date.parse('2026-12-31T16:00:00Z');
    upsertBotProfile(home, {
      botId: 'dev-b',
      name: 'Dev B',
      playbooks: ['design', 'implement'],
      defaultRepoId: 'repo-brain',
    });

    // Supervised mode must be skipped.
    setBotRepoPolicy(home, {
      repoId: 'repo-brain',
      enforcementMode: 'advisory',
      stage: null,
      delegationEnvelope: { mode: 'supervised', maxEffectClass: 'readonly' },
      now: new Date(nowMs),
    });
    const supervised = await runConductorBrainRoundForRepo(home, 'repo-brain', {
      nowMs,
      modelRound: async () => {
        throw new Error('should not be called');
      },
    });
    expect(supervised).toMatchObject({ outcome: 'skipped', reason: 'delegation_envelope_not_auto' });

    // Promote to full_delegation -> brain admits decision once, then throttles repeat calls.
    setBotRepoPolicy(home, {
      repoId: 'repo-brain',
      enforcementMode: 'advisory',
      stage: null,
      delegationEnvelope: { mode: 'full_delegation', maxEffectClass: 'workspace_write', allowParallelUnits: true },
      now: new Date(nowMs),
    });
    let calls = 0;
    const first = await runConductorBrainRoundForRepo(home, 'repo-brain', {
      nowMs,
      modelRound: async ({ snapshotJson }) => {
        calls += 1;
        expect(snapshotJson).toContain('repo-brain');
        return JSON.stringify({
          summary: 'Start design pass before implementation',
          units: [{ unitId: 'u-design', playbookId: 'design', rationale: 'Clarify IA first', claims: ['docs/'] }],
        });
      },
    });
    expect(first).toMatchObject({ outcome: 'admitted', admittedCount: 1 });
    expect(calls).toBe(1);
    expect(listConductorDecisions(home, 'repo-brain', 1)[0]?.admittedUnits[0]?.playbookId).toBe('design');

    const throttled = await runConductorBrainRoundForRepo(home, 'repo-brain', {
      nowMs: nowMs + 60_000,
      modelRound: async () => {
        calls += 1;
        return { summary: 'duplicate', units: [{ playbookId: 'design', rationale: 'dup' }] };
      },
    });
    expect(throttled).toMatchObject({ outcome: 'skipped', reason: 'cooldown_active' });
    expect(calls).toBe(1);
  });
});
