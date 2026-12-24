import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeBotControlAction, resolveRepoBotGovernanceContext } from '../../adapters/mcp/runtime-gateway/bot-control';
import { openBotSession } from '../../src/runtime/bots/cadence-engine';
import { projectStagePolicy } from '../../src/runtime/bots/stage';
import { getBotRepoPolicy, upsertBotProfile } from '../../src/runtime/bots/store';
import { createRequirement, reviseRequirementSemantic } from '../../src/runtime/control-plane/persistence/requirement-store';

let home: string;
const repoId = 'repo_stage_test';

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'forge-stage-'));
  upsertBotProfile(home, {
    botId: 'planner',
    name: 'planner',
    tier: 'assistant',
    cadencePolicy: {
      schemaVersion: 2,
      phases: [{ id: 'audit', title: 'audit', objective: 'base objective', writePolicy: 'readonly' }],
    },
  });
});

afterEach(() => rmSync(home, { recursive: true, force: true }));

test('discovery stage guides product design and suggests beta_hardening when >=2 active requirements exist', () => {
  const res = executeBotControlAction(home, 'set_repo_policy', {
    repo_id: repoId,
    enforcement_mode: 'advisory',
    default_bot_id: 'planner',
    stage: 'discovery',
    stage_directive: '重点走查提版后核心体验',
  });
  expect(res.structuredContent).toMatchObject({
    supportsStage: true,
    stagePolicy: {
      stage: 'discovery',
      activeRequirementCount: 0,
      transitionSuggestion: null,
    },
  });

  const opened = openBotSession(home, { botId: 'planner', repoId });
  expect(opened.directive?.projectStage).toBe('discovery');
  expect(opened.directive?.objective).toContain('阶段[discovery]');
  expect(opened.directive?.objective).toContain('严禁在无需求的情况下机械拆分文件');
  expect(opened.directive?.objective).toContain('重点走查提版后核心体验');

  for (const id of ['REQ-S1', 'REQ-S2']) {
    createRequirement(
      { controllerHome: home },
      { repoId, requirementId: id, title: id, status: 'active', outcomeStatement: 'test', acceptanceCriteria: ['ok'] },
    );
  }
  const view = projectStagePolicy(home, repoId);
  expect(view?.activeRequirementCount).toBe(2);
  expect(view?.transitionSuggestion?.targetStage).toBe('beta_hardening');
});

test('beta_hardening enforces focusScopes and wipCap advisory guidance', () => {
  for (const id of ['REQ-B1', 'REQ-B2']) {
    createRequirement(
      { controllerHome: home },
      { repoId, requirementId: id, title: id, status: 'active', outcomeStatement: 'test', acceptanceCriteria: ['ok'] },
    );
  }
  executeBotControlAction(home, 'set_repo_policy', {
    repo_id: repoId,
    enforcement_mode: 'advisory',
    stage: 'beta_hardening',
    focus_scopes: ['Features/Score/', 'Features/Score/', '  Audio/  '],
    wip_cap: 2,
  });

  const policy = getBotRepoPolicy(home, repoId);
  expect(policy?.stage).toBe('beta_hardening');
  expect(policy?.focusScopes).toEqual(['Features/Score/', 'Audio/']);
  expect(policy?.wipCap).toBe(2);

  const ctx = resolveRepoBotGovernanceContext(home, repoId);
  expect(ctx?.guidance).toContain('Features/Score/, Audio/');
  expect(ctx?.guidance).toContain('2/2 已达上限');

  // Clear stage fields with null
  executeBotControlAction(home, 'set_repo_policy', {
    repo_id: repoId,
    enforcement_mode: 'advisory',
    stage: null,
    focus_scopes: null,
    wip_cap: null,
    stage_directive: null,
  });
  const cleared = getBotRepoPolicy(home, repoId);
  expect(cleared?.stage).toBeUndefined();
  expect(cleared?.focusScopes).toBeUndefined();
  expect(cleared?.wipCap).toBeUndefined();
  expect(projectStagePolicy(home, repoId)).toBeUndefined();
});

test('release lock maps to release_converge and auto-demotes to maintenance suggesting discovery when done', () => {
  createRequirement(
    { controllerHome: home },
    { repoId, requirementId: 'REQ-REL', title: 'Release', status: 'active', outcomeStatement: 'ship', acceptanceCriteria: ['verified'] },
  );
  executeBotControlAction(home, 'set_repo_policy', {
    repo_id: repoId,
    enforcement_mode: 'advisory',
    release_requirement_id: 'REQ-REL',
  });

  expect(projectStagePolicy(home, repoId)?.stage).toBe('release_converge');
  reviseRequirementSemantic({ controllerHome: home }, 'REQ-REL', {
    expectedRevision: 1,
    status: 'done',
    remainingWork: [],
    acceptedEvidenceRefs: ['device:ok'],
  });

  const view = projectStagePolicy(home, repoId);
  expect(view?.stage).toBe('maintenance');
  expect(view?.transitionSuggestion?.targetStage).toBe('discovery');
});

test('reconcile_stage auto-transitions discovery -> beta_hardening and supports tiered releaseSubmitPolicy + release-manager handoff', () => {
  upsertBotProfile(home, {
    botId: 'product-dev',
    name: 'product-dev',
    tier: 'specialist',
    parentBotId: 'planner',
    cadencePolicy: {
      schemaVersion: 2,
      phases: [{ id: 'core_implementation', title: 'impl', objective: 'impl', writePolicy: 'open' }],
    },
  });
  for (const id of ['REQ-A1', 'REQ-A2']) {
    createRequirement(
      { controllerHome: home },
      { repoId, requirementId: id, title: id, status: 'active', outcomeStatement: 'ship', acceptanceCriteria: ['ok'] },
    );
  }
  executeBotControlAction(home, 'set_repo_policy', {
    repo_id: repoId,
    enforcement_mode: 'advisory',
    default_bot_id: 'planner',
    stage: 'discovery',
    auto_transition: true,
    release_submit_policy: 'auto_submit_patch',
  });

  const rec = executeBotControlAction(home, 'reconcile_stage', { repo_id: repoId });
  expect(rec.structuredContent).toMatchObject({
    transition: { transitioned: true, fromStage: 'discovery', toStage: 'beta_hardening' },
    policy: { stage: 'beta_hardening', autoTransition: true, releaseSubmitPolicy: 'auto_submit_patch', defaultBotId: 'product-dev' },
  });

  const devRun = openBotSession(home, { botId: 'product-dev', repoId, requirementId: 'REQ-A1' });
  executeBotControlAction(home, 'set_repo_policy', {
    repo_id: repoId,
    enforcement_mode: 'advisory',
    release_requirement_id: 'REQ-A1',
    release_submit_policy: 'auto_submit_patch',
  });
  const relRec = executeBotControlAction(home, 'reconcile_stage', { repo_id: repoId });
  expect(relRec.structuredContent).toMatchObject({
    release: { id: 'REQ-A1', submitPolicy: 'auto_submit_patch' },
    handoff: { handedOff: true, reason: 'handed_off', fromRunId: devRun.run.runId },
  });
  expect((relRec.structuredContent as { release?: { guidance?: string } })?.release?.guidance).toContain('自动上传 TestFlight 并提交 App Store 审核');
});
