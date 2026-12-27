import { afterEach, beforeEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  checkpointBotSessionTurn,
  completeBotSessionRun,
  openBotSession,
  shiftBotSessionPhase,
} from '../../src/runtime/bots/cadence-engine';
import {
  getBotProfile,
  getBotRepoPolicy,
  readBotSessionRun,
  upsertBotProfile,
  writeBotSessionRun,
} from '../../src/runtime/bots/store';
import { sampleGitDirtyMtimes } from '../../src/runtime/bots/gate-telemetry';
import { configureRelease, observed, releaseAllows, releaseScope } from '../../src/runtime/bots/release';
import {
  createRequirement,
  readRequirement,
  reviseRequirementSemantic,
} from '../../src/runtime/control-plane/persistence/requirement-store';
import { ForgeExecutorDispatcher } from '../../src/runtime/autopilot/executor-dispatch';
import { syncBotClosedRequirementsToAuthority } from '../../adapters/mcp/runtime-gateway/bot-requirement-closure';
import { executeBotControlAction } from '../../adapters/mcp/runtime-gateway/bot-control';

let home: string;
const repoId = 'repo_release';
const rc = 'REQ-RC';
const policy = { repoId, enforcementMode: 'advisory' as const, releaseRequirementId: rc };
function dispatch() {
  return new ForgeExecutorDispatcher({
    controllerHome: home,
    loadProjects: () => [{ id: 'sample', repositoryId: repoId, name: 'Sample', status: 'ready', priority: 1 }],
  }).sync({
    enabledProjects: ['Sample'],
    workers: [{ workerId: 'A', accountId: 'a', email: 'a', authUserIndex: 0, status: 'idle' }],
    now: 1000,
  }).assignments;
}
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'forge-release-'));
  upsertBotProfile(home, {
    botId: 'main',
    name: 'main',
    tier: 'assistant',
    cadencePolicy: {
      schemaVersion: 2,
      phases: [{ id: 'audit', title: 'audit', objective: 'new features', writePolicy: 'readonly' }],
    },
  });
  for (const id of [rc, 'REQ-BUG', 'REQ-OTHER'])
    createRequirement(
      { controllerHome: home },
      {
        repoId,
        requirementId: id,
        title: id,
        status: 'active',
        outcomeStatement: 'verify',
        acceptanceCriteria: ['validate device'],
      },
    );
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

test('policy targets one repo and follows canonical readiness, preserving explicit fixes', () => {
  expect(() => configureRelease(home, { ...policy, repoId: 'wrong' })).toThrow('INVALID');
  const response = executeBotControlAction(home, 'set_repo_policy', {
    repo_id: repoId,
    enforcement_mode: 'advisory',
    release_requirement_id: rc,
    release_bug_ids: ['REQ-BUG'],
  });
  expect(response.structuredContent).toMatchObject({ supportsRelease: true });
  expect(releaseAllows(home, repoId, 'REQ-OTHER')).toBe(false);
  expect(releaseAllows(home, 'wrong', 'REQ-OTHER')).toBe(true);
  expect(() => configureRelease(home, { ...policy, expectedReleaseRequirementId: null })).toThrow('CHANGED');
  const run = openBotSession(home, { repoId, botId: 'release-manager' }).run;
  expect(run.activeRequirementId).toBe(rc);
  expect(() => completeBotSessionRun(home, { runId: run.runId })).toThrow('NOT_ACCEPTED');
  expect(() => shiftBotSessionPhase(home, { runId: run.runId, targetPhaseId: 'ready' })).toThrow();
  const cp = checkpointBotSessionTurn(home, {
    runId: run.runId,
    summary: 'identified candidate',
    evidenceRefs: ['requirement:REQ-RC'],
    artifacts: { candidate: '1.0(27)' },
    forceShift: true,
  });
  expect(cp.run.activePhaseId).toBe('inventory');
  reviseRequirementSemantic({ controllerHome: home }, rc, {
    expectedRevision: 1,
    status: 'done',
    remainingWork: [],
    acceptedEvidenceRefs: ['device:result-1'],
  });
  expect(releaseScope(home, repoId)?.mode).toBe('maintenance');
  expect(dispatch()).toHaveLength(0);
  const state = new ForgeExecutorDispatcher({
    controllerHome: home,
    loadProjects: () => [{ id: 'sample', name: 'Sample', repositoryId: repoId, status: 'ready', priority: 1 }],
  }).getState();
  expect(state.projects[0]?.releaseMode).toBe('maintenance');
  expect(releaseAllows(home, repoId, 'REQ-BUG')).toBe(true);
  expect(completeBotSessionRun(home, { runId: run.runId }).completed).toBe(true);
  configureRelease(home, { ...policy, releaseRequirementId: null, expectedReleaseRequirementId: rc });
  expect(getBotRepoPolicy(home, repoId)?.releaseRequirementId).toBeUndefined();
  expect(releaseAllows(home, repoId, 'REQ-OTHER')).toBe(true);
});

test('existing specialist rebinds, retains release on wrap, generic dispatch does not resurrect features', () => {
  const old = openBotSession(home, { repoId, botId: 'main', requirementId: 'REQ-OTHER' });
  configureRelease(home, policy);
  const opened = openBotSession(home, { repoId, botId: 'main' });
  expect(opened.run.runId).toBe(old.run.runId);
  expect(opened.directive?.objective).toContain(rc);
  expect(shiftBotSessionPhase(home, { runId: old.run.runId }).run.activeRequirementId).toBe(rc);
  expect(() =>
    checkpointBotSessionTurn(home, {
      runId: old.run.runId,
      selectedRequirementId: 'REQ-OTHER',
      summary: 'expand',
    }),
  ).toThrow('OUT_OF_SCOPE');
  const prompt = dispatch()[0]?.prompt;
  expect(prompt).toContain(rc);
  expect(prompt!.length).toBeLessThan(580);
});

test('no empty or invented receipts, no closing a release via a bot checkpoint', () => {
  for (const id of ['REQ-BUG', rc]) {
    reviseRequirementSemantic({ controllerHome: home }, id, { expectedRevision: 1, remainingWork: ['device'] });
    for (const evidenceRefs of [[], ['check:not-run', 'process:bogus', 'commit:deadbeef']]) {
      if (id === rc) configureRelease(home, policy);
      const result = syncBotClosedRequirementsToAuthority(home, {
        repoId,
        requirementIds: [id],
        botId: 'main',
        runId: 'run',
        summary: 'pending',
        evidenceRefs,
      });
      expect(result[0]?.status).toBe('failed');
      expect(readRequirement({ controllerHome: home }, id)?.value.remainingWork).toEqual(['device']);
    }
  }
});

test('independent Mac target continues after mobile and blocked targets stop generic work', () => {
  configureRelease(home, { ...policy, releaseTaskIds: ['REQ-OTHER'] });
  const opened = openBotSession(home, { repoId, botId: 'release-manager' });
  reviseRequirementSemantic({ controllerHome: home }, rc, {
    expectedRevision: 1,
    status: 'done',
    acceptedEvidenceRefs: ['device:mobile'],
  });
  const resumed = openBotSession(home, { repoId, botId: 'release-manager' });
  expect(resumed.run.runId).toBe(opened.run.runId);
  expect(resumed.run.activeRequirementId).toBe('REQ-OTHER');
  expect(dispatch()[0]?.prompt).toContain('REQ-OTHER');
  reviseRequirementSemantic({ controllerHome: home }, 'REQ-OTHER', { expectedRevision: 1, status: 'waiting_for_user' });
  expect(releaseScope(home, repoId)?.mode).toBe('blocked');
  expect(releaseAllows(home, repoId, 'REQ-OTHER')).toBe(false);
});

test('release acceptance rejects unobserved results and rechecks after regression', () => {
  configureRelease(home, policy);
  const runId = openBotSession(home, { repoId, botId: 'release-manager' }).run.runId;
  function advance(key: string, ref: string, nextPhaseId?: string) {
    return checkpointBotSessionTurn(home, {
      runId,
      summary: key,
      evidenceRefs: [ref],
      artifacts: { [key]: 'ok' },
      forceShift: true,
      nextPhaseId,
    }).run.activePhaseId;
  }
  expect(advance('candidate', 'requirement:REQ-RC')).toBe('inventory');
  expect(advance('gaps', 'requirement:REQ-RC')).toBe('acceptance');
  expect(() => advance('results', 'check:fake')).toThrow('EXIT_GATE');
  reviseRequirementSemantic({ controllerHome: home }, rc, {
    expectedRevision: 1,
    acceptedEvidenceRefs: ['device:observed', 'archive:inspected'],
  });
  expect(advance('results', 'device:observed')).toBe('regression');
  expect(advance('blockers', 'device:observed', 'acceptance')).toBe('acceptance');
  expect(() => shiftBotSessionPhase(home, { runId })).toThrow('EXIT_GATE');
  expect(advance('results', 'device:observed')).toBe('regression');
  expect(advance('blockers', 'device:observed')).toBe('package');
  expect(advance('package', 'archive:inspected')).toBe('ready');
  expect(() => advance('verdict', 'archive:inspected')).toThrow('PHASE_ORDER');
});

test('stale bot-checkpoint refs cannot close a requirement and unknown lightweight handles fail observed()', () => {
  reviseRequirementSemantic({ controllerHome: home }, 'REQ-BUG', {
    expectedRevision: 1,
    acceptedEvidenceRefs: ['bot-checkpoint:run:1'],
  });
  const blocked = syncBotClosedRequirementsToAuthority(home, {
    repoId,
    requirementIds: ['REQ-BUG'],
    botId: 'main',
    runId: 'run-stale',
    summary: 'attempt close with stale checkpoint ref',
    evidenceRefs: ['process:lightweight:00000000-0000-0000-0000-000000000000'],
  });
  expect(blocked[0]?.status).toBe('failed');
  expect(blocked[0]?.reason).toBe('BOT_VERIFIED_EVIDENCE_REQUIRED');
  expect(observed(home, repoId, 'process:lightweight:00000000-0000-0000-0000-000000000000')).toBe(false);
});

test('sampleGitDirtyMtimes handles spaces, unicode, and renames with -z porcelain output', () => {
  const repoDir = mkdtempSync(join(tmpdir(), 'forge-git-mtimes-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    writeFileSync(join(repoDir, 'orig file.txt'), 'a');
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-qm', 'init'], { cwd: repoDir });
    execFileSync('git', ['mv', 'orig file.txt', 'renamed 中文.txt'], { cwd: repoDir });
    writeFileSync(join(repoDir, 'untracked 空格.txt'), 'b');
    const mtimes = sampleGitDirtyMtimes(repoDir);
    expect(mtimes).not.toBeNull();
    expect(Object.hasOwn(mtimes!, 'renamed 中文.txt')).toBe(true);
    expect(Object.hasOwn(mtimes!, 'untracked 空格.txt')).toBe(true);
    expect(Object.hasOwn(mtimes!, 'orig file.txt')).toBe(false);
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('release checkpoint prefers selectedRequirementId when verifying evidence refs', () => {
  configureRelease(home, { ...policy, releaseTaskIds: ['REQ-OTHER'] });
  const runId = openBotSession(home, { repoId, botId: 'release-manager' }).run.runId;
  reviseRequirementSemantic({ controllerHome: home }, rc, {
    expectedRevision: 1,
    status: 'done',
    acceptedEvidenceRefs: ['device:mobile'],
  });
  reviseRequirementSemantic({ controllerHome: home }, 'REQ-OTHER', {
    expectedRevision: 1,
    acceptedEvidenceRefs: ['device:other-target-ok'],
  });
  const cp = checkpointBotSessionTurn(home, {
    runId,
    selectedRequirementId: 'REQ-OTHER',
    summary: 'verify selected requirement evidence',
    evidenceRefs: ['device:other-target-ok'],
    artifacts: { candidate: '1.0(28)' },
    forceShift: true,
  });
  expect(cp.run.activeRequirementId).toBe('REQ-OTHER');
  expect(cp.run.activePhaseId).toBe('inventory');
});

test('phase evidence refs do not pool across requirements in checkpoint or shift', () => {
  upsertBotProfile(home, {
    botId: 'evidence-bot',
    name: 'Evidence Bot',
    tier: 'assistant',
    cadencePolicy: {
      schemaVersion: 2,
      phases: [
        {
          id: 'verify',
          title: 'Verify',
          objective: 'verify requirement evidence',
          writePolicy: 'readonly',
          exitGate: { requireEvidenceRefs: true, requireVerifiedEvidence: true },
        },
        { id: 'done', title: 'Done', objective: 'done', writePolicy: 'readonly' },
      ],
    },
  });
  const runId = openBotSession(home, { repoId, botId: 'evidence-bot', requirementId: 'REQ-RC' }).run.runId;
  const first = checkpointBotSessionTurn(home, {
    runId,
    summary: 'verified evidence for REQ-RC',
    evidenceRefs: ['requirement:REQ-RC'],
  });
  expect(first.run.turns[0]?.selectedRequirementId).toBe('REQ-RC');
  // Switching to REQ-OTHER without its own evidence must fail the exit gate in checkpointBotSessionTurn.
  expect(() =>
    checkpointBotSessionTurn(home, {
      runId,
      selectedRequirementId: 'REQ-OTHER',
      summary: 'switch without evidence',
      forceShift: true,
    }),
  ).toThrow('BOT_PHASE_EXIT_GATE_BLOCKED');
  // Persist the requirement switch without shifting, then verify shiftBotSessionPhase also rejects pooled evidence.
  checkpointBotSessionTurn(home, {
    runId,
    selectedRequirementId: 'REQ-OTHER',
    summary: 'switch requirement only',
  });
  expect(() => shiftBotSessionPhase(home, { runId })).toThrow('BOT_PHASE_EXIT_GATE_BLOCKED');
  // Switching back to REQ-RC retains its own verified phase evidence and passes shiftBotSessionPhase.
  checkpointBotSessionTurn(home, {
    runId,
    selectedRequirementId: 'REQ-RC',
    summary: 'return to REQ-RC',
  });
  const shifted = shiftBotSessionPhase(home, { runId });
  expect(shifted.run.activePhaseId).toBe('done');
});

test('phaseArtifacts reset on mid-phase requirement switch without leaking across requirements', () => {
  upsertBotProfile(home, {
    botId: 'artifact-bot',
    name: 'Artifact Bot',
    tier: 'assistant',
    cadencePolicy: {
      schemaVersion: 2,
      phases: [
        {
          id: 'implement',
          title: 'Implement',
          objective: 'implement requirement',
          writePolicy: 'scoped',
          exitGate: { requireSelectedRequirement: true, requiredArtifactKeys: ['changeSummary'] },
        },
        { id: 'verify', title: 'Verify', objective: 'verify', writePolicy: 'open' },
      ],
    },
  });
  const runId = openBotSession(home, { repoId, botId: 'artifact-bot', requirementId: 'REQ-RC' }).run.runId;
  checkpointBotSessionTurn(home, {
    runId,
    summary: 'recorded artifact for REQ-RC',
    artifacts: { changeSummary: 'REQ-RC patch' },
  });
  // Switching to REQ-OTHER without its own changeSummary must fail exit gate on forceShift.
  expect(() =>
    checkpointBotSessionTurn(home, {
      runId,
      selectedRequirementId: 'REQ-OTHER',
      summary: 'switch without artifact',
      forceShift: true,
    }),
  ).toThrow('BOT_PHASE_EXIT_GATE_BLOCKED');
  // Persisting the requirement switch clears stale REQ-RC phase artifacts.
  const switched = checkpointBotSessionTurn(home, {
    runId,
    selectedRequirementId: 'REQ-OTHER',
    summary: 'switch requirement only',
  });
  expect(switched.run.activeRequirementId).toBe('REQ-OTHER');
  expect(switched.run.phaseArtifacts?.implement).toBeUndefined();
  expect(switched.directive?.missingArtifactKeys).toEqual(['changeSummary']);
  expect(() => shiftBotSessionPhase(home, { runId })).toThrow('BOT_PHASE_EXIT_GATE_BLOCKED');
  // Providing REQ-OTHER's own artifact satisfies the exit gate and shifts.
  const shifted = checkpointBotSessionTurn(home, {
    runId,
    summary: 'recorded artifact for REQ-OTHER',
    artifacts: { changeSummary: 'REQ-OTHER patch' },
    forceShift: true,
  });
  expect(shifted.run.activePhaseId).toBe('verify');
});

test('openBotSession auto-shift evaluates collectPhaseEvidence scoped to activeRequirementId', () => {
  upsertBotProfile(home, {
    botId: 'autoshift-evidence-bot',
    name: 'AutoShift Evidence Bot',
    tier: 'assistant',
    cadencePolicy: {
      schemaVersion: 2,
      phases: [
        {
          id: 'verify',
          title: 'Verify',
          objective: 'verify requirement evidence',
          writePolicy: 'scoped',
          maxMinutes: 1,
          exitGate: { requireEvidenceRefs: true, requireVerifiedEvidence: true },
        },
        { id: 'done', title: 'Done', objective: 'done', writePolicy: 'readonly' },
      ],
    },
  });
  const t0 = new Date('2026-12-23T10:00:00.000Z');
  const t1 = new Date('2026-12-23T10:00:10.000Z');
  const tExpired = new Date('2026-12-23T10:05:00.000Z');
  const runId = openBotSession(home, {
    repoId,
    botId: 'autoshift-evidence-bot',
    requirementId: 'REQ-RC',
    now: t0,
  }).run.runId;
  checkpointBotSessionTurn(home, {
    runId,
    summary: 'verified evidence for REQ-RC',
    evidenceRefs: ['requirement:REQ-RC'],
    now: t1,
  });
  // Switch to REQ-OTHER without its own evidence: expired openBotSession must stay blocked.
  checkpointBotSessionTurn(home, {
    runId,
    selectedRequirementId: 'REQ-OTHER',
    summary: 'switch without evidence',
    now: new Date('2026-12-23T10:00:20.000Z'),
  });
  const blocked = openBotSession(home, {
    repoId,
    botId: 'autoshift-evidence-bot',
    now: tExpired,
  });
  expect(blocked.autoShifted).toBe(false);
  expect(blocked.run.activePhaseId).toBe('verify');
  expect(blocked.run.blockedReason).toBe('time_budget_exhausted');
  // Switch back to REQ-RC (which already has verified phase evidence): expired openBotSession must auto-shift.
  checkpointBotSessionTurn(home, {
    runId,
    selectedRequirementId: 'REQ-RC',
    summary: 'return to REQ-RC',
    now: new Date('2026-12-23T10:00:30.000Z'),
  });
  const shifted = openBotSession(home, {
    repoId,
    botId: 'autoshift-evidence-bot',
    now: tExpired,
  });
  expect(shifted.autoShifted).toBe(true);
  expect(shifted.run.activePhaseId).toBe('done');
});

test('openBotSession auto-shift and manual shift enforce recordedMutationPaths and denyPathPatterns', () => {
  upsertBotProfile(home, {
    botId: 'mutation-gate-bot',
    name: 'Mutation Gate Bot',
    tier: 'assistant',
    cadencePolicy: {
      schemaVersion: 2,
      phases: [
        {
          id: 'audit',
          title: 'Audit',
          objective: 'readonly audit',
          writePolicy: 'readonly',
          maxMinutes: 1,
        },
        {
          id: 'implement',
          title: 'Implement',
          objective: 'scoped implement',
          writePolicy: 'scoped',
          maxMinutes: 1,
          exitGate: { denyPathPatterns: ['secrets/**'] },
        },
        { id: 'done', title: 'Done', objective: 'done', writePolicy: 'readonly' },
      ],
    },
  });
  const t0 = new Date('2026-12-23T11:00:00.000Z');
  const t1 = new Date('2026-12-23T11:00:10.000Z');
  const tExpired = new Date('2026-12-23T11:05:00.000Z');
  const runId = openBotSession(home, {
    repoId,
    botId: 'mutation-gate-bot',
    requirementId: 'REQ-MUT',
    now: t0,
  }).run.runId;

  // Inject a recorded mutation in the readonly phase (even without exitGate defined).
  const runWithReadonlyMutation = readBotSessionRun(home, runId)!;
  runWithReadonlyMutation.recordedMutations = [
    { path: 'src/index.ts', recordedAt: t1.toISOString(), operation: 'direct_edit' },
  ];
  writeBotSessionRun(home, runWithReadonlyMutation);

  // Manual shift must block with READONLY_PHASE_MUTATION.
  expect(() => shiftBotSessionPhase(home, { runId, reason: 'manual', now: t1 })).toThrow(/READONLY_PHASE_MUTATION/);

  // Expired openBotSession must block instead of auto-shifting OR resetting phaseStartedAt.
  const blockedReadonly = openBotSession(home, {
    repoId,
    botId: 'mutation-gate-bot',
    now: tExpired,
  });
  expect(blockedReadonly.autoShifted).toBe(false);
  expect(blockedReadonly.run.activePhaseId).toBe('audit');
  expect(blockedReadonly.run.blockedReason).toBe('time_budget_exhausted');
  expect(blockedReadonly.run.phaseStartedAt).toBe(t0.toISOString());

  // Move to scoped phase with denyPathPatterns and record a denied mutation.
  const scopedRun = readBotSessionRun(home, runId)!;
  scopedRun.activePhaseIndex = 1;
  scopedRun.activePhaseId = 'implement';
  scopedRun.phaseStartedAt = t1.toISOString();
  scopedRun.blockedReason = null;
  scopedRun.recordedMutations = [
    {
      path: 'secrets/api.key',
      recordedAt: new Date('2026-12-23T11:00:20.000Z').toISOString(),
      operation: 'direct_edit',
    },
  ];
  writeBotSessionRun(home, scopedRun);

  expect(() =>
    shiftBotSessionPhase(home, { runId, reason: 'manual', now: new Date('2026-12-23T11:00:30.000Z') }),
  ).toThrow(/DENIED_PATH_MUTATION/);

  const blockedDenied = openBotSession(home, {
    repoId,
    botId: 'mutation-gate-bot',
    now: tExpired,
  });
  expect(blockedDenied.autoShifted).toBe(false);
  expect(blockedDenied.run.activePhaseId).toBe('implement');
  expect(blockedDenied.run.blockedReason).toBe('time_budget_exhausted');
});

test('checkpointBotSessionTurn auto-shift blocks when readonly or open phase has recorded mutations violating exit gate', () => {
  upsertBotProfile(home, {
    botId: 'cp-autoshift-guard-bot',
    name: 'Checkpoint Auto-Shift Guard Bot',
    tier: 'assistant',
    cadencePolicy: {
      schemaVersion: 2,
      phases: [
        {
          id: 'audit',
          title: 'Audit',
          objective: 'readonly audit',
          writePolicy: 'readonly',
          maxTurns: 1,
        },
        {
          id: 'verify',
          title: 'Verify',
          objective: 'open verify with denied path',
          writePolicy: 'open',
          maxTurns: 1,
          exitGate: { denyPathPatterns: ['secrets/**'] },
        },
        { id: 'done', title: 'Done', objective: 'done', writePolicy: 'readonly' },
      ],
    },
  });
  const t0 = new Date('2026-12-23T12:00:00.000Z');
  const t1 = new Date('2026-12-23T12:00:10.000Z');
  const t2 = new Date('2026-12-23T12:00:20.000Z');
  const runId = openBotSession(home, {
    repoId,
    botId: 'cp-autoshift-guard-bot',
    requirementId: 'REQ-CP-GUARD',
    now: t0,
  }).run.runId;

  // Readonly phase with recorded mutation must block auto-shift on turn budget exhaustion.
  const readonlyRun = readBotSessionRun(home, runId)!;
  readonlyRun.recordedMutations = [{ path: 'src/index.ts', recordedAt: t1.toISOString(), operation: 'direct_edit' }];
  writeBotSessionRun(home, readonlyRun);

  const blockedReadonly = checkpointBotSessionTurn(home, {
    runId,
    summary: 'exhaust readonly turn budget with mutation',
    now: t1,
  });
  expect(blockedReadonly.shifted).toBe(false);
  expect(blockedReadonly.blocked).toBe(true);
  expect(blockedReadonly.run.activePhaseId).toBe('audit');
  expect(blockedReadonly.run.blockedReason).toBe('turn_budget_exhausted');
  expect(blockedReadonly.gateViolations.some((v) => v.startsWith('READONLY_PHASE_MUTATION'))).toBe(true);

  // Open phase with denied recorded mutation must also block auto-shift on turn budget exhaustion.
  const openRun = readBotSessionRun(home, runId)!;
  openRun.activePhaseIndex = 1;
  openRun.activePhaseId = 'verify';
  openRun.phaseStartedAt = t1.toISOString();
  openRun.phaseTurns = 0;
  openRun.blockedReason = null;
  openRun.recordedMutations = [{ path: 'secrets/token.txt', recordedAt: t2.toISOString(), operation: 'direct_edit' }];
  writeBotSessionRun(home, openRun);

  const blockedOpen = checkpointBotSessionTurn(home, {
    runId,
    summary: 'exhaust open turn budget with denied mutation',
    now: t2,
  });
  expect(blockedOpen.shifted).toBe(false);
  expect(blockedOpen.blocked).toBe(true);
  expect(blockedOpen.run.activePhaseId).toBe('verify');
  expect(blockedOpen.run.blockedReason).toBe('turn_budget_exhausted');
  expect(blockedOpen.gateViolations.some((v) => v.startsWith('DENIED_PATH_MUTATION'))).toBe(true);
});

test('exit-gate parity follow-ups: RELEASE_MANAGER openBotSession, non-manual shiftBotSessionPhase, and readonly time-only checkpoint', () => {
  // 1) RELEASE_MANAGER openBotSession auto-shift blocks on unmet exit gate for non-time-only shift reason.
  configureRelease(home, policy);
  const t0 = new Date('2026-12-23T13:00:00.000Z');
  const t1 = new Date('2026-12-23T13:00:10.000Z');
  const tExpired = new Date('2026-12-23T13:05:00.000Z');
  const rmOpened = openBotSession(home, {
    repoId,
    botId: 'release-manager',
    requirementId: rc,
    now: t0,
  });
  const rmProfile = getBotProfile(home, 'release-manager')!;
  upsertBotProfile(home, {
    ...rmProfile,
    cadencePolicy: {
      ...rmProfile.cadencePolicy!,
      phases: rmProfile.cadencePolicy!.phases.map((p, idx) => (idx === 0 ? { ...p, maxTurns: 1 } : p)),
    },
  });
  const rmRun = readBotSessionRun(home, rmOpened.run.runId)!;
  rmRun.phaseTurns = 1;
  writeBotSessionRun(home, rmRun);
  const rmResumed = openBotSession(home, {
    repoId,
    botId: 'release-manager',
    requirementId: rc,
    now: t1,
  });
  expect(rmResumed.autoShifted).toBe(false);
  expect(rmResumed.run.activePhaseIndex).toBe(rmRun.activePhaseIndex);
  expect(rmResumed.run.blockedReason).toBe('turn_budget_exhausted');

  // 2) shiftBotSessionPhase non-manual reasons still enforce exit gate for scoped phase and recorded mutations.
  upsertBotProfile(home, {
    botId: 'nonmanual-shift-parity-bot',
    name: 'Non-Manual Shift Parity Bot',
    tier: 'assistant',
    cadencePolicy: {
      schemaVersion: 2,
      phases: [
        {
          id: 'audit',
          title: 'Audit',
          objective: 'readonly audit',
          writePolicy: 'readonly',
          maxMinutes: 1,
          exitGate: { requiredArtifactKeys: ['auditSummary'] },
        },
        {
          id: 'implement',
          title: 'Implement',
          objective: 'scoped implement',
          writePolicy: 'scoped',
          maxTurns: 1,
          exitGate: { requiredArtifactKeys: ['changeSummary'] },
        },
        { id: 'done', title: 'Done', objective: 'done', writePolicy: 'readonly' },
      ],
    },
  });
  const runId = openBotSession(home, {
    repoId,
    botId: 'nonmanual-shift-parity-bot',
    requirementId: rc,
    now: t0,
  }).run.runId;

  // Readonly phase with 0 recorded mutations + time_budget_exhausted in checkpointBotSessionTurn resets window instead of shifting.
  const resetCp = checkpointBotSessionTurn(home, {
    runId,
    summary: 'time elapsed during readonly audit without mutations',
    now: tExpired,
  });
  expect(resetCp.shifted).toBe(false);
  expect(resetCp.blocked).toBe(false);
  expect(resetCp.run.activePhaseId).toBe('audit');
  expect(resetCp.run.phaseStartedAt).toBe(tExpired.toISOString());
  expect(resetCp.run.lastShiftAt).toBe(tExpired.toISOString());
  expect(resetCp.run.blockedReason).toBeNull();

  // Readonly phase with recorded mutation blocks non-manual shiftBotSessionPhase.
  const readonlyMutRun = readBotSessionRun(home, runId)!;
  readonlyMutRun.recordedMutations = [
    { path: 'src/index.ts', recordedAt: tExpired.toISOString(), operation: 'direct_edit' },
  ];
  writeBotSessionRun(home, readonlyMutRun);
  expect(() => shiftBotSessionPhase(home, { runId, reason: 'turn_budget_exhausted', now: tExpired })).toThrow(
    'BOT_PHASE_EXIT_GATE_BLOCKED',
  );

  // Scoped phase with missing required artifact blocks non-manual shiftBotSessionPhase.
  const scopedRun = readBotSessionRun(home, runId)!;
  scopedRun.activePhaseIndex = 1;
  scopedRun.activePhaseId = 'implement';
  scopedRun.phaseStartedAt = tExpired.toISOString();
  scopedRun.recordedMutations = [];
  writeBotSessionRun(home, scopedRun);
  expect(() => shiftBotSessionPhase(home, { runId, reason: 'time_budget_exhausted', now: tExpired })).toThrow(
    'BOT_PHASE_EXIT_GATE_BLOCKED',
  );

  // Readonly phase with stale blockedReason + time_budget_exhausted in openBotSession resets window and clears blockedReason.
  const staleBlockedRun = readBotSessionRun(home, runId)!;
  staleBlockedRun.activePhaseIndex = 0;
  staleBlockedRun.activePhaseId = 'audit';
  staleBlockedRun.phaseStartedAt = t0.toISOString();
  staleBlockedRun.lastShiftAt = t0.toISOString();
  staleBlockedRun.recordedMutations = [];
  staleBlockedRun.blockedReason = 'turn_budget_exhausted';
  writeBotSessionRun(home, staleBlockedRun);
  const resetOpened = openBotSession(home, {
    repoId,
    botId: 'nonmanual-shift-parity-bot',
    runId,
    now: tExpired,
  });
  expect(resetOpened.autoShifted).toBe(false);
  expect(resetOpened.run.activePhaseId).toBe('audit');
  expect(resetOpened.run.phaseStartedAt).toBe(tExpired.toISOString());
  expect(resetOpened.run.lastShiftAt).toBe(tExpired.toISOString());
  expect(resetOpened.run.blockedReason).toBeNull();

  // Requirement switch in openBotSession resets phase 0, clears stale blockedReason/lastShiftAt/anti-spin/adaptive fields, and updates updatedAt.
  const staleSwitchRun = readBotSessionRun(home, runId)!;
  staleSwitchRun.activeRequirementId = 'REQ-OLD-OUT-OF-SCOPE';
  staleSwitchRun.activePhaseIndex = 1;
  staleSwitchRun.activePhaseId = 'implement';
  staleSwitchRun.phaseTurns = 1;
  staleSwitchRun.phaseStartedAt = t0.toISOString();
  staleSwitchRun.lastShiftAt = t0.toISOString();
  staleSwitchRun.consecutiveSameTargetTurns = 3;
  staleSwitchRun.consecutiveSameFocusTurns = 3;
  staleSwitchRun.consecutiveNoProgressTurns = 3;
  staleSwitchRun.lastTargets = ['src/old.ts'];
  staleSwitchRun.lastFocusTag = 'old-focus';
  staleSwitchRun.adaptiveBonusTurns = 2;
  staleSwitchRun.adaptiveBonusMinutes = 20;
  staleSwitchRun.adaptivePenaltyTurns = 1;
  staleSwitchRun.adaptiveReason = 'stale_reason';
  staleSwitchRun.blockedReason = 'turn_budget_exhausted';
  staleSwitchRun.allowedPaths = ['src/old.ts'];
  staleSwitchRun.phaseArtifacts = { implement: { changeSummary: 'old' } };
  writeBotSessionRun(home, staleSwitchRun);
  const switchedOpened = openBotSession(home, {
    repoId,
    botId: 'nonmanual-shift-parity-bot',
    runId,
    requirementId: rc,
    now: tExpired,
  });
  expect(switchedOpened.autoShifted).toBe(false);
  expect(switchedOpened.run.activeRequirementId).toBe(rc);
  expect(switchedOpened.run.activePhaseIndex).toBe(0);
  expect(switchedOpened.run.activePhaseId).toBe('audit');
  expect(switchedOpened.run.phaseTurns).toBe(0);
  expect(switchedOpened.run.phaseStartedAt).toBe(tExpired.toISOString());
  expect(switchedOpened.run.lastShiftAt).toBe(tExpired.toISOString());
  expect(switchedOpened.run.updatedAt).toBe(tExpired.toISOString());
  expect(switchedOpened.run.consecutiveSameTargetTurns).toBe(0);
  expect(switchedOpened.run.consecutiveSameFocusTurns).toBe(0);
  expect(switchedOpened.run.consecutiveNoProgressTurns).toBe(0);
  expect(switchedOpened.run.lastTargets).toEqual([]);
  expect(switchedOpened.run.lastFocusTag).toBeNull();
  expect(switchedOpened.run.adaptiveBonusTurns).toBe(0);
  expect(switchedOpened.run.adaptiveBonusMinutes).toBe(0);
  expect(switchedOpened.run.adaptivePenaltyTurns).toBe(0);
  expect(switchedOpened.run.adaptiveReason).toBeNull();
  expect(switchedOpened.run.allowedPaths).toEqual([]);
  expect(switchedOpened.run.phaseArtifacts).toEqual({});
  expect(switchedOpened.run.blockedReason).toBeNull();
  expect(switchedOpened.directive?.shiftRequired).toBe(false);
  expect(switchedOpened.directive?.shiftReason).toBeNull();
});

test('readonly time-only rollover preserves collected phase evidence until phase transition', () => {
  const t0 = new Date('2026-12-24T00:00:00.000Z');
  const t1 = new Date('2026-12-24T00:01:00.000Z');
  const tExpired1 = new Date('2026-12-24T01:00:00.000Z');
  const tExpired2 = new Date('2026-12-24T02:00:00.000Z');
  const tFollowUp = new Date('2026-12-24T02:01:00.000Z');
  upsertBotProfile(home, {
    botId: 'readonly-evidence-rollover-bot',
    expectedRevision: 0,
    tier: 'assistant',
    name: 'Readonly evidence rollover',
    cadencePolicy: {
      schemaVersion: 2,
      phases: [
        {
          id: 'audit',
          title: 'Audit',
          objective: 'audit with evidence',
          writePolicy: 'readonly',
          maxTurns: 5,
          maxMinutes: 30,
          exitGate: {
            requireSelectedRequirement: true,
            requiredArtifactKeys: ['auditSummary'],
            requireEvidenceRefs: true,
            requireVerifiedEvidence: true,
          },
        },
        { id: 'done', title: 'Done', objective: 'done', writePolicy: 'readonly' },
      ],
    },
  });

  // 1) checkpointBotSessionTurn rollover preserves verified evidenceRef recorded before timer reset.
  const run1 = openBotSession(home, {
    repoId,
    botId: 'readonly-evidence-rollover-bot',
    requirementId: rc,
    now: t0,
  }).run.runId;
  const evCp = checkpointBotSessionTurn(home, {
    runId: run1,
    summary: 'recorded verified evidence before missing artifact',
    evidenceRefs: ['check:perf-hygiene:pass'],
    now: t1,
  });
  expect(evCp.verifiedEvidenceRefs).toEqual(['check:perf-hygiene:pass']);
  const rolloverCp = checkpointBotSessionTurn(home, {
    runId: run1,
    summary: 'time elapsed during readonly audit without mutations',
    now: tExpired1,
  });
  expect(rolloverCp.shifted).toBe(false);
  expect(rolloverCp.run.phaseStartedAt).toBe(tExpired1.toISOString());
  expect(rolloverCp.run.phaseEvidenceSince).toBe(t0.toISOString());
  const exitCp = checkpointBotSessionTurn(home, {
    runId: run1,
    summary: 'supplying missing artifact after rollover',
    artifacts: { auditSummary: 'complete' },
    nextPhaseId: 'done',
    now: tFollowUp,
  });
  expect(exitCp.shifted).toBe(true);
  expect(exitCp.run.activePhaseId).toBe('done');
  expect(exitCp.run.phaseEvidenceSince).toBeUndefined();

  // 2) openBotSession rollover also preserves verified evidenceRef recorded before timer reset.
  const run2 = openBotSession(home, {
    repoId,
    botId: 'readonly-evidence-rollover-bot',
    requirementId: rc,
    newRun: true,
    now: t0,
  }).run.runId;
  checkpointBotSessionTurn(home, {
    runId: run2,
    summary: 'recorded verified evidence before reopen timeout',
    evidenceRefs: ['check:bot-rollover:pass'],
    now: t1,
  });
  const rolloverOpen = openBotSession(home, {
    repoId,
    botId: 'readonly-evidence-rollover-bot',
    runId: run2,
    now: tExpired2,
  });
  expect(rolloverOpen.autoShifted).toBe(false);
  expect(rolloverOpen.run.phaseStartedAt).toBe(tExpired2.toISOString());
  expect(rolloverOpen.run.phaseEvidenceSince).toBe(t0.toISOString());
  const exitAfterOpen = checkpointBotSessionTurn(home, {
    runId: run2,
    summary: 'supplying missing artifact after openBotSession rollover',
    artifacts: { auditSummary: 'complete' },
    nextPhaseId: 'done',
    now: tFollowUp,
  });
  expect(exitAfterOpen.shifted).toBe(true);
  expect(exitAfterOpen.run.activePhaseId).toBe('done');
  expect(exitAfterOpen.run.phaseEvidenceSince).toBeUndefined();
});

test('shiftBotSessionPhase rejects completed runs without mutating persisted state', () => {
  const t0 = new Date('2026-12-24T00:00:00.000Z');
  const t1 = new Date('2026-12-24T00:05:00.000Z');
  const t2 = new Date('2026-12-24T00:10:00.000Z');
  upsertBotProfile(
    home,
    {
      botId: 'shift-completed-guard-bot',
      name: 'Shift Completed Guard Bot',
      tier: 'assistant',
      lifecycle: 'reusable',
      defaultRepoId: repoId,
      cadencePolicy: {
        schemaVersion: 2,
        phases: [
          { id: 'triage', title: 'Triage', objective: 'triage', writePolicy: 'readonly' },
          { id: 'implement', title: 'Implement', objective: 'implement', writePolicy: 'open' },
        ],
      },
    },
    t0,
  );

  const runId = openBotSession(home, {
    repoId,
    botId: 'shift-completed-guard-bot',
    now: t0,
  }).run.runId;

  const completed = completeBotSessionRun(home, {
    runId,
    outcome: 'clean',
    summary: 'done before shift attempt',
    now: t1,
  }).run;
  const before = structuredClone(readBotSessionRun(home, runId)!);

  expect(() =>
    shiftBotSessionPhase(home, {
      runId,
      reason: 'manual',
      targetPhaseId: 'implement',
      now: t2,
    }),
  ).toThrow(`BOT_RUN_ALREADY_COMPLETED: ${runId}`);

  expect(() =>
    shiftBotSessionPhase(home, {
      runId,
      reason: 'time_budget_exhausted',
      now: t2,
    }),
  ).toThrow(`BOT_RUN_ALREADY_COMPLETED: ${runId}`);

  const after = readBotSessionRun(home, runId)!;
  expect(after.status).toBe('completed');
  expect(after.activePhaseId).toBe(completed.activePhaseId);
  expect(after.activePhaseIndex).toBe(before.activePhaseIndex);
  expect(after.shifts).toEqual(before.shifts);
  expect(after.cycleStats).toEqual(before.cycleStats);
  expect(after.updatedAt).toBe(before.updatedAt);
});

test('configureRelease enforces target, task, bug, and rebind validation guards', () => {
  expect(() =>
    configureRelease(home, {
      repoId,
      enforcementMode: 'advisory',
      releaseTaskIds: ['REQ-T1'],
    }),
  ).toThrow('BOT_RELEASE_TARGET_REQUIRED');

  expect(() =>
    configureRelease(home, {
      repoId,
      enforcementMode: 'advisory',
      releaseBugIds: ['REQ-BUG1'],
    }),
  ).toThrow('BOT_RELEASE_TARGET_REQUIRED');

  // Target without acceptance criteria is rejected.
  createRequirement(
    { controllerHome: home },
    {
      repoId,
      requirementId: 'REQ-NO-AC',
      title: 'No AC',
      status: 'active',
      outcomeStatement: 'none',
      acceptanceCriteria: [],
    },
  );
  expect(() =>
    configureRelease(home, {
      repoId,
      enforcementMode: 'advisory',
      releaseRequirementId: 'REQ-NO-AC',
    }),
  ).toThrow('BOT_RELEASE_TARGET_INVALID');

  // Non-active target on initial bind is rejected.
  createRequirement(
    { controllerHome: home },
    {
      repoId,
      requirementId: 'REQ-PLANNED',
      title: 'Planned',
      status: 'planned',
      outcomeStatement: 'plan',
      acceptanceCriteria: ['ok'],
    },
  );
  expect(() =>
    configureRelease(home, {
      repoId,
      enforcementMode: 'advisory',
      releaseRequirementId: 'REQ-PLANNED',
    }),
  ).toThrow('BOT_RELEASE_TARGET_INVALID');

  // Valid target bind succeeds; switching target or passing invalid task/bug fails.
  createRequirement(
    { controllerHome: home },
    {
      repoId,
      requirementId: 'REQ-RC-ALT',
      title: 'Alt RC',
      status: 'active',
      outcomeStatement: 'ship alt',
      acceptanceCriteria: ['verified'],
    },
  );
  createRequirement(
    { controllerHome: home },
    {
      repoId: 'other_repo',
      requirementId: 'REQ-OTHER-REPO-TASK',
      title: 'Other repo task',
      status: 'active',
      outcomeStatement: 'other',
      acceptanceCriteria: ['ok'],
    },
  );
  configureRelease(home, policy);

  expect(() =>
    configureRelease(home, {
      repoId,
      enforcementMode: 'advisory',
      releaseRequirementId: 'REQ-RC-ALT',
    }),
  ).toThrow('BOT_RELEASE_ALREADY_BOUND');

  expect(() =>
    configureRelease(home, {
      repoId,
      enforcementMode: 'advisory',
      releaseRequirementId: rc,
      releaseTaskIds: [rc],
    }),
  ).toThrow('BOT_RELEASE_TASK_INVALID');

  expect(() =>
    configureRelease(home, {
      repoId,
      enforcementMode: 'advisory',
      releaseRequirementId: rc,
      releaseTaskIds: ['REQ-OTHER-REPO-TASK'],
    }),
  ).toThrow('BOT_RELEASE_TASK_INVALID');

  expect(() =>
    configureRelease(home, {
      repoId,
      enforcementMode: 'advisory',
      releaseRequirementId: rc,
      releaseBugIds: [rc],
    }),
  ).toThrow('BOT_RELEASE_BUG_INVALID');
});

test('releaseScope maps tiered submit policies and waiting_for_user/done modes accurately', () => {
  createRequirement(
    { controllerHome: home },
    {
      repoId,
      requirementId: 'REQ-TASK-1',
      title: 'Release Task 1',
      status: 'active',
      outcomeStatement: 'verify task',
      acceptanceCriteria: ['ok'],
    },
  );

  // Default submit policy is manual_only.
  configureRelease(home, { ...policy, releaseTaskIds: ['REQ-TASK-1'] });
  const manualScope = releaseScope(home, repoId);
  expect(manualScope?.mode).toBe('release');
  expect(manualScope?.submitPolicy).toBe('manual_only');
  expect(manualScope?.guidance).toContain('禁止扩项和自动发布');

  // auto_testflight permits TestFlight upload with manual submission confirmation.
  configureRelease(home, {
    ...policy,
    releaseTaskIds: ['REQ-TASK-1'],
    releaseSubmitPolicy: 'auto_testflight',
  });
  const tfScope = releaseScope(home, repoId);
  expect(tfScope?.submitPolicy).toBe('auto_testflight');
  expect(tfScope?.guidance).toContain('允许自动归档并上传 TestFlight');

  // auto_submit_patch permits automated patch review submission.
  configureRelease(home, {
    ...policy,
    releaseTaskIds: ['REQ-TASK-1'],
    releaseSubmitPolicy: 'auto_submit_patch',
  });
  const patchScope = releaseScope(home, repoId);
  expect(patchScope?.submitPolicy).toBe('auto_submit_patch');
  expect(patchScope?.guidance).toContain('允许自动上传 TestFlight 并提交 App Store 审核');

  // Transitioning all targets out of active into waiting_for_user blocks the release scope.
  reviseRequirementSemantic({ controllerHome: home }, rc, {
    expectedRevision: 1,
    status: 'done',
    remainingWork: [],
    acceptedEvidenceRefs: ['device:ok'],
  });
  reviseRequirementSemantic({ controllerHome: home }, 'REQ-TASK-1', {
    expectedRevision: 1,
    status: 'waiting_for_user',
  });
  expect(releaseScope(home, repoId)?.mode).toBe('blocked');

  // Completing the remaining task transitions mode to maintenance.
  reviseRequirementSemantic({ controllerHome: home }, 'REQ-TASK-1', {
    expectedRevision: 2,
    status: 'done',
    remainingWork: [],
    acceptedEvidenceRefs: ['device:ok'],
  });
  expect(releaseScope(home, repoId)?.mode).toBe('maintenance');
});

test('releaseAllows scopes child requirements to active release targets and blocks null/flagged tasks', () => {
  createRequirement(
    { controllerHome: home },
    {
      repoId,
      requirementId: 'REQ-CHILD-OK',
      title: 'Child OK',
      status: 'planned',
      parentRequirementId: rc,
      outcomeStatement: 'child ok',
      acceptanceCriteria: ['ok'],
    },
  );
  createRequirement(
    { controllerHome: home },
    {
      repoId,
      requirementId: 'REQ-CHILD-FLAGGED',
      title: 'Child Flagged',
      status: 'active',
      parentRequirementId: rc,
      outcomeStatement: 'child flagged',
      acceptanceCriteria: ['ok'],
    },
  );
  reviseRequirementSemantic({ controllerHome: home }, 'REQ-CHILD-FLAGGED', {
    expectedRevision: 1,
    reconcileRequired: true,
  });

  configureRelease(home, policy);
  expect(releaseAllows(home, repoId, null)).toBe(false);
  expect(releaseAllows(home, repoId, undefined)).toBe(false);
  expect(releaseAllows(home, repoId, 'REQ-CHILD-OK')).toBe(true);
  expect(releaseAllows(home, repoId, 'REQ-CHILD-FLAGGED')).toBe(false);

  // Once the release target completes (maintenance mode), child requirements are no longer allowed.
  reviseRequirementSemantic({ controllerHome: home }, rc, {
    expectedRevision: 1,
    status: 'done',
    remainingWork: [],
    acceptedEvidenceRefs: ['device:ok'],
  });
  expect(releaseScope(home, repoId)?.mode).toBe('maintenance');
  expect(releaseAllows(home, repoId, 'REQ-CHILD-OK')).toBe(false);
});

test('configureRelease ensureManager skips archived defaultBotId and archived parentBotId', () => {
  upsertBotProfile(home, {
    botId: 'archived-assistant',
    name: 'Archived Assistant',
    tier: 'assistant',
    lifecycle: 'archived',
    cadencePolicy: {
      schemaVersion: 2,
      phases: [{ id: 'audit', title: 'audit', objective: 'audit', writePolicy: 'readonly' }],
    },
  });
  upsertBotProfile(home, {
    botId: 'specialist-with-archived-parent',
    name: 'Specialist With Archived Parent',
    tier: 'specialist',
    parentBotId: 'archived-assistant',
    lifecycle: 'pinned',
    cadencePolicy: {
      schemaVersion: 2,
      phases: [{ id: 'audit', title: 'audit', objective: 'audit', writePolicy: 'readonly' }],
    },
  });
  // Case 1: archived defaultBotId should fall back to active assistant ('main').
  configureRelease(home, { ...policy, defaultBotId: 'archived-assistant' });
  expect(getBotProfile(home, 'release-manager')?.parentBotId).toBe('main');

  // Case 2: active specialist defaultBotId whose parent is archived should also fall back to active assistant ('main').
  rmSync(home, { recursive: true, force: true });
  home = mkdtempSync(join(tmpdir(), 'forge-release-'));
  upsertBotProfile(home, {
    botId: 'main',
    name: 'main',
    tier: 'assistant',
    cadencePolicy: {
      schemaVersion: 2,
      phases: [{ id: 'audit', title: 'audit', objective: 'audit', writePolicy: 'readonly' }],
    },
  });
  upsertBotProfile(home, {
    botId: 'archived-assistant',
    name: 'Archived Assistant',
    tier: 'assistant',
    lifecycle: 'archived',
    cadencePolicy: {
      schemaVersion: 2,
      phases: [{ id: 'audit', title: 'audit', objective: 'audit', writePolicy: 'readonly' }],
    },
  });
  upsertBotProfile(home, {
    botId: 'specialist-with-archived-parent',
    name: 'Specialist With Archived Parent',
    tier: 'specialist',
    parentBotId: 'archived-assistant',
    lifecycle: 'pinned',
    cadencePolicy: {
      schemaVersion: 2,
      phases: [{ id: 'audit', title: 'audit', objective: 'audit', writePolicy: 'readonly' }],
    },
  });
  createRequirement(
    { controllerHome: home },
    {
      repoId,
      requirementId: rc,
      title: rc,
      status: 'active',
      outcomeStatement: 'verify',
      acceptanceCriteria: ['validate device'],
    },
  );
  configureRelease(home, { ...policy, defaultBotId: 'specialist-with-archived-parent' });
  expect(getBotProfile(home, 'release-manager')?.parentBotId).toBe('main');
});
