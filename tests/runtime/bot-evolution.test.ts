import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  evolveBotProfile,
  gcBotSpecialists,
  recordBotOutcomeTelemetry,
  rollbackBotProfile,
} from '../../src/runtime/bots/evolution';
import {
  getBotProfile,
  setBotGovernance,
  upsertBotProfile,
  writeBotSessionRun,
} from '../../src/runtime/bots/store';
import type { BotCadencePhase, BotSessionRun } from '../../src/runtime/bots/types';

let home: string;
const baseIso = '2026-12-24T10:00:00.000Z';

function ensureAssistant(botId: string): void {
  if (getBotProfile(home, botId)) return;
  upsertBotProfile(home, {
    botId,
    name: `Assistant ${botId}`,
    tier: 'assistant',
    lifecycle: 'reusable',
  }, new Date(baseIso));
}

function makePhase(overrides: Partial<BotCadencePhase> = {}): BotCadencePhase {
  return {
    id: 'implement',
    title: 'Implement',
    objective: 'Ship slice',
    writePolicy: 'scoped',
    maxTurns: 8,
    maxMinutes: 30,
    exitGate: {
      requireSelectedRequirement: true,
      requireVerifiedEvidence: true,
    },
    ...overrides,
  };
}

function makeRun(overrides: Partial<BotSessionRun> & { runId: string; botId: string }): BotSessionRun {
  return {
    schemaVersion: 2,
    repoId: 'repo_evolution_test',
    status: 'active',
    activePhaseIndex: 0,
    activePhaseId: 'implement',
    activeRequirementId: null,
    phaseStartedAt: baseIso,
    lastShiftAt: baseIso,
    phaseTurns: 0,
    totalTurns: 0,
    consecutiveSameTargetTurns: 0,
    consecutiveSameFocusTurns: 0,
    consecutiveNoProgressTurns: 0,
    lastTargets: [],
    turns: [],
    shifts: [],
    createdAt: baseIso,
    updatedAt: baseIso,
    ...overrides,
  };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'forge-bot-evolution-'));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('evolveBotProfile', () => {
  it('validates summary, existence, lock state, expectedRevision, and base cadence policy', () => {
    expect(() =>
      evolveBotProfile(home, { botId: 'bot-a', summary: '   ' }),
    ).toThrow('BOT_EVOLVE_SUMMARY_REQUIRED');

    expect(() =>
      evolveBotProfile(home, { botId: 'missing-bot', summary: 'update' }),
    ).toThrow('BOT_PROFILE_NOT_FOUND: missing-bot');

    upsertBotProfile(home, {
      botId: 'locked-bot',
      name: 'Locked',
      tier: 'assistant',
      lifecycle: 'reusable',
      locked: true,
    }, new Date(baseIso));
    expect(() =>
      evolveBotProfile(home, { botId: 'locked-bot', summary: 'try evolve' }),
    ).toThrow('BOT_EVOLUTION_LOCKED: locked-bot');

    upsertBotProfile(home, {
      botId: 'no-cadence-bot',
      name: 'No Cadence',
      tier: 'assistant',
      lifecycle: 'reusable',
    }, new Date(baseIso));
    expect(() =>
      evolveBotProfile(home, { botId: 'no-cadence-bot', summary: 'rev check', expectedRevision: 99 }),
    ).toThrow('BOT_REVISION_CONFLICT: expected 99, actual 1');

    expect(() =>
      evolveBotProfile(home, {
        botId: 'no-cadence-bot',
        summary: 'patch without base',
        cadencePatch: { cadenceIntervalMinutes: 15 },
      }),
    ).toThrow('BOT_EVOLVE_CADENCE_BASE_REQUIRED');
  });

  it('never weakens writePolicy or exitGate while merging allowed cadence fields', () => {
    ensureAssistant('lead-bot');
    upsertBotProfile(home, {
      botId: 'guarded-bot',
      name: 'Guarded Bot',
      tier: 'specialist',
      parentBotId: 'lead-bot',
      lifecycle: 'ephemeral',
      systemInstructions: 'v1 instructions',
      cadencePolicy: {
        schemaVersion: 2,
        cadenceIntervalMinutes: 20,
        antiSpin: { maxConsecutiveSameTargetTurns: 3, maxConsecutiveNoProgressTurns: 4 },
        phases: [
          makePhase({
            id: 'review',
            title: 'Review',
            writePolicy: 'readonly',
            maxTurns: 4,
            maxMinutes: 15,
            adaptiveBudget: { hardMaxTurns: 8 },
            exitGate: { requireSelectedRequirement: true, requireVerifiedEvidence: true },
          }),
        ],
      },
    }, new Date(baseIso));

    const evolved = evolveBotProfile(home, {
      botId: 'guarded-bot',
      summary: 'tighten focus and promote',
      expectedRevision: 1,
      systemInstructions: '  v2 instructions  ',
      promoteLifecycle: 'reusable',
      cadencePatch: {
        cadenceIntervalMinutes: 10,
        antiSpin: { maxConsecutiveNoProgressTurns: 2 },
        phases: [
          {
            id: 'review',
            title: 'Tampered',
            objective: 'Tampered',
            writePolicy: 'open',
            maxTurns: 6,
            maxMinutes: 25,
            exitCriteria: ['Check all edge cases'],
            allowedFocus: ['tests', 'docs'],
            adaptiveBudget: { hardMaxMinutes: 40 },
            exitGate: { requireSelectedRequirement: false, requireVerifiedEvidence: false },
          },
          makePhase({ id: 'injected_phase', writePolicy: 'open' }),
        ],
      },
      now: new Date('2026-12-24T11:00:00.000Z'),
    });

    expect(evolved.snapshotRevision).toBe(1);
    expect(evolved.bot.revision).toBe(2);
    expect(evolved.bot.lifecycle).toBe('reusable');
    expect(evolved.bot.systemInstructions).toBe('v2 instructions');
    expect(evolved.bot.evolution.failuresSinceEvolution).toBe(0);
    expect(evolved.bot.evolution.lastEvolutionSummary).toBe('tighten focus and promote');
    expect(evolved.bot.evolution.snapshots).toHaveLength(1);
    expect(evolved.bot.evolution.snapshots[0]?.systemInstructions).toBe('v1 instructions');

    const phases = evolved.bot.cadencePolicy?.phases ?? [];
    expect(phases).toHaveLength(1);
    const review = phases[0]!;
    expect(review.id).toBe('review');
    expect(review.title).toBe('Review');
    expect(review.writePolicy).toBe('readonly');
    expect(review.exitGate).toEqual({
      requireSelectedRequirement: true,
      requireVerifiedEvidence: true,
    });
    expect(review.maxTurns).toBe(6);
    expect(review.maxMinutes).toBe(25);
    expect(review.exitCriteria).toEqual(['Check all edge cases']);
    expect(review.allowedFocus).toEqual(['tests', 'docs']);
    expect(review.adaptiveBudget).toEqual({ hardMaxTurns: 8, hardMaxMinutes: 40 });
    expect(evolved.bot.cadencePolicy?.cadenceIntervalMinutes).toBe(10);
    expect(evolved.bot.cadencePolicy?.antiSpin?.maxConsecutiveSameTargetTurns).toBe(3);
    expect(evolved.bot.cadencePolicy?.antiSpin?.maxConsecutiveNoProgressTurns).toBe(2);
  });

  it('caps snapshot history to evolution.policy.maxSnapshots', () => {
    upsertBotProfile(home, {
      botId: 'capped-bot',
      name: 'Capped',
      tier: 'assistant',
      lifecycle: 'reusable',
      systemInstructions: 'r1',
      evolutionPolicy: { maxSnapshots: 2 },
    }, new Date(baseIso));

    evolveBotProfile(home, { botId: 'capped-bot', summary: 'to r2', systemInstructions: 'r2' });
    evolveBotProfile(home, { botId: 'capped-bot', summary: 'to r3', systemInstructions: 'r3' });
    const latest = evolveBotProfile(home, {
      botId: 'capped-bot',
      summary: 'to r4',
      systemInstructions: 'r4',
    });

    expect(latest.bot.revision).toBe(4);
    expect(latest.bot.evolution.snapshots.map((s) => s.revision)).toEqual([2, 3]);
    expect(latest.bot.evolution.snapshots.map((s) => s.systemInstructions)).toEqual(['r2', 'r3']);
  });

  it('rejects evolving an archived bot profile without mutating it', () => {
    upsertBotProfile(home, {
      botId: 'archived-evolve-bot',
      name: 'Archived Evolve',
      tier: 'assistant',
      lifecycle: 'archived',
      systemInstructions: 'frozen-v1',
    }, new Date(baseIso));

    expect(() =>
      evolveBotProfile(home, {
        botId: 'archived-evolve-bot',
        summary: 'should fail',
        systemInstructions: 'mutated-v2',
      }),
    ).toThrow('BOT_PROFILE_ARCHIVED: archived-evolve-bot');

    const profile = getBotProfile(home, 'archived-evolve-bot');
    expect(profile?.lifecycle).toBe('archived');
    expect(profile?.revision).toBe(1);
    expect(profile?.systemInstructions).toBe('frozen-v1');
    expect(profile?.evolution.snapshots).toEqual([]);
  });
});

describe('rollbackBotProfile', () => {
  it('throws on missing bot, locked bot, revision conflict, empty snapshots, or unknown targetRevision', () => {
    expect(() => rollbackBotProfile(home, { botId: 'absent' })).toThrow('BOT_PROFILE_NOT_FOUND: absent');

    upsertBotProfile(home, {
      botId: 'rb-bot',
      name: 'Rollback Bot',
      tier: 'assistant',
      lifecycle: 'reusable',
      systemInstructions: 'v1',
    }, new Date(baseIso));
    expect(() => rollbackBotProfile(home, { botId: 'rb-bot' })).toThrow(
      'BOT_NO_SNAPSHOT_TO_ROLLBACK: rb-bot',
    );
    expect(() => rollbackBotProfile(home, { botId: 'rb-bot', expectedRevision: 5 })).toThrow(
      'BOT_REVISION_CONFLICT: expected 5, actual 1',
    );

    evolveBotProfile(home, { botId: 'rb-bot', summary: 'v2', systemInstructions: 'v2' });
    expect(() => rollbackBotProfile(home, { botId: 'rb-bot', targetRevision: 99 })).toThrow(
      'BOT_SNAPSHOT_NOT_FOUND: rb-bot@r99',
    );

    upsertBotProfile(home, {
      botId: 'rb-bot',
      name: 'Rollback Bot',
      tier: 'assistant',
      lifecycle: 'reusable',
      locked: true,
    });
    expect(() => rollbackBotProfile(home, { botId: 'rb-bot' })).toThrow(
      'BOT_EVOLUTION_LOCKED: rb-bot',
    );
  });

  it('restores target revision or latest snapshot and truncates later snapshots', () => {
    ensureAssistant('lead');
    upsertBotProfile(home, {
      botId: 'rb-seq',
      name: 'Seq',
      tier: 'specialist',
      parentBotId: 'lead',
      lifecycle: 'reusable',
      systemInstructions: 'v1',
    }, new Date(baseIso));
    evolveBotProfile(home, { botId: 'rb-seq', summary: 'v2', systemInstructions: 'v2' });
    evolveBotProfile(home, { botId: 'rb-seq', summary: 'v3', systemInstructions: 'v3' });
    recordBotOutcomeTelemetry(home, { botId: 'rb-seq', outcome: 'failed' });

    const rolled = rollbackBotProfile(home, { botId: 'rb-seq', targetRevision: 1 });
    expect(rolled.restoredFromRevision).toBe(1);
    expect(rolled.bot.systemInstructions).toBe('v1');
    expect(rolled.bot.revision).toBe(4);
    expect(rolled.bot.evolution.snapshots).toEqual([]);
    expect(rolled.bot.evolution.consecutiveFailures).toBe(0);
    expect(rolled.bot.evolution.failuresSinceEvolution).toBe(0);
  });

  it('rejects rolling back an archived bot profile without mutating it', () => {
    ensureAssistant('lead');
    upsertBotProfile(home, {
      botId: 'archived-rb-bot',
      name: 'Archived Rollback',
      tier: 'specialist',
      parentBotId: 'lead',
      lifecycle: 'reusable',
      systemInstructions: 'v1',
    }, new Date(baseIso));
    evolveBotProfile(home, { botId: 'archived-rb-bot', summary: 'v2', systemInstructions: 'v2' });
    setBotGovernance(home, { botId: 'archived-rb-bot', lifecycle: 'archived' });

    expect(() => rollbackBotProfile(home, { botId: 'archived-rb-bot' })).toThrow(
      'BOT_PROFILE_ARCHIVED: archived-rb-bot',
    );

    const profile = getBotProfile(home, 'archived-rb-bot');
    expect(profile?.lifecycle).toBe('archived');
    expect(profile?.systemInstructions).toBe('v2');
    expect(profile?.evolution.snapshots).toHaveLength(1);
  });
});

describe('recordBotOutcomeTelemetry', () => {
  it('tracks metrics and auto-rolls back unlocked specialists after threshold failures', () => {
    ensureAssistant('lead');
    upsertBotProfile(home, {
      botId: 'spec-auto',
      name: 'Auto Spec',
      tier: 'specialist',
      parentBotId: 'lead',
      lifecycle: 'reusable',
      systemInstructions: 'stable-v1',
      evolutionPolicy: { autoRollbackAfterFailures: 2 },
    }, new Date(baseIso));
    evolveBotProfile(home, { botId: 'spec-auto', summary: 'risky-v2', systemInstructions: 'risky-v2' });

    const firstClean = recordBotOutcomeTelemetry(home, {
      botId: 'spec-auto',
      outcome: 'clean',
      now: new Date('2026-12-24T11:00:00.000Z'),
    });
    expect(firstClean.autoRolledBackFromRevision).toBeNull();
    expect(firstClean.bot.evolution.uses).toBe(1);
    expect(firstClean.bot.evolution.cleanPasses).toBe(1);
    expect(firstClean.bot.evolution.passRate).toBe(1);

    const firstFail = recordBotOutcomeTelemetry(home, {
      botId: 'spec-auto',
      outcome: 'failed',
      now: new Date('2026-12-24T11:10:00.000Z'),
    });
    expect(firstFail.autoRolledBackFromRevision).toBeNull();
    expect(firstFail.bot.evolution.failuresSinceEvolution).toBe(1);
    expect(firstFail.bot.evolution.passRate).toBe(0.5);

    const secondFail = recordBotOutcomeTelemetry(home, {
      botId: 'spec-auto',
      outcome: 'failed',
      now: new Date('2026-12-24T11:20:00.000Z'),
    });
    expect(secondFail.autoRolledBackFromRevision).toBe(1);
    expect(secondFail.bot.systemInstructions).toBe('stable-v1');
    expect(secondFail.bot.evolution.consecutiveFailures).toBe(0);
    expect(secondFail.bot.evolution.failuresSinceEvolution).toBe(0);
    expect(secondFail.bot.evolution.uses).toBe(3);
    expect(secondFail.bot.evolution.failures).toBe(2);
    expect(secondFail.bot.evolution.passRate).toBe(0.3333);
  });

  it('does not auto-rollback assistants or locked specialists', () => {
    upsertBotProfile(home, {
      botId: 'assistant-no-rb',
      name: 'Assistant',
      tier: 'assistant',
      lifecycle: 'reusable',
      systemInstructions: 'v1',
    }, new Date(baseIso));
    evolveBotProfile(home, { botId: 'assistant-no-rb', summary: 'v2', systemInstructions: 'v2' });
    recordBotOutcomeTelemetry(home, { botId: 'assistant-no-rb', outcome: 'failed' });
    const assistantRes = recordBotOutcomeTelemetry(home, { botId: 'assistant-no-rb', outcome: 'failed' });
    expect(assistantRes.autoRolledBackFromRevision).toBeNull();
    expect(assistantRes.bot.systemInstructions).toBe('v2');

    ensureAssistant('lead');
    upsertBotProfile(home, {
      botId: 'locked-spec',
      name: 'Locked Spec',
      tier: 'specialist',
      parentBotId: 'lead',
      lifecycle: 'reusable',
      systemInstructions: 'v1',
    }, new Date(baseIso));
    evolveBotProfile(home, { botId: 'locked-spec', summary: 'v2', systemInstructions: 'v2' });
    ensureAssistant('lead');
    setBotGovernance(home, { botId: 'locked-spec', locked: true });
    recordBotOutcomeTelemetry(home, { botId: 'locked-spec', outcome: 'failed' });
    const lockedRes = recordBotOutcomeTelemetry(home, { botId: 'locked-spec', outcome: 'failed' });
    expect(lockedRes.autoRolledBackFromRevision).toBeNull();
    expect(lockedRes.bot.systemInstructions).toBe('v2');
  });

  it('records failure telemetry on archived specialists without triggering auto-rollback', () => {
    ensureAssistant('lead');
    upsertBotProfile(home, {
      botId: 'archived-spec',
      name: 'Archived Spec',
      tier: 'specialist',
      parentBotId: 'lead',
      lifecycle: 'reusable',
      systemInstructions: 'v1',
      evolutionPolicy: { autoRollbackAfterFailures: 2 },
    }, new Date(baseIso));
    evolveBotProfile(home, { botId: 'archived-spec', summary: 'v2', systemInstructions: 'v2' });
    setBotGovernance(home, { botId: 'archived-spec', lifecycle: 'archived' });

    recordBotOutcomeTelemetry(home, { botId: 'archived-spec', outcome: 'failed' });
    const archivedRes = recordBotOutcomeTelemetry(home, { botId: 'archived-spec', outcome: 'failed' });
    expect(archivedRes.autoRolledBackFromRevision).toBeNull();
    expect(archivedRes.bot.lifecycle).toBe('archived');
    expect(archivedRes.bot.systemInstructions).toBe('v2');
    expect(archivedRes.bot.evolution.uses).toBe(2);
    expect(archivedRes.bot.evolution.failures).toBe(2);
    expect(archivedRes.bot.evolution.failuresSinceEvolution).toBe(2);
    expect(archivedRes.bot.evolution.snapshots).toHaveLength(1);
  });
});

describe('gcBotSpecialists', () => {
  it('supports dryRun, skips active/pinned/assistant/other-parent bots, and enforces ttlHours & archiveAfterDays', () => {
    const oldTime = new Date('2026-11-01T00:00:00.000Z'); // 53+ days before 2026-12-24T10:00Z
    const staleEphemeralTime = new Date('2026-12-22T00:00:00.000Z'); // 58h ago
    const freshTime = new Date('2026-12-24T09:00:00.000Z'); // 1h ago
    const now = new Date(baseIso);

    upsertBotProfile(home, {
      botId: 'lead-assistant',
      name: 'Lead',
      tier: 'assistant',
      lifecycle: 'reusable',
    }, oldTime);
    upsertBotProfile(home, {
      botId: 'spec-ephem-stale',
      name: 'Ephem Stale',
      tier: 'specialist',
      parentBotId: 'lead-assistant',
      lifecycle: 'ephemeral',
      ttlHours: 24,
    }, staleEphemeralTime);
    upsertBotProfile(home, {
      botId: 'spec-ephem-active',
      name: 'Ephem Active',
      tier: 'specialist',
      parentBotId: 'lead-assistant',
      lifecycle: 'ephemeral',
      ttlHours: 1,
    }, oldTime);
    upsertBotProfile(home, {
      botId: 'spec-ephem-fresh',
      name: 'Ephem Fresh',
      tier: 'specialist',
      parentBotId: 'lead-assistant',
      lifecycle: 'ephemeral',
      ttlHours: 24,
    }, freshTime);
    upsertBotProfile(home, {
      botId: 'spec-reusable-stale',
      name: 'Reusable Stale',
      tier: 'specialist',
      parentBotId: 'lead-assistant',
      lifecycle: 'reusable',
    }, oldTime);
    upsertBotProfile(home, {
      botId: 'spec-reusable-custom-policy',
      name: 'Reusable Custom Policy',
      tier: 'specialist',
      parentBotId: 'lead-assistant',
      lifecycle: 'reusable',
      evolutionPolicy: { archiveAfterDays: 90 },
    }, oldTime);
    upsertBotProfile(home, {
      botId: 'spec-pinned',
      name: 'Pinned',
      tier: 'specialist',
      parentBotId: 'lead-assistant',
      lifecycle: 'pinned',
    }, oldTime);
    ensureAssistant('other-assistant');
    upsertBotProfile(home, {
      botId: 'spec-other-parent',
      name: 'Other Parent',
      tier: 'specialist',
      parentBotId: 'other-assistant',
      lifecycle: 'ephemeral',
      ttlHours: 1,
    }, oldTime);

    writeBotSessionRun(
      home,
      makeRun({ runId: 'run-active-spec', botId: 'spec-ephem-active', status: 'active' }),
    );

    const preview = gcBotSpecialists(home, {
      parentBotId: 'lead-assistant',
      archiveAfterDays: 30,
      dryRun: true,
      now,
    });
    expect(preview.dryRun).toBe(true);
    expect(preview.deletedBotIds).toEqual(['spec-ephem-stale']);
    expect(preview.archivedBotIds).toEqual(['spec-reusable-stale']);
    expect(preview.skippedActiveBotIds).toEqual(['spec-ephem-active']);
    expect(getBotProfile(home, 'spec-ephem-stale')).not.toBeNull();
    expect(getBotProfile(home, 'spec-reusable-stale')?.lifecycle).toBe('reusable');

    const applied = gcBotSpecialists(home, {
      parentBotId: 'lead-assistant',
      archiveAfterDays: 30,
      dryRun: false,
      now,
    });
    expect(applied.dryRun).toBe(false);
    expect(applied.deletedBotIds).toEqual(['spec-ephem-stale']);
    expect(applied.archivedBotIds).toEqual(['spec-reusable-stale']);
    expect(applied.skippedActiveBotIds).toEqual(['spec-ephem-active']);
    expect(getBotProfile(home, 'spec-ephem-stale')).toBeNull();
    expect(getBotProfile(home, 'spec-reusable-stale')?.lifecycle).toBe('archived');
    expect(getBotProfile(home, 'spec-reusable-stale')?.revision).toBe(2);
    expect(getBotProfile(home, 'spec-reusable-custom-policy')?.lifecycle).toBe('reusable');
    expect(getBotProfile(home, 'spec-ephem-fresh')?.lifecycle).toBe('ephemeral');
    expect(getBotProfile(home, 'spec-pinned')?.lifecycle).toBe('pinned');
    expect(getBotProfile(home, 'spec-other-parent')?.lifecycle).toBe('ephemeral');
    expect(getBotProfile(home, 'lead-assistant')?.lifecycle).toBe('reusable');
  });
});
