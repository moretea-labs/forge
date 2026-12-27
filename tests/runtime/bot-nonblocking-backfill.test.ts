import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  deleteBotProfile,
  ensureReadonlyBackfillForBlockedRuns,
  listBlockedRunsNeedingReadonlyBackfill,
  openBotSession,
  READONLY_BACKFILL_PHASE_ID,
  upsertBotProfile,
  writeBotSessionRun,
} from '../../src/runtime/bots';

const tempDirs: string[] = [];

function makeControllerHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-bot-backfill-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('bot non-blocking readonly backfill', () => {
  it('spawns one readonly discovery backfill for a blocked scoped writer run without conflict and stays idempotent', () => {
    const home = makeControllerHome();
    const repoId = 'repo_backfill_1';
    const now = new Date('2026-12-21T09:00:00Z');

    upsertBotProfile(
      home,
      {
        botId: 'assistant-main',
        name: 'Main Assistant',
        tier: 'assistant',
        defaultRepoId: repoId,
        cadencePolicy: {
          schemaVersion: 2,
          phases: [
            {
              id: 'implement',
              title: 'Implement',
              objective: 'Ship scoped slice',
              writePolicy: 'scoped',
              exitGate: { requiredArtifactKeys: ['verification'] },
              maxTurns: 2,
            },
          ],
        },
      },
      now,
    );

    const opened = openBotSession(home, {
      botId: 'assistant-main',
      repoId,
      requirementId: 'req_100',
      allowedPaths: ['src/feature.ts'],
      now,
    });
    opened.run.blockedReason = 'turn_budget_exhausted';
    writeBotSessionRun(home, opened.run);

    const plan = listBlockedRunsNeedingReadonlyBackfill(home, repoId, now);
    expect(plan.activeReadonlyBackfillCount).toBe(0);
    expect(plan.candidates).toHaveLength(1);
    expect(plan.candidates[0]?.runId).toBe(opened.run.runId);
    expect(plan.candidates[0]?.blockedReason).toBe('turn_budget_exhausted');

    const first = ensureReadonlyBackfillForBlockedRuns(home, { repoId, now });
    expect(first.parentBotId).toBe('assistant-main');
    expect(first.spawned).toHaveLength(1);
    expect(first.spawned[0]?.directive?.writePolicy).toBe('readonly');
    expect(first.spawned[0]?.directive?.phaseId).toBe(READONLY_BACKFILL_PHASE_ID);
    expect(first.activeReadonlyBackfillCount).toBe(1);

    // Second call must be idempotent and not spawn a duplicate backfill run.
    const second = ensureReadonlyBackfillForBlockedRuns(home, { repoId, now });
    expect(second.spawned).toHaveLength(0);
    expect(second.skippedReason).toBe('no_candidates');
  });

  it('respects maxParallelBackfills cap when multiple writer runs are blocked', () => {
    const home = makeControllerHome();
    const repoId = 'repo_backfill_2';
    const now = new Date('2026-12-21T09:05:00Z');

    upsertBotProfile(
      home,
      {
        botId: 'assistant-cap',
        name: 'Cap Assistant',
        tier: 'assistant',
        defaultRepoId: repoId,
        cadencePolicy: {
          schemaVersion: 2,
          phases: [
            {
              id: 'implement',
              title: 'Implement',
              objective: 'Ship slice',
              writePolicy: 'scoped',
              maxTurns: 2,
            },
          ],
        },
      },
      now,
    );

    const runA = openBotSession(home, {
      botId: 'assistant-cap',
      repoId,
      requirementId: 'req_a',
      newRun: true,
      now,
    }).run;
    runA.blockedReason = 'time_budget_exhausted';
    writeBotSessionRun(home, runA);

    const runB = openBotSession(home, {
      botId: 'assistant-cap',
      repoId,
      requirementId: 'req_b',
      newRun: true,
      now,
    }).run;
    runB.blockedReason = 'anti_spin_triggered';
    writeBotSessionRun(home, runB);

    const first = ensureReadonlyBackfillForBlockedRuns(home, {
      repoId,
      maxParallelBackfills: 1,
      now,
    });
    expect(first.spawned).toHaveLength(1);
    expect(first.activeReadonlyBackfillCount).toBe(1);

    const capped = ensureReadonlyBackfillForBlockedRuns(home, {
      repoId,
      maxParallelBackfills: 1,
      now,
    });
    expect(capped.spawned).toHaveLength(0);
    expect(capped.skippedReason).toBe('at_backfill_capacity');
  });

  it('skips cleanly when no assistant parent bot exists', () => {
    const home = makeControllerHome();
    const repoId = 'repo_backfill_3';
    const now = new Date('2026-12-21T09:10:00Z');

    upsertBotProfile(
      home,
      {
        botId: 'assistant-temp',
        name: 'Temp Assistant',
        tier: 'assistant',
        defaultRepoId: repoId,
      },
      now,
    );

    upsertBotProfile(
      home,
      {
        botId: 'specialist-only',
        name: 'Specialist Only',
        tier: 'specialist',
        parentBotId: 'assistant-temp',
        defaultRepoId: repoId,
        cadencePolicy: {
          schemaVersion: 2,
          phases: [
            {
              id: 'implement',
              title: 'Implement',
              objective: 'Ship slice',
              writePolicy: 'scoped',
              maxTurns: 2,
            },
          ],
        },
      },
      now,
    );

    const run = openBotSession(home, {
      botId: 'specialist-only',
      repoId,
      requirementId: 'req_c',
      now,
    }).run;
    run.blockedReason = 'turn_budget_exhausted';
    writeBotSessionRun(home, run);
    deleteBotProfile(home, 'assistant-temp', now);

    const res = ensureReadonlyBackfillForBlockedRuns(home, { repoId, now });
    expect(res.spawned).toHaveLength(0);
    expect(res.skippedReason).toBe('no_assistant_parent');
  });

  it('sanitizes non-finite and out-of-range maxParallelBackfills instead of silently returning empty spawned', () => {
    const home = makeControllerHome();
    const repoId = 'repo_backfill_4';
    const now = new Date('2026-12-21T09:15:00Z');

    upsertBotProfile(
      home,
      {
        botId: 'assistant-sanitize',
        name: 'Sanitize Assistant',
        tier: 'assistant',
        defaultRepoId: repoId,
        cadencePolicy: {
          schemaVersion: 2,
          phases: [
            {
              id: 'implement',
              title: 'Implement',
              objective: 'Ship slice',
              writePolicy: 'scoped',
              maxTurns: 2,
            },
          ],
        },
      },
      now,
    );

    const run = openBotSession(home, {
      botId: 'assistant-sanitize',
      repoId,
      requirementId: 'req_nan',
      newRun: true,
      now,
    }).run;
    run.blockedReason = 'turn_budget_exhausted';
    writeBotSessionRun(home, run);

    const nanRes = ensureReadonlyBackfillForBlockedRuns(home, {
      repoId,
      maxParallelBackfills: Number.NaN,
      now,
    });
    expect(nanRes.spawned).toHaveLength(1);
    expect(nanRes.activeReadonlyBackfillCount).toBe(1);
    expect(nanRes.skippedReason).toBeUndefined();

    // Subsequent call with Infinity falls back to 1 and reports at_backfill_capacity
    // once a second blocked run is present.
    const run2 = openBotSession(home, {
      botId: 'assistant-sanitize',
      repoId,
      requirementId: 'req_inf',
      newRun: true,
      now,
    }).run;
    run2.blockedReason = 'time_budget_exhausted';
    writeBotSessionRun(home, run2);

    const infRes = ensureReadonlyBackfillForBlockedRuns(home, {
      repoId,
      maxParallelBackfills: Number.POSITIVE_INFINITY,
      now,
    });
    expect(infRes.spawned).toHaveLength(0);
    expect(infRes.skippedReason).toBe('at_backfill_capacity');

    // Out-of-range high value clamps to 4 and spawns the remaining candidate.
    const clampedHigh = ensureReadonlyBackfillForBlockedRuns(home, {
      repoId,
      maxParallelBackfills: 99,
      now,
    });
    expect(clampedHigh.spawned).toHaveLength(1);
    expect(clampedHigh.activeReadonlyBackfillCount).toBe(2);
  });

  it('assigns distinct deterministic specialistIds when blocked runIds share the same 12-char suffix', () => {
    const home = makeControllerHome();
    const repoId = 'repo_backfill_collision';
    const now = new Date('2026-12-21T09:20:00Z');

    upsertBotProfile(
      home,
      {
        botId: 'assistant-collision',
        name: 'Collision Assistant',
        tier: 'assistant',
        defaultRepoId: repoId,
        cadencePolicy: {
          schemaVersion: 2,
          phases: [
            {
              id: 'implement',
              title: 'Implement',
              objective: 'Ship slice',
              writePolicy: 'scoped',
              maxTurns: 2,
            },
          ],
        },
      },
      now,
    );

    const runA = openBotSession(home, {
      botId: 'assistant-collision',
      runId: 'alpha-writer-shared-suffix',
      repoId,
      requirementId: 'req_col_a',
      newRun: true,
      now,
    }).run;
    runA.blockedReason = 'turn_budget_exhausted';
    writeBotSessionRun(home, runA);

    const runB = openBotSession(home, {
      botId: 'assistant-collision',
      runId: 'beta-writer-shared-suffix',
      repoId,
      requirementId: 'req_col_b',
      newRun: true,
      now,
    }).run;
    runB.blockedReason = 'time_budget_exhausted';
    writeBotSessionRun(home, runB);

    const res = ensureReadonlyBackfillForBlockedRuns(home, {
      repoId,
      maxParallelBackfills: 2,
      now,
    });
    expect(res.spawned).toHaveLength(2);
    const ids = new Set(res.spawned.map((entry) => entry.specialistId));
    expect(ids.size).toBe(2);
    for (const id of ids) {
      expect(id).toMatch(/^backfill-ro-hared-suffix-[0-9a-f]{8}$/);
    }
  });

  it('validates explicit parentBotId on no_candidates and at_backfill_capacity skipped branches', () => {
    const home = makeControllerHome();
    const repoId = 'repo_backfill_skip_parent';
    const now = new Date('2026-12-21T09:30:00Z');

    upsertBotProfile(
      home,
      {
        botId: 'assistant-live',
        name: 'Live Assistant',
        tier: 'assistant',
        defaultRepoId: repoId,
        cadencePolicy: {
          schemaVersion: 2,
          phases: [
            {
              id: 'implement',
              title: 'Implement',
              objective: 'Ship slice',
              writePolicy: 'scoped',
              maxTurns: 2,
            },
          ],
        },
      },
      now,
    );
    upsertBotProfile(
      home,
      {
        botId: 'assistant-archived',
        name: 'Archived Assistant',
        tier: 'assistant',
        defaultRepoId: repoId,
      },
      now,
    );
    deleteBotProfile(home, 'assistant-archived', now);

    // No candidates with archived/non-existent parentBotId must return null parentBotId.
    const noCandInvalid = ensureReadonlyBackfillForBlockedRuns(home, {
      repoId,
      parentBotId: 'assistant-archived',
      now,
    });
    expect(noCandInvalid.skippedReason).toBe('no_candidates');
    expect(noCandInvalid.parentBotId).toBeNull();

    // Valid assistant parentBotId is preserved on no_candidates.
    const noCandValid = ensureReadonlyBackfillForBlockedRuns(home, {
      repoId,
      parentBotId: 'assistant-live',
      now,
    });
    expect(noCandValid.skippedReason).toBe('no_candidates');
    expect(noCandValid.parentBotId).toBe('assistant-live');

    // Fill capacity with 1 active backfill and 1 additional blocked run.
    const run1 = openBotSession(home, {
      botId: 'assistant-live',
      repoId,
      requirementId: 'req_cap_1',
      newRun: true,
      now,
    }).run;
    run1.blockedReason = 'turn_budget_exhausted';
    writeBotSessionRun(home, run1);
    ensureReadonlyBackfillForBlockedRuns(home, { repoId, maxParallelBackfills: 1, now });

    const run2 = openBotSession(home, {
      botId: 'assistant-live',
      repoId,
      requirementId: 'req_cap_2',
      newRun: true,
      now,
    }).run;
    run2.blockedReason = 'time_budget_exhausted';
    writeBotSessionRun(home, run2);

    const cappedInvalid = ensureReadonlyBackfillForBlockedRuns(home, {
      repoId,
      parentBotId: 'assistant-archived',
      maxParallelBackfills: 1,
      now,
    });
    expect(cappedInvalid.skippedReason).toBe('at_backfill_capacity');
    expect(cappedInvalid.parentBotId).toBeNull();
  });

  it('throws BOT_BACKFILL_REPO_ID_REQUIRED when repoId is blank', () => {
    const home = makeControllerHome();
    expect(() => listBlockedRunsNeedingReadonlyBackfill(home, '   ')).toThrow('BOT_BACKFILL_REPO_ID_REQUIRED');
  });
});
