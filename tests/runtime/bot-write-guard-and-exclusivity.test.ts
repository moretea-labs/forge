import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  readBotSessionRun,
  setBotRepoPolicy,
  upsertBotProfile,
  writeBotSessionRun,
} from '../../src/runtime/bots/store';
import {
  assertRequirementExclusive,
  enforceBotWriteGuard,
  evaluateBotWriteGuard,
  recordBotMutationReceipt,
} from '../../src/runtime/bots/write-guard';
import type { BotCadencePhase, BotSessionRun } from '../../src/runtime/bots/types';

let home: string;
const repoA = 'repo_guard_iso_a';
const repoB = 'repo_guard_iso_b';
const baseTime = '2026-12-24T10:00:00.000Z';

function registerBot(
  botId: string,
  phases: BotCadencePhase[],
  extra?: { defaultRepoId?: string; boundWorkspaceIds?: string[] },
): void {
  upsertBotProfile(home, {
    botId,
    name: `Bot ${botId}`,
    tier: 'assistant',
    lifecycle: 'reusable',
    defaultRepoId: extra?.defaultRepoId,
    boundWorkspaceIds: extra?.boundWorkspaceIds,
    ...(phases.length > 0
      ? {
          cadencePolicy: {
            schemaVersion: 2 as const,
            phases,
          },
        }
      : {}),
  });
}

function makeRun(overrides: Partial<BotSessionRun> & { runId: string; botId: string }): BotSessionRun {
  return {
    schemaVersion: 2,
    repoId: repoA,
    status: 'active',
    activePhaseIndex: 0,
    activePhaseId: 'implement',
    activeRequirementId: null,
    phaseStartedAt: baseTime,
    lastShiftAt: baseTime,
    phaseTurns: 0,
    totalTurns: 0,
    consecutiveSameTargetTurns: 0,
    consecutiveSameFocusTurns: 0,
    consecutiveNoProgressTurns: 0,
    lastTargets: [],
    turns: [],
    shifts: [],
    createdAt: baseTime,
    updatedAt: baseTime,
    ...overrides,
  };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'forge-write-guard-iso-'));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

test('assertRequirementExclusive ignores empty scope or readonly incoming runs', () => {
  registerBot('writer', [{ id: 'implement', title: 'Impl', objective: 'Write', writePolicy: 'open' }]);
  writeBotSessionRun(
    home,
    makeRun({ runId: 'run-holder', botId: 'writer', activeRequirementId: 'REQ-1' }),
  );

  expect(assertRequirementExclusive(home, { repoId: '', requirementId: 'REQ-1' })).toEqual({
    releasedRunIds: [],
  });
  expect(assertRequirementExclusive(home, { repoId: repoA, requirementId: '   ' })).toEqual({
    releasedRunIds: [],
  });
  expect(
    assertRequirementExclusive(home, {
      repoId: repoA,
      requirementId: 'REQ-1',
      incomingWritePolicy: 'readonly',
    }),
  ).toEqual({ releasedRunIds: [] });
});

test('assertRequirementExclusive blocks active writable conflicts and respects exclusions, readonly holders, and repo isolation', () => {
  registerBot('writer', [{ id: 'implement', title: 'Impl', objective: 'Write', writePolicy: 'open' }]);
  registerBot('auditor', [{ id: 'audit', title: 'Audit', objective: 'Read', writePolicy: 'readonly' }]);

  writeBotSessionRun(
    home,
    makeRun({ runId: 'run-writer-a', botId: 'writer', repoId: repoA, activeRequirementId: 'REQ-LOCK' }),
  );
  writeBotSessionRun(
    home,
    makeRun({ runId: 'run-audit-a', botId: 'auditor', repoId: repoA, activePhaseId: 'audit', activeRequirementId: 'REQ-RO' }),
  );
  writeBotSessionRun(
    home,
    makeRun({ runId: 'run-writer-b', botId: 'writer', repoId: repoB, activeRequirementId: 'REQ-B' }),
  );

  expect(() =>
    assertRequirementExclusive(home, { repoId: repoA, requirementId: 'REQ-LOCK' }),
  ).toThrow('BOT_REQUIREMENT_ALREADY_ACTIVE: REQ-LOCK is already owned by run-writer-a (bot=writer)');

  expect(
    assertRequirementExclusive(home, {
      repoId: repoA,
      requirementId: 'REQ-LOCK',
      excludeRunIds: ['run-writer-a'],
    }),
  ).toEqual({ releasedRunIds: [] });

  expect(
    assertRequirementExclusive(home, {
      repoId: repoA,
      requirementId: 'REQ-LOCK',
      excludeRunId: 'run-writer-a',
    }),
  ).toEqual({ releasedRunIds: [] });

  // Readonly holder does not block incoming writer.
  expect(
    assertRequirementExclusive(home, {
      repoId: repoA,
      requirementId: 'REQ-RO',
      incomingWritePolicy: 'open',
    }),
  ).toEqual({ releasedRunIds: [] });

  // Foreign repo lock does not block repoA.
  expect(
    assertRequirementExclusive(home, {
      repoId: repoA,
      requirementId: 'REQ-B',
      incomingWritePolicy: 'open',
    }),
  ).toEqual({ releasedRunIds: [] });
});

test('assertRequirementExclusive skips stale runs and releases conflicts on forceTakeover', () => {
  registerBot('writer', [{ id: 'implement', title: 'Impl', objective: 'Write', writePolicy: 'open' }]);
  writeBotSessionRun(
    home,
    makeRun({
      runId: 'run-stale',
      botId: 'writer',
      activeRequirementId: 'REQ-STALE',
      updatedAt: '2026-12-24T08:00:00.000Z',
    }),
  );

  const now = new Date('2026-12-24T10:00:00.000Z');
  expect(
    assertRequirementExclusive(home, {
      repoId: repoA,
      requirementId: 'REQ-STALE',
      staleAfterMinutes: 60,
      now,
    }),
  ).toEqual({ releasedRunIds: [] });

  // Not yet stale with a longer threshold -> forceTakeover releases lock.
  const result = assertRequirementExclusive(home, {
    repoId: repoA,
    requirementId: 'REQ-STALE',
    staleAfterMinutes: 180,
    forceTakeover: true,
    now,
  });
  expect(result).toEqual({ releasedRunIds: ['run-stale'] });

  const updated = readBotSessionRun(home, 'run-stale')!;
  expect(updated.activeRequirementId).toBeNull();
  expect(updated.blockedReason).toBe('manual');
  expect(updated.updatedAt).toBe(now.toISOString());
});

test('evaluateBotWriteGuard without botRunId applies off, advisory, and strict repo policies with deduped suggestedBotIds', () => {
  registerBot('bot-default', [{ id: 'impl', title: 'Impl', objective: 'Write', writePolicy: 'open' }], {
    defaultRepoId: repoA,
  });
  registerBot('bot-bound', [{ id: 'impl', title: 'Impl', objective: 'Write', writePolicy: 'open' }], {
    boundWorkspaceIds: [repoA],
  });
  registerBot('bot-other', [{ id: 'impl', title: 'Impl', objective: 'Write', writePolicy: 'open' }], {
    defaultRepoId: repoB,
  });

  // Non-mutating or empty repoId always allowed.
  expect(
    evaluateBotWriteGuard({ controllerHome: home, repoId: repoA, isMutating: false, operation: 'execute_command' })
      .allowed,
  ).toBe(true);
  expect(
    evaluateBotWriteGuard({ controllerHome: home, isMutating: true, operation: 'direct_edit' }).allowed,
  ).toBe(true);

  // Missing policy defaults to off.
  expect(
    evaluateBotWriteGuard({ controllerHome: home, repoId: repoA, isMutating: true, operation: 'direct_edit' }),
  ).toMatchObject({ allowed: true, enforcementMode: 'off', reasons: [], warnings: [] });

  // Advisory warns and suggests deduped bots scoped to repoA.
  setBotRepoPolicy(home, { repoId: repoA, enforcementMode: 'advisory', defaultBotId: 'bot-default' });
  const advisory = evaluateBotWriteGuard({
    controllerHome: home,
    repoId: repoA,
    isMutating: true,
    operation: 'direct_edit',
    targetPaths: ['src/index.ts'],
  });
  expect(advisory.allowed).toBe(true);
  expect(advisory.enforcementMode).toBe('advisory');
  expect(advisory.suggestedBotIds).toEqual(['bot-default', 'bot-bound']);
  expect(advisory.warnings[0]).toContain('BOT_SESSION_ADVISORY');

  // Strict blocks and reports targetPaths as violatedPaths.
  setBotRepoPolicy(home, { repoId: repoA, enforcementMode: 'strict', defaultBotId: 'bot-default' });
  const strict = evaluateBotWriteGuard({
    controllerHome: home,
    repoId: repoA,
    isMutating: true,
    operation: 'direct_edit',
    targetPaths: ['src/a.ts', 'src/a.ts', ' src/b.ts '],
  });
  expect(strict.allowed).toBe(false);
  expect(strict.enforcementMode).toBe('strict');
  expect(strict.suggestedBotIds).toEqual(['bot-default', 'bot-bound']);
  expect(strict.violatedPaths).toEqual(['src/a.ts', 'src/b.ts']);
  expect(strict.reasons[0]).toContain('BOT_SESSION_REQUIRED');
});

test('evaluateBotWriteGuard rejects missing run, inactive run, repo mismatch, release out of scope, and missing bot profile', () => {
  expect(
    evaluateBotWriteGuard({ controllerHome: home, botRunId: 'missing-run', operation: 'direct_edit' }).reasons[0],
  ).toContain('BOT_WRITE_GUARD_RUN_NOT_FOUND');

  registerBot('writer', [{ id: 'impl', title: 'Impl', objective: 'Write', writePolicy: 'open' }]);
  writeBotSessionRun(
    home,
    makeRun({ runId: 'run-done', botId: 'writer', status: 'completed', activeRequirementId: 'REQ-1' }),
  );
  expect(
    evaluateBotWriteGuard({ controllerHome: home, botRunId: 'run-done', operation: 'direct_edit' }).reasons[0],
  ).toContain('BOT_WRITE_GUARD_RUN_INACTIVE');

  writeBotSessionRun(
    home,
    makeRun({ runId: 'run-active', botId: 'writer', repoId: repoA, activeRequirementId: 'REQ-OTHER' }),
  );
  expect(
    evaluateBotWriteGuard({
      controllerHome: home,
      botRunId: 'run-active',
      repoId: repoB,
      operation: 'direct_edit',
    }).reasons[0],
  ).toContain('BOT_WRITE_GUARD_REPO_MISMATCH');

  // Release lock blocks mutations outside release scope.
  setBotRepoPolicy(home, {
    repoId: repoA,
    enforcementMode: 'advisory',
    releaseRequirementId: 'REQ-RELEASE',
  });
  const outOfScope = evaluateBotWriteGuard({
    controllerHome: home,
    botRunId: 'run-active',
    repoId: repoA,
    isMutating: true,
    targetPaths: ['src/foo.ts'],
    operation: 'direct_edit',
  });
  expect(outOfScope.allowed).toBe(false);
  expect(outOfScope.reasons).toEqual(['BOT_RELEASE_OUT_OF_SCOPE']);
  expect(outOfScope.violatedPaths).toEqual(['src/foo.ts']);

  // Missing bot profile after run creation.
  writeBotSessionRun(
    home,
    makeRun({ runId: 'run-ghost', botId: 'ghost-bot', repoId: repoB }),
  );
  expect(
    evaluateBotWriteGuard({
      controllerHome: home,
      botRunId: 'run-ghost',
      repoId: repoB,
      operation: 'direct_edit',
    }).reasons[0],
  ).toContain('BOT_WRITE_GUARD_BOT_NOT_FOUND');
});

test('evaluateBotWriteGuard enforces readonly phases, denyPathPatterns, and soft scoped advisories', () => {
  registerBot('readonly-only', [
    { id: 'audit', title: 'Audit', objective: 'Read only', writePolicy: 'readonly' },
  ]);
  registerBot('mixed', [
    { id: 'review', title: 'Review', objective: 'Read first', writePolicy: 'readonly' },
    {
      id: 'implement',
      title: 'Implement',
      objective: 'Scoped edits',
      writePolicy: 'scoped',
      exitGate: { denyPathPatterns: ['secrets/**', '*.env'] },
    },
  ]);

  writeBotSessionRun(home, makeRun({ runId: 'run-ro', botId: 'readonly-only', activePhaseIndex: 0 }));
  const roBlock = evaluateBotWriteGuard({
    controllerHome: home,
    botRunId: 'run-ro',
    isMutating: true,
    targetPaths: ['src/a.ts'],
    operation: 'direct_edit',
  });
  expect(roBlock.allowed).toBe(false);
  expect(roBlock.hasWritePhase).toBe(false);
  expect(roBlock.reasons[0]).toContain('workflow has NO write phase');
  expect(roBlock.violatedPaths).toEqual(['src/a.ts']);

  // Non-mutating call in readonly phase is allowed.
  expect(
    evaluateBotWriteGuard({
      controllerHome: home,
      botRunId: 'run-ro',
      isMutating: false,
      operation: 'execute_command',
    }),
  ).toMatchObject({ allowed: true, phaseId: 'audit', writePolicy: 'readonly' });

  // Mixed bot in readonly phase hints workflow phases.
  writeBotSessionRun(
    home,
    makeRun({
      runId: 'run-mixed',
      botId: 'mixed',
      activePhaseIndex: 0,
      allowedPaths: ['src/runtime/bots/**'],
    }),
  );
  const mixedRo = evaluateBotWriteGuard({
    controllerHome: home,
    botRunId: 'run-mixed',
    isMutating: true,
    targetPaths: ['src/runtime/bots/a.ts'],
    operation: 'execute_command',
  });
  expect(mixedRo.allowed).toBe(false);
  expect(mixedRo.hasWritePhase).toBe(true);
  expect(mixedRo.reasons[0]).toContain('workflow phases: review(readonly) -> implement(scoped)');

  // Shift to scoped phase: denyPathPatterns hard-blocks, out-of-bounds allowedPaths only warns.
  const runMixed = readBotSessionRun(home, 'run-mixed')!;
  runMixed.activePhaseIndex = 1;
  runMixed.activePhaseId = 'implement';
  writeBotSessionRun(home, runMixed);

  const denied = evaluateBotWriteGuard({
    controllerHome: home,
    botRunId: 'run-mixed',
    isMutating: true,
    targetPaths: ['secrets/token.txt', 'src/runtime/bots/ok.ts'],
    operation: 'direct_edit',
  });
  expect(denied.allowed).toBe(false);
  expect(denied.reasons[0]).toContain('DENIED_PATH_MUTATION (implement): secrets/token.txt');
  expect(denied.violatedPaths).toEqual(['secrets/token.txt']);

  const advisory = evaluateBotWriteGuard({
    controllerHome: home,
    botRunId: 'run-mixed',
    isMutating: true,
    targetPaths: ['docs/note.md'],
    operation: 'direct_edit',
  });
  expect(advisory.allowed).toBe(true);
  expect(advisory.reasons).toEqual([]);
  expect(advisory.warnings[0]).toContain('SCOPED_SCOPE_ADVISORY (implement): docs/note.md');

  // enforceBotWriteGuard throws on denied and passes on allowed.
  expect(() =>
    enforceBotWriteGuard({
      controllerHome: home,
      botRunId: 'run-mixed',
      isMutating: true,
      targetPaths: ['app.env'],
      operation: 'direct_edit',
    }),
  ).toThrow('BOT_WRITE_GUARD_BLOCKED: DENIED_PATH_MUTATION');
  expect(() =>
    enforceBotWriteGuard({
      controllerHome: home,
      botRunId: 'run-mixed',
      isMutating: true,
      targetPaths: ['src/runtime/bots/ok.ts'],
      operation: 'direct_edit',
    }),
  ).not.toThrow();
});

test('recordBotMutationReceipt filters blank paths, skips inactive runs, and caps history at 200 entries', () => {
  registerBot('writer', [{ id: 'impl', title: 'Impl', objective: 'Write', writePolicy: 'open' }]);
  writeBotSessionRun(home, makeRun({ runId: 'run-active', botId: 'writer' }));
  writeBotSessionRun(home, makeRun({ runId: 'run-inactive', botId: 'writer', status: 'completed' }));

  const now = new Date('2026-12-24T12:00:00.000Z');
  recordBotMutationReceipt(home, {
    botRunId: 'run-inactive',
    targetPaths: ['ignored.ts'],
    operation: 'direct_edit',
    now,
  });
  expect(readBotSessionRun(home, 'run-inactive')?.recordedMutations).toBeUndefined();

  recordBotMutationReceipt(home, {
    botRunId: '   ',
    targetPaths: ['ignored.ts'],
    operation: 'direct_edit',
    now,
  });

  const paths = ['  ', '', ...Array.from({ length: 210 }, (_, i) => ` src/file-${i}.ts `)];
  recordBotMutationReceipt(home, {
    botRunId: 'run-active',
    targetPaths: paths,
    operation: 'execute_command',
    now,
  });

  const updated = readBotSessionRun(home, 'run-active')!;
  expect(updated.updatedAt).toBe(now.toISOString());
  expect(updated.recordedMutations?.length).toBe(200);
  expect(updated.recordedMutations?.[0]).toEqual({
    path: 'src/file-10.ts',
    operation: 'execute_command',
    recordedAt: now.toISOString(),
  });
  expect(updated.recordedMutations?.[199]).toEqual({
    path: 'src/file-209.ts',
    operation: 'execute_command',
    recordedAt: now.toISOString(),
  });
});

test('assertRequirementExclusive handles exact staleness boundary, invalid timestamps, non-positive thresholds, and missing bot profile', () => {
  registerBot('writer', [{ id: 'implement', title: 'Impl', objective: 'Write', writePolicy: 'open' }]);
  const now = new Date('2026-12-24T10:00:00.000Z');

  // Exact staleness boundary (60m elapsed >= 60m threshold) skips conflict.
  writeBotSessionRun(
    home,
    makeRun({
      runId: 'run-boundary',
      botId: 'writer',
      activeRequirementId: 'REQ-BOUNDARY',
      updatedAt: '2026-12-24T09:00:00.000Z',
    }),
  );
  expect(
    assertRequirementExclusive(home, {
      repoId: repoA,
      requirementId: 'REQ-BOUNDARY',
      staleAfterMinutes: 60,
      now,
    }),
  ).toEqual({ releasedRunIds: [] });

  // Non-positive or NaN threshold is ignored so the run still blocks.
  for (const staleAfterMinutes of [0, -10, Number.NaN]) {
    expect(() =>
      assertRequirementExclusive(home, {
        repoId: repoA,
        requirementId: 'REQ-BOUNDARY',
        staleAfterMinutes,
        now,
      }),
    ).toThrow('BOT_REQUIREMENT_ALREADY_ACTIVE: REQ-BOUNDARY is already owned by run-boundary');
  }

  // Invalid updatedAt cannot prove staleness and still blocks.
  writeBotSessionRun(
    home,
    makeRun({
      runId: 'run-bad-date',
      botId: 'writer',
      activeRequirementId: 'REQ-BAD-DATE',
      updatedAt: 'not-a-timestamp',
    }),
  );
  expect(() =>
    assertRequirementExclusive(home, {
      repoId: repoA,
      requirementId: 'REQ-BAD-DATE',
      staleAfterMinutes: 1,
      now,
    }),
  ).toThrow('BOT_REQUIREMENT_ALREADY_ACTIVE: REQ-BAD-DATE is already owned by run-bad-date');

  // Missing bot profile falls back to writable and blocks.
  writeBotSessionRun(
    home,
    makeRun({
      runId: 'run-orphan',
      botId: 'deleted-bot',
      activeRequirementId: 'REQ-ORPHAN',
      updatedAt: now.toISOString(),
    }),
  );
  expect(() =>
    assertRequirementExclusive(home, {
      repoId: repoA,
      requirementId: 'REQ-ORPHAN',
      now,
    }),
  ).toThrow('BOT_REQUIREMENT_ALREADY_ACTIVE: REQ-ORPHAN is already owned by run-orphan (bot=deleted-bot)');
});

test('evaluateBotWriteGuard covers non-mutating release bypass, empty phases, combined readonly+deny dedup, and open/scoped quiet paths', () => {
  upsertBotProfile(home, {
    botId: 'no-phases',
    name: 'Bot no-phases',
    tier: 'assistant',
    lifecycle: 'reusable',
  });
  registerBot('ro-deny', [
    {
      id: 'audit',
      title: 'Audit',
      objective: 'Read only',
      writePolicy: 'readonly',
      exitGate: { denyPathPatterns: ['secrets/**'] },
    },
  ]);
  registerBot('open-bot', [{ id: 'impl', title: 'Impl', objective: 'Write', writePolicy: 'open' }]);
  registerBot('scoped-bot', [{ id: 'impl', title: 'Impl', objective: 'Scoped', writePolicy: 'scoped' }]);

  setBotRepoPolicy(home, {
    repoId: repoA,
    enforcementMode: 'advisory',
    releaseRequirementId: 'REQ-REL',
  });

  // Non-mutating call is allowed even when activeRequirementId is outside release scope.
  writeBotSessionRun(
    home,
    makeRun({ runId: 'run-ro-bypass', botId: 'ro-deny', activeRequirementId: 'REQ-OTHER' }),
  );
  expect(
    evaluateBotWriteGuard({
      controllerHome: home,
      botRunId: 'run-ro-bypass',
      repoId: repoA,
      isMutating: false,
      operation: 'execute_command',
    }),
  ).toMatchObject({ allowed: true, phaseId: 'audit', writePolicy: 'readonly' });

  // Clear release lock to inspect phase-level guards.
  setBotRepoPolicy(home, {
    repoId: repoA,
    enforcementMode: 'advisory',
    releaseRequirementId: null,
  });

  // Bot with empty phases is allowed with empty diagnostics.
  writeBotSessionRun(home, makeRun({ runId: 'run-empty', botId: 'no-phases' }));
  expect(
    evaluateBotWriteGuard({
      controllerHome: home,
      botRunId: 'run-empty',
      isMutating: true,
      targetPaths: ['src/any.ts'],
      operation: 'direct_edit',
    }),
  ).toEqual({ allowed: true, reasons: [], warnings: [], violatedPaths: [] });

  // Readonly + denyPathPatterns emits both reasons and deduplicates violatedPaths.
  const both = evaluateBotWriteGuard({
    controllerHome: home,
    botRunId: 'run-ro-bypass',
    isMutating: true,
    targetPaths: ['secrets/key.pem', 'src/a.ts'],
    operation: 'direct_edit',
  });
  expect(both.allowed).toBe(false);
  expect(both.reasons.length).toBe(2);
  expect(both.reasons[0]).toContain('READONLY_PHASE (audit)');
  expect(both.reasons[1]).toContain('DENIED_PATH_MUTATION (audit): secrets/key.pem');
  expect(both.violatedPaths).toEqual(['secrets/key.pem', 'src/a.ts']);

  // Scoped path inside allowedPaths and open path outside allowedPaths both emit no warnings.
  writeBotSessionRun(
    home,
    makeRun({ runId: 'run-scoped-ok', botId: 'scoped-bot', allowedPaths: ['src/runtime/**'] }),
  );
  expect(
    evaluateBotWriteGuard({
      controllerHome: home,
      botRunId: 'run-scoped-ok',
      isMutating: true,
      targetPaths: ['src/runtime/bots/write-guard.ts'],
      operation: 'direct_edit',
    }),
  ).toMatchObject({ allowed: true, reasons: [], warnings: [], violatedPaths: [] });

  writeBotSessionRun(
    home,
    makeRun({ runId: 'run-open-any', botId: 'open-bot', allowedPaths: ['src/runtime/**'] }),
  );
  expect(
    evaluateBotWriteGuard({
      controllerHome: home,
      botRunId: 'run-open-any',
      isMutating: true,
      targetPaths: ['docs/readme.md'],
      operation: 'direct_edit',
    }),
  ).toMatchObject({ allowed: true, reasons: [], warnings: [], violatedPaths: [] });
});

test('evaluateBotWriteGuard omits archived defaultBotId from suggestedBotIds', () => {
  const repoArchived = 'repo_archived_default';
  upsertBotProfile(home, {
    botId: 'bot-archived-default',
    name: 'Archived Default',
    tier: 'assistant',
    lifecycle: 'archived',
    cadencePolicy: {
      schemaVersion: 2,
      phases: [{ id: 'impl', title: 'Impl', objective: 'Write', writePolicy: 'open' }],
    },
  });
  upsertBotProfile(home, {
    botId: 'bot-active-bound',
    name: 'Active Bound',
    tier: 'assistant',
    defaultRepoId: repoArchived,
    cadencePolicy: {
      schemaVersion: 2,
      phases: [{ id: 'impl', title: 'Impl', objective: 'Write', writePolicy: 'open' }],
    },
  });
  setBotRepoPolicy(home, {
    repoId: repoArchived,
    enforcementMode: 'strict',
    defaultBotId: 'bot-archived-default',
  });
  const res = evaluateBotWriteGuard({
    controllerHome: home,
    repoId: repoArchived,
    isMutating: true,
    operation: 'direct_edit',
    targetPaths: ['src/index.ts'],
  });
  expect(res.allowed).toBe(false);
  expect(res.suggestedBotIds).toEqual(['bot-active-bound']);
});
