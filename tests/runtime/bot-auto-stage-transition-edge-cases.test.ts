import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { completeBotSessionRun, openBotSession } from '../../src/runtime/bots/cadence-engine';
import { applyAutoStageTransition, projectStagePolicy } from '../../src/runtime/bots/stage';
import {
  getBotRepoPolicy,
  readBotSessionRun,
  setBotRepoPolicy,
  upsertBotProfile,
  writeBotSessionRun,
} from '../../src/runtime/bots/store';
import { createRequirement, reviseRequirementSemantic } from '../../src/runtime/control-plane/persistence/requirement-store';

let home: string;
const repoA = 'repo_auto_stage_edge_a';
const repoB = 'repo_auto_stage_edge_b';

function registerBasicBot(botId: string, tier: 'assistant' | 'specialist' = 'assistant', parentBotId?: string) {
  upsertBotProfile(home, {
    botId,
    name: botId,
    tier,
    ...(parentBotId ? { parentBotId } : {}),
    cadencePolicy: {
      schemaVersion: 2,
      phases: [{ id: 'work', title: 'work', objective: 'work', writePolicy: 'open' }],
    },
  });
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'forge-auto-stage-edge-'));
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

test('completeBotSessionRun skips auto-transition when autoTransition is disabled or run has no repoId', () => {
  registerBasicBot('product-dev');
  registerBasicBot('release-manager', 'specialist', 'product-dev');
  createRequirement(
    { controllerHome: home },
    {
      repoId: repoA,
      requirementId: 'REQ-AUTO-OFF-1',
      title: 'Done Req',
      status: 'active',
      outcomeStatement: 'ok',
      acceptanceCriteria: ['ok'],
    },
  );
  reviseRequirementSemantic({ controllerHome: home }, 'REQ-AUTO-OFF-1', {
    expectedRevision: 1,
    status: 'done',
    remainingWork: [],
    acceptedEvidenceRefs: ['check:ok'],
  });
  setBotRepoPolicy(home, {
    repoId: repoA,
    enforcementMode: 'strict',
    stage: 'beta_hardening',
    defaultBotId: 'product-dev',
    autoTransition: false,
  });

  // Suggestion exists even though autoTransition is false.
  expect(projectStagePolicy(home, repoA)?.transitionSuggestion?.targetStage).toBe('release_converge');

  const repoRun = openBotSession(home, {
    botId: 'product-dev',
    repoId: repoA,
    runId: 'auto-off-repo-run',
  }).run;
  const repoRes = completeBotSessionRun(home, {
    runId: repoRun.runId,
    outcome: 'clean',
    summary: 'Done with autoTransition disabled.',
  });
  expect(repoRes.completed).toBe(true);
  expect(repoRes.stageTransition).toBeUndefined();
  expect(getBotRepoPolicy(home, repoA)?.stage).toBe('beta_hardening');
  expect(getBotRepoPolicy(home, repoA)?.defaultBotId).toBe('product-dev');

  // Unscoped run (no repoId) completes cleanly without touching any repo policy.
  const globalRun = openBotSession(home, {
    botId: 'product-dev',
    runId: 'auto-off-global-run',
    newRun: true,
  }).run;
  const globalRes = completeBotSessionRun(home, {
    runId: globalRun.runId,
    outcome: 'clean',
    summary: 'Global run without repoId.',
  });
  expect(globalRes.completed).toBe(true);
  expect(globalRes.stageTransition).toBeUndefined();
  expect(getBotRepoPolicy(home, repoA)?.stage).toBe('beta_hardening');
});

test('completeBotSessionRun retires stale non-target runs in same repo while keeping target default bot and other repo runs active', () => {
  registerBasicBot('product-dev');
  registerBasicBot('product-planner');
  registerBasicBot('release-manager', 'specialist', 'product-dev');
  createRequirement(
    { controllerHome: home },
    {
      repoId: repoA,
      requirementId: 'REQ-RETIRE-1',
      title: 'Final Req',
      status: 'active',
      outcomeStatement: 'ok',
      acceptanceCriteria: ['ok'],
    },
  );
  setBotRepoPolicy(home, {
    repoId: repoA,
    enforcementMode: 'strict',
    stage: 'beta_hardening',
    defaultBotId: 'product-dev',
    autoTransition: true,
  });

  const finishingRun = openBotSession(home, {
    botId: 'product-dev',
    repoId: repoA,
    runId: 'retire-finishing-dev',
  }).run;
  const stalePlannerRun = openBotSession(home, {
    botId: 'product-planner',
    repoId: repoA,
    runId: 'retire-stale-planner',
  }).run;
  const nowIso = new Date().toISOString();
  const targetReleaseRun = writeBotSessionRun(home, {
    ...finishingRun,
    runId: 'retire-keep-release-manager',
    botId: 'release-manager',
    repoId: repoA,
    status: 'active',
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  const otherRepoRun = openBotSession(home, {
    botId: 'product-planner',
    repoId: repoB,
    runId: 'retire-keep-other-repo',
  }).run;

  reviseRequirementSemantic({ controllerHome: home }, 'REQ-RETIRE-1', {
    expectedRevision: 1,
    status: 'done',
    remainingWork: [],
    acceptedEvidenceRefs: ['check:ok'],
  });

  const res = completeBotSessionRun(home, {
    runId: finishingRun.runId,
    outcome: 'clean',
    summary: 'Finish final beta_hardening req.',
  });
  expect(res.completed).toBe(true);
  expect(res.stageTransition?.transitioned).toBe(true);
  expect(res.stageTransition?.fromStage).toBe('beta_hardening');
  expect(res.stageTransition?.toStage).toBe('release_converge');
  expect(res.stageTransition?.closedRunIds).toEqual([stalePlannerRun.runId]);

  const retiredPlanner = readBotSessionRun(home, stalePlannerRun.runId);
  expect(retiredPlanner?.status).toBe('completed');
  expect(retiredPlanner?.outcome).toBe('clean');
  expect(retiredPlanner?.completionSummary).toContain('beta_hardening -> release_converge');

  expect(readBotSessionRun(home, targetReleaseRun.runId)?.status).toBe('active');
  expect(readBotSessionRun(home, otherRepoRun.runId)?.status).toBe('active');
});

test('applyAutoStageTransition preserves policy.defaultBotId when target bot profile is not registered', () => {
  registerBasicBot('custom-dev');
  registerBasicBot('stale-helper');
  createRequirement(
    { controllerHome: home },
    {
      repoId: repoA,
      requirementId: 'REQ-MISSING-BOT-1',
      title: 'Missing target bot test',
      status: 'active',
      outcomeStatement: 'ok',
      acceptanceCriteria: ['ok'],
    },
  );
  setBotRepoPolicy(home, {
    repoId: repoA,
    enforcementMode: 'strict',
    stage: 'beta_hardening',
    defaultBotId: 'custom-dev',
    autoTransition: true,
  });

  const keepRun = openBotSession(home, {
    botId: 'custom-dev',
    repoId: repoA,
    runId: 'missing-bot-keep-default',
  }).run;
  const retireRun = openBotSession(home, {
    botId: 'stale-helper',
    repoId: repoA,
    runId: 'missing-bot-retire-helper',
  }).run;

  reviseRequirementSemantic({ controllerHome: home }, 'REQ-MISSING-BOT-1', {
    expectedRevision: 1,
    status: 'done',
    remainingWork: [],
    acceptedEvidenceRefs: ['check:ok'],
  });

  const transition = applyAutoStageTransition(home, repoA);
  expect(transition.transitioned).toBe(true);
  expect(transition.toStage).toBe('release_converge');
  expect(transition.closedRunIds).toEqual([retireRun.runId]);
  expect(getBotRepoPolicy(home, repoA)?.defaultBotId).toBe('custom-dev');
  expect(readBotSessionRun(home, keepRun.runId)?.status).toBe('active');
  expect(readBotSessionRun(home, retireRun.runId)?.status).toBe('completed');
});

test('completeBotSessionRun transitions discovery -> beta_hardening only once active requirement count reaches 2', () => {
  registerBasicBot('product-planner');
  registerBasicBot('product-dev');
  setBotRepoPolicy(home, {
    repoId: repoA,
    enforcementMode: 'strict',
    stage: 'discovery',
    defaultBotId: 'product-planner',
    autoTransition: true,
  });

  createRequirement(
    { controllerHome: home },
    {
      repoId: repoA,
      requirementId: 'REQ-DISC-1',
      title: 'Discovery Req 1',
      status: 'active',
      outcomeStatement: 'ok',
      acceptanceCriteria: ['ok'],
    },
  );
  const run1 = openBotSession(home, {
    botId: 'product-planner',
    repoId: repoA,
    runId: 'disc-run-one-req',
  }).run;
  const res1 = completeBotSessionRun(home, {
    runId: run1.runId,
    outcome: 'clean',
    summary: 'Still only 1 active req.',
  });
  expect(res1.completed).toBe(true);
  expect(res1.stageTransition).toBeUndefined();
  expect(getBotRepoPolicy(home, repoA)?.stage).toBe('discovery');

  createRequirement(
    { controllerHome: home },
    {
      repoId: repoA,
      requirementId: 'REQ-DISC-2',
      title: 'Discovery Req 2',
      status: 'active',
      outcomeStatement: 'ok',
      acceptanceCriteria: ['ok'],
    },
  );
  const run2 = openBotSession(home, {
    botId: 'product-planner',
    repoId: repoA,
    runId: 'disc-run-two-reqs',
    newRun: true,
  }).run;
  const res2 = completeBotSessionRun(home, {
    runId: run2.runId,
    outcome: 'clean',
    summary: 'Now 2 active reqs.',
  });
  expect(res2.completed).toBe(true);
  expect(res2.stageTransition?.transitioned).toBe(true);
  expect(res2.stageTransition?.fromStage).toBe('discovery');
  expect(res2.stageTransition?.toStage).toBe('beta_hardening');
  expect(getBotRepoPolicy(home, repoA)?.stage).toBe('beta_hardening');
  expect(getBotRepoPolicy(home, repoA)?.defaultBotId).toBe('product-dev');
});

test('applyAutoStageTransition preserves concurrent readonly-auditor runs while retiring stage owner runs', () => {
  upsertBotProfile(home, {
    botId: 'mocha',
    name: 'Mocha',
    tier: 'assistant',
  });
  upsertBotProfile(home, {
    botId: 'product-planner',
    name: 'Planner',
    tier: 'specialist',
    parentBotId: 'mocha',
    metadata: { collaborationRole: 'planner' },
  });
  upsertBotProfile(home, {
    botId: 'product-dev',
    name: 'Dev',
    tier: 'specialist',
    parentBotId: 'mocha',
    metadata: { collaborationRole: 'fullstack-solo' },
  });
  upsertBotProfile(home, {
    botId: 'bug-hunter',
    name: 'Bug Hunter',
    tier: 'specialist',
    parentBotId: 'mocha',
    metadata: { collaborationRole: 'readonly-auditor' },
  });
  setBotRepoPolicy(home, {
    repoId: repoA,
    enforcementMode: 'advisory',
    stage: 'discovery',
    autoTransition: true,
    defaultBotId: 'product-planner',
  });
  createRequirement(
    { controllerHome: home },
    {
      repoId: repoA,
      requirementId: 'REQ-AUDIT-KEEP-1',
      title: 'Keep Auditor 1',
      status: 'active',
      outcomeStatement: 'ok',
      acceptanceCriteria: ['ok'],
    },
  );
  createRequirement(
    { controllerHome: home },
    {
      repoId: repoA,
      requirementId: 'REQ-AUDIT-KEEP-2',
      title: 'Keep Auditor 2',
      status: 'active',
      outcomeStatement: 'ok',
      acceptanceCriteria: ['ok'],
    },
  );
  const plannerRun = openBotSession(home, {
    botId: 'product-planner',
    repoId: repoA,
    runId: 'planner-retire-on-shift',
  }).run;
  const auditorRun = openBotSession(home, {
    botId: 'bug-hunter',
    repoId: repoA,
    runId: 'auditor-stay-active',
  }).run;

  const res = applyAutoStageTransition(home, repoA);
  expect(res.transitioned).toBe(true);
  expect(res.toStage).toBe('beta_hardening');
  expect(res.closedRunIds).toEqual([plannerRun.runId]);
  expect(readBotSessionRun(home, plannerRun.runId)?.status).toBe('completed');
  expect(readBotSessionRun(home, auditorRun.runId)?.status).toBe('active');
});

test('applyAutoStageTransition retires unbound or release-bound same-bot runs when leaving maintenance', () => {
  upsertBotProfile(home, {
    botId: 'product-builder',
    name: 'Product Builder',
    tier: 'assistant',
  });
  upsertBotProfile(home, {
    botId: 'release-manager',
    name: 'Release Manager',
    tier: 'specialist',
    parentBotId: 'product-builder',
    metadata: { releaseWorkflow: true },
  });
  createRequirement(
    { controllerHome: home },
    {
      repoId: repoA,
      requirementId: 'REQ-REL-DONE-1',
      title: 'Release 1.5',
      status: 'active',
      outcomeStatement: 'shipped',
      acceptanceCriteria: ['shipped'],
    },
  );
  reviseRequirementSemantic({ controllerHome: home }, 'REQ-REL-DONE-1', {
    expectedRevision: 1,
    status: 'done',
    remainingWork: [],
    acceptedEvidenceRefs: ['commit:ok'],
  });
  setBotRepoPolicy(home, {
    repoId: repoA,
    enforcementMode: 'strict',
    stage: 'build',
    autoTransition: true,
    defaultBotId: 'product-builder',
    releaseRequirementId: 'REQ-REL-DONE-1',
  });
  const unboundRun = openBotSession(home, {
    botId: 'product-builder',
    repoId: repoA,
    runId: 'pb-unbound-stale',
  }).run;

  const res = applyAutoStageTransition(home, repoA);
  expect(res.transitioned).toBe(true);
  expect(res.fromStage).toBe('maintenance');
  expect(res.toStage).toBe('build');
  expect(res.closedRunIds).toContain(unboundRun.runId);
  expect(readBotSessionRun(home, unboundRun.runId)?.status).toBe('completed');
  expect(getBotRepoPolicy(home, repoA)?.releaseRequirementId).toBeUndefined();
});
