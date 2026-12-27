import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkpointBotSessionTurn, openBotSession } from '../../src/runtime/bots/cadence-engine';
import { reconcileReleaseManagerHandoff } from '../../src/runtime/bots/orchestration';
import { RELEASE_MANAGER } from '../../src/runtime/bots/release';
import { readBotSessionRun, setBotRepoPolicy, upsertBotProfile } from '../../src/runtime/bots/store';
import { createRequirement } from '../../src/runtime/control-plane/persistence/requirement-store';

let home: string;
const repoId = 'repo_handoff_isolation';
const otherRepoId = 'repo_handoff_other';

function seedProfiles(options?: { includeReleaseManager?: boolean; archiveReleaseManager?: boolean }) {
  upsertBotProfile(home, {
    botId: 'planner',
    name: 'planner',
    tier: 'assistant',
    cadencePolicy: {
      schemaVersion: 2,
      phases: [{ id: 'audit', title: 'audit', objective: 'plan', writePolicy: 'readonly' }],
    },
  });
  for (const botId of ['product-dev', 'feature-builder']) {
    upsertBotProfile(home, {
      botId,
      name: botId,
      tier: 'specialist',
      parentBotId: 'planner',
      cadencePolicy: {
        schemaVersion: 2,
        phases: [{ id: 'core_implementation', title: 'impl', objective: 'impl', writePolicy: 'open' }],
      },
    });
  }
  if (options?.includeReleaseManager !== false) {
    upsertBotProfile(home, {
      botId: RELEASE_MANAGER,
      name: RELEASE_MANAGER,
      tier: 'assistant',
      lifecycle: options?.archiveReleaseManager ? 'archived' : 'pinned',
      cadencePolicy: {
        schemaVersion: 2,
        phases: [{ id: 'release_gate', title: 'release_gate', objective: 'release', writePolicy: 'open' }],
      },
    });
  }
}

function seedRequirements(targetRepoId: string, reqIds: string[]) {
  for (const id of reqIds) {
    createRequirement(
      { controllerHome: home },
      { repoId: targetRepoId, requirementId: id, title: id, status: 'active', outcomeStatement: 'ship', acceptanceCriteria: ['ok'] },
    );
  }
}

function lockRelease(targetRepoId: string, reqId: string) {
  setBotRepoPolicy(home, {
    repoId: targetRepoId,
    enforcementMode: 'advisory',
    releaseRequirementId: reqId,
  });
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'forge-reconcile-iso-'));
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

test('returns release_manager_missing when profile is absent or archived', () => {
  seedProfiles({ includeReleaseManager: false });
  seedRequirements(repoId, ['REQ-REL-MISSING']);
  lockRelease(repoId, 'REQ-REL-MISSING');
  expect(reconcileReleaseManagerHandoff(home, repoId)).toEqual({
    handedOff: false,
    reason: 'release_manager_missing',
  });

  upsertBotProfile(home, {
    botId: RELEASE_MANAGER,
    name: RELEASE_MANAGER,
    tier: 'assistant',
    lifecycle: 'archived',
    cadencePolicy: {
      schemaVersion: 2,
      phases: [{ id: 'release_gate', title: 'release_gate', objective: 'release', writePolicy: 'open' }],
    },
  });
  expect(reconcileReleaseManagerHandoff(home, repoId)).toEqual({
    handedOff: false,
    reason: 'release_manager_missing',
  });
});

test('does not hand off feature-builder artifacts from an unrelated active requirement', () => {
  seedProfiles();
  seedRequirements(repoId, ['REQ-REL-1', 'REQ-SIDE-1']);

  const fbRun = openBotSession(home, { botId: 'feature-builder', repoId, requirementId: 'REQ-SIDE-1' });
  checkpointBotSessionTurn(home, {
    runId: fbRun.run.runId,
    summary: 'working on unrelated side feature',
    selectedRequirementId: 'REQ-SIDE-1',
    artifacts: { unrelatedNote: 'must-not-leak' },
  });
  lockRelease(repoId, 'REQ-REL-1');

  const result = reconcileReleaseManagerHandoff(home, repoId);
  expect(result.handedOff).toBe(true);
  expect(result.reason).toBe('opened_fresh');
  expect(result.fromRunId).toBeUndefined();
  expect(result.targetRunId).toBeDefined();

  const managerRun = readBotSessionRun(home, result.targetRunId!);
  expect(managerRun?.activeRequirementId).toBe('REQ-REL-1');
  expect(managerRun?.handoffFromRunId ?? null).toBeNull();
  const phaseArtifacts = Object.values(managerRun?.phaseArtifacts ?? {}).flatMap((m) => Object.keys(m));
  expect(phaseArtifacts).not.toContain('unrelatedNote');

  const persistedFbRun = readBotSessionRun(home, fbRun.run.runId);
  expect(persistedFbRun?.activeRequirementId).toBe('REQ-SIDE-1');
});

test('hands off matching active requirement run ahead of unrelated runs and transfers artifacts', () => {
  seedProfiles();
  seedRequirements(repoId, ['REQ-REL-2', 'REQ-UNREL-2']);

  const unrelatedRun = openBotSession(home, { botId: 'product-dev', repoId, requirementId: 'REQ-UNREL-2' });
  checkpointBotSessionTurn(home, {
    runId: unrelatedRun.run.runId,
    summary: 'unrelated work',
    selectedRequirementId: 'REQ-UNREL-2',
    artifacts: { wrongArtifact: 'do-not-copy' },
  });

  const matchingRun = openBotSession(home, { botId: 'feature-builder', repoId, requirementId: 'REQ-REL-2' });
  checkpointBotSessionTurn(home, {
    runId: matchingRun.run.runId,
    summary: 'release slice ready',
    selectedRequirementId: 'REQ-REL-2',
    artifacts: { releaseNotes: 'ready-for-rm' },
  });
  lockRelease(repoId, 'REQ-REL-2');

  const result = reconcileReleaseManagerHandoff(home, repoId);
  expect(result.handedOff).toBe(true);
  expect(result.reason).toBe('handed_off');
  expect(result.fromRunId).toBe(matchingRun.run.runId);
  expect(result.targetRunId).toBeDefined();

  const managerRun = readBotSessionRun(home, result.targetRunId!);
  expect(managerRun?.activeRequirementId).toBe('REQ-REL-2');
  expect(managerRun?.handoffFromRunId).toBe(matchingRun.run.runId);
  const rmPhaseMap = managerRun?.phaseArtifacts?.release_gate ?? {};
  expect(rmPhaseMap.releaseNotes).toBe('ready-for-rm');
  expect(rmPhaseMap.wrongArtifact).toBeUndefined();

  // Writable target clears matching source lock while unrelated run remains locked to its own requirement.
  expect(readBotSessionRun(home, matchingRun.run.runId)?.activeRequirementId).toBeNull();
  expect(readBotSessionRun(home, unrelatedRun.run.runId)?.activeRequirementId).toBe('REQ-UNREL-2');
});

test('falls back to idle unscoped product-dev/feature-builder run when no requirement-matched run exists', () => {
  seedProfiles();
  seedRequirements(repoId, ['REQ-REL-3', 'REQ-OTHER-3']);

  const unrelatedRun = openBotSession(home, { botId: 'product-dev', repoId, requirementId: 'REQ-OTHER-3' });
  const idleRun = openBotSession(home, { botId: 'feature-builder', repoId });
  expect(idleRun.run.activeRequirementId).toBeNull();
  lockRelease(repoId, 'REQ-REL-3');

  const result = reconcileReleaseManagerHandoff(home, repoId);
  expect(result.handedOff).toBe(true);
  expect(result.reason).toBe('handed_off');
  expect(result.fromRunId).toBe(idleRun.run.runId);
  expect(result.targetRunId).toBeDefined();

  const managerRun = readBotSessionRun(home, result.targetRunId!);
  expect(managerRun?.activeRequirementId).toBe('REQ-REL-3');
  expect(managerRun?.handoffFromRunId).toBe(idleRun.run.runId);
  expect(readBotSessionRun(home, unrelatedRun.run.runId)?.activeRequirementId).toBe('REQ-OTHER-3');
});

test('isolates handoff across repositories so idle foreign runs are never picked', () => {
  seedProfiles();
  seedRequirements(repoId, ['REQ-REPO-A']);
  seedRequirements(otherRepoId, ['REQ-REPO-B']);

  const foreignIdleRun = openBotSession(home, { botId: 'product-dev', repoId: otherRepoId });
  checkpointBotSessionTurn(home, {
    runId: foreignIdleRun.run.runId,
    summary: 'other repo idle work',
    artifacts: { foreignArtifact: 'secret-other-repo' },
  });
  lockRelease(repoId, 'REQ-REPO-A');

  const result = reconcileReleaseManagerHandoff(home, repoId);
  expect(result.handedOff).toBe(true);
  expect(result.reason).toBe('opened_fresh');
  expect(result.fromRunId).toBeUndefined();

  const managerRun = readBotSessionRun(home, result.targetRunId!);
  const phaseArtifacts = Object.values(managerRun?.phaseArtifacts ?? {}).flatMap((m) => Object.keys(m));
  expect(phaseArtifacts).not.toContain('foreignArtifact');
  expect(readBotSessionRun(home, foreignIdleRun.run.runId)?.status).toBe('active');
});

test('returns not_release_mode without creating a release-manager run when unlocked', () => {
  seedProfiles();
  seedRequirements(repoId, ['REQ-NO-LOCK']);

  const fbRun = openBotSession(home, { botId: 'feature-builder', repoId, requirementId: 'REQ-NO-LOCK' });
  const result = reconcileReleaseManagerHandoff(home, repoId);
  expect(result).toEqual({
    handedOff: false,
    reason: 'not_release_mode',
  });
  expect(readBotSessionRun(home, fbRun.run.runId)?.activeRequirementId).toBe('REQ-NO-LOCK');
});

test('returns already_active without re-handoff or leaking artifacts when release-manager is active', () => {
  seedProfiles();
  seedRequirements(repoId, ['REQ-ACTIVE-RM']);

  const fbRun = openBotSession(home, { botId: 'feature-builder', repoId });
  checkpointBotSessionTurn(home, {
    runId: fbRun.run.runId,
    summary: 'idle builder work before release lock',
    artifacts: { builderLeakCheck: 'must-stay-isolated' },
  });
  lockRelease(repoId, 'REQ-ACTIVE-RM');
  const existingRm = openBotSession(home, { botId: RELEASE_MANAGER, repoId, requirementId: 'REQ-ACTIVE-RM' });

  const result = reconcileReleaseManagerHandoff(home, repoId);
  expect(result).toEqual({
    handedOff: false,
    reason: 'already_active',
    targetRunId: existingRm.run.runId,
  });

  const persistedRm = readBotSessionRun(home, existingRm.run.runId);
  const rmArtifacts = Object.values(persistedRm?.phaseArtifacts ?? {}).flatMap((m) => Object.keys(m));
  expect(rmArtifacts).not.toContain('builderLeakCheck');
  expect(readBotSessionRun(home, fbRun.run.runId)?.status).toBe('active');
});

test('ignores idle unscoped non-builder runs and opens fresh release-manager session', () => {
  seedProfiles();
  seedRequirements(repoId, ['REQ-PLANNER-ISO']);

  const plannerIdle = openBotSession(home, { botId: 'planner', repoId });
  checkpointBotSessionTurn(home, {
    runId: plannerIdle.run.runId,
    summary: 'idle planner notes',
    artifacts: { plannerNote: 'must-not-handoff' },
  });
  lockRelease(repoId, 'REQ-PLANNER-ISO');

  const result = reconcileReleaseManagerHandoff(home, repoId);
  expect(result.handedOff).toBe(true);
  expect(result.reason).toBe('opened_fresh');
  expect(result.fromRunId).toBeUndefined();
  expect(result.targetRunId).toBeDefined();

  const managerRun = readBotSessionRun(home, result.targetRunId!);
  const rmArtifacts = Object.values(managerRun?.phaseArtifacts ?? {}).flatMap((m) => Object.keys(m));
  expect(rmArtifacts).not.toContain('plannerNote');
  expect(readBotSessionRun(home, plannerIdle.run.runId)?.status).toBe('active');
});

test('hands off release task run ahead of idle builder while ignoring unrelated requirement runs', () => {
  seedProfiles();
  seedRequirements(repoId, ['REQ-REL-TASK-MAIN', 'REQ-REL-TASK-SUB', 'REQ-REL-TASK-SIDE']);

  const sideRun = openBotSession(home, { botId: 'product-dev', repoId, requirementId: 'REQ-REL-TASK-SIDE' });
  checkpointBotSessionTurn(home, {
    runId: sideRun.run.runId,
    summary: 'side feature work',
    selectedRequirementId: 'REQ-REL-TASK-SIDE',
    artifacts: { sideLeak: 'must-not-copy' },
  });

  const idleBuilder = openBotSession(home, { botId: 'feature-builder', repoId });
  checkpointBotSessionTurn(home, {
    runId: idleBuilder.run.runId,
    summary: 'idle builder notes',
    artifacts: { idleNote: 'lower-priority' },
  });

  const taskRun = openBotSession(home, { botId: 'product-dev', repoId, requirementId: 'REQ-REL-TASK-SUB', newRun: true });
  checkpointBotSessionTurn(home, {
    runId: taskRun.run.runId,
    summary: 'release sub-task ready',
    selectedRequirementId: 'REQ-REL-TASK-SUB',
    artifacts: { subTaskArtifact: 'from-release-task' },
  });

  setBotRepoPolicy(home, {
    repoId,
    enforcementMode: 'advisory',
    releaseRequirementId: 'REQ-REL-TASK-MAIN',
    releaseTaskIds: ['REQ-REL-TASK-SUB'],
  });

  const result = reconcileReleaseManagerHandoff(home, repoId);
  expect(result.handedOff).toBe(true);
  expect(result.reason).toBe('handed_off');
  expect(result.fromRunId).toBe(taskRun.run.runId);
  expect(result.targetRunId).toBeDefined();

  const managerRun = readBotSessionRun(home, result.targetRunId!);
  expect(managerRun?.activeRequirementId).toBe('REQ-REL-TASK-MAIN');
  expect(managerRun?.handoffFromRunId).toBe(taskRun.run.runId);
  const rmPhaseMap = managerRun?.phaseArtifacts?.release_gate ?? {};
  expect(rmPhaseMap.subTaskArtifact).toBe('from-release-task');
  expect(rmPhaseMap.sideLeak).toBeUndefined();
  expect(rmPhaseMap.idleNote).toBeUndefined();

  // Different requirementId than scope.id keeps source task run locked to its sub-task.
  expect(readBotSessionRun(home, taskRun.run.runId)?.activeRequirementId).toBe('REQ-REL-TASK-SUB');
  expect(readBotSessionRun(home, sideRun.run.runId)?.activeRequirementId).toBe('REQ-REL-TASK-SIDE');
});

test('preserves matching source requirement lock when release-manager starts in readonly phase', () => {
  seedProfiles();
  upsertBotProfile(home, {
    botId: RELEASE_MANAGER,
    name: RELEASE_MANAGER,
    tier: 'specialist',
    parentBotId: 'planner',
    lifecycle: 'pinned',
    cadencePolicy: {
      schemaVersion: 2,
      phases: [{ id: 'freeze', title: 'freeze', objective: 'freeze scope', writePolicy: 'readonly' }],
    },
  });
  seedRequirements(repoId, ['REQ-RO-RM']);

  const matchingRun = openBotSession(home, { botId: 'feature-builder', repoId, requirementId: 'REQ-RO-RM' });
  checkpointBotSessionTurn(home, {
    runId: matchingRun.run.runId,
    summary: 'ready for readonly freeze review',
    selectedRequirementId: 'REQ-RO-RM',
    artifacts: { freezeBrief: 'candidate-v1' },
  });
  lockRelease(repoId, 'REQ-RO-RM');

  const result = reconcileReleaseManagerHandoff(home, repoId);
  expect(result.handedOff).toBe(true);
  expect(result.reason).toBe('handed_off');
  expect(result.fromRunId).toBe(matchingRun.run.runId);

  const managerRun = readBotSessionRun(home, result.targetRunId!);
  expect(managerRun?.activeRequirementId).toBe('REQ-RO-RM');
  expect(managerRun?.phaseArtifacts?.freeze?.freezeBrief).toBe('candidate-v1');
  expect(readBotSessionRun(home, matchingRun.run.runId)?.activeRequirementId).toBe('REQ-RO-RM');
});

test('hands off unbound active product-builder run artifacts on release_converge reconciliation', () => {
  seedProfiles();
  upsertBotProfile(home, {
    botId: 'product-builder',
    name: 'product-builder',
    tier: 'assistant',
    lifecycle: 'pinned',
    cadencePolicy: {
      schemaVersion: 2,
      phases: [{ id: 'implement_slice', title: 'implement', objective: 'build', writePolicy: 'open' }],
    },
  });
  seedRequirements(repoId, ['REQ-REL-BUILDER']);

  const builderRun = openBotSession(home, { botId: 'product-builder', repoId });
  checkpointBotSessionTurn(home, {
    runId: builderRun.run.runId,
    summary: 'completed pre-release slice with verified notes',
    artifacts: { builderHandoff: 'ready-for-release' },
  });
  lockRelease(repoId, 'REQ-REL-BUILDER');

  const result = reconcileReleaseManagerHandoff(home, repoId);
  expect(result.handedOff).toBe(true);
  expect(result.reason).toBe('handed_off');
  expect(result.fromRunId).toBe(builderRun.run.runId);
  expect(result.targetRunId).toBeDefined();

  const managerRun = readBotSessionRun(home, result.targetRunId!);
  expect(managerRun?.activeRequirementId).toBe('REQ-REL-BUILDER');
  expect(managerRun?.handoffFromRunId).toBe(builderRun.run.runId);
  expect(managerRun?.phaseArtifacts?.release_gate?.builderHandoff).toBe('ready-for-release');
});
