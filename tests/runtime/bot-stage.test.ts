import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeBotControlAction, resolveRepoBotGovernanceContext } from '../../adapters/mcp/runtime-gateway/bot-control';
import { openBotSession } from '../../src/runtime/bots/cadence-engine';
import { projectStagePolicy, resolveWorkflowMode } from '../../src/runtime/bots/stage';
import { evaluateBotWriteGuard } from '../../src/runtime/bots/write-guard';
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
  expect(ctx?.guidance).toContain('参考活跃计数 2/2');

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

test('reconcile_stage auto-transitions maintenance -> discovery and clears release lock', () => {
  upsertBotProfile(home, {
    botId: 'product-planner',
    name: 'product-planner',
    tier: 'assistant',
    cadencePolicy: {
      schemaVersion: 2,
      phases: [{ id: 'audit', title: 'audit', objective: 'plan', writePolicy: 'readonly' }],
    },
  });
  createRequirement(
    { controllerHome: home },
    { repoId, requirementId: 'REQ-M1', title: 'Release M1', status: 'active', outcomeStatement: 'ship', acceptanceCriteria: ['ok'] },
  );
  executeBotControlAction(home, 'set_repo_policy', {
    repo_id: repoId,
    enforcement_mode: 'advisory',
    default_bot_id: 'planner',
    release_requirement_id: 'REQ-M1',
    auto_transition: true,
  });
  reviseRequirementSemantic({ controllerHome: home }, 'REQ-M1', {
    expectedRevision: 1,
    status: 'done',
    remainingWork: [],
    acceptedEvidenceRefs: ['device:ok'],
  });

  const rec = executeBotControlAction(home, 'reconcile_stage', { repo_id: repoId });
  expect(rec.structuredContent).toMatchObject({
    transition: { transitioned: true, fromStage: 'maintenance', toStage: 'discovery' },
    policy: { stage: 'discovery', defaultBotId: 'product-planner' },
    handoff: { handedOff: false, reason: 'not_release_mode' },
  });
  expect(getBotRepoPolicy(home, repoId)?.releaseRequirementId).toBeUndefined();
});

test('reconcile_stage does not hand off unrelated active requirement artifacts to release-manager', () => {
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
  for (const id of ['REQ-TARGET', 'REQ-OTHER']) {
    createRequirement(
      { controllerHome: home },
      { repoId, requirementId: id, title: id, status: 'active', outcomeStatement: 'ship', acceptanceCriteria: ['ok'] },
    );
  }
  const unrelatedRun = openBotSession(home, { botId: 'product-dev', repoId, requirementId: 'REQ-OTHER' });
  executeBotControlAction(home, 'set_repo_policy', {
    repo_id: repoId,
    enforcement_mode: 'advisory',
    release_requirement_id: 'REQ-TARGET',
  });

  const rec = executeBotControlAction(home, 'reconcile_stage', { repo_id: repoId });
  expect(rec.structuredContent).toMatchObject({
    handoff: { handedOff: true, reason: 'opened_fresh' },
  });
  expect((rec.structuredContent as { handoff?: { fromRunId?: string } })?.handoff?.fromRunId).toBeUndefined();

  // Subsequent reconcile returns already_active without duplicating release-manager runs.
  const second = executeBotControlAction(home, 'reconcile_stage', { repo_id: repoId });
  expect(second.structuredContent).toMatchObject({
    handoff: { handedOff: false, reason: 'already_active' },
  });
  // Unrelated run stays attached to its own requirement.
  expect(unrelatedRun.run.activeRequirementId).toBe('REQ-OTHER');
});

test('directive exposes structured wipCapReached/activeRequirementCount and write guard warns without blocking', () => {
  upsertBotProfile(home, {
    botId: 'dev',
    name: 'dev',
    tier: 'specialist',
    parentBotId: 'planner',
    cadencePolicy: {
      schemaVersion: 2,
      phases: [{ id: 'impl', title: 'impl', objective: 'impl', writePolicy: 'open' }],
    },
  });
  createRequirement(
    { controllerHome: home },
    { repoId, requirementId: 'REQ-W1', title: 'W1', status: 'active', outcomeStatement: 'ok', acceptanceCriteria: ['ok'] },
  );
  executeBotControlAction(home, 'set_repo_policy', {
    repo_id: repoId,
    enforcement_mode: 'advisory',
    stage: 'beta_hardening',
    wip_cap: 2,
  });

  const openedBelow = openBotSession(home, { botId: 'dev', repoId, requirementId: 'REQ-W1' });
  expect(openedBelow.directive?.wipCap).toBe(2);
  expect(openedBelow.directive?.activeRequirementCount).toBe(1);
  expect(openedBelow.directive?.wipCapReached).toBe(false);
  const guardBelow = evaluateBotWriteGuard({
    controllerHome: home,
    botRunId: openedBelow.run.runId,
    repoId,
    targetPaths: ['src/runtime/bots/stage.ts'],
    isMutating: true,
    operation: 'direct_edit',
  });
  expect(guardBelow.allowed).toBe(true);
  expect(guardBelow.warnings.some((w) => w.includes('WIP_CAP_REACHED'))).toBe(false);

  createRequirement(
    { controllerHome: home },
    { repoId, requirementId: 'REQ-W2', title: 'W2', status: 'active', outcomeStatement: 'ok', acceptanceCriteria: ['ok'] },
  );
  const openedAtCap = openBotSession(home, { botId: 'dev', repoId, requirementId: 'REQ-W1' });
  expect(openedAtCap.directive?.activeRequirementCount).toBe(2);
  expect(openedAtCap.directive?.wipCapReached).toBe(true);
  const guardAtCap = evaluateBotWriteGuard({
    controllerHome: home,
    botRunId: openedAtCap.run.runId,
    repoId,
    targetPaths: ['src/runtime/bots/stage.ts'],
    isMutating: true,
    operation: 'direct_edit',
  });
  expect(guardAtCap.allowed).toBe(true);
  expect(guardAtCap.warnings.some((w) => w.includes('WIP_CAP_REACHED (beta_hardening): 2/2'))).toBe(true);
});

test('dual-loop build and harden stages map workflowMode and auto-transition build -> harden -> release_converge', () => {
  expect(resolveWorkflowMode('build')).toBe('build');
  expect(resolveWorkflowMode('discovery')).toBe('build');
  expect(resolveWorkflowMode('harden')).toBe('harden');
  expect(resolveWorkflowMode('beta_hardening')).toBe('harden');
  expect(resolveWorkflowMode('release_converge')).toBe('release_lock');
  expect(resolveWorkflowMode('maintenance')).toBe('release_lock');

  upsertBotProfile(home, {
    botId: 'product-builder',
    name: '产品建设闭环',
    tier: 'assistant',
    cadencePolicy: {
      schemaVersion: 2,
      phases: [
        { id: 'excavate_and_implement', title: '深挖与开发', objective: 'build', writePolicy: 'open', maxTurns: 10 },
        { id: 'verify_and_close', title: '验证与关单', objective: 'verify', writePolicy: 'open', maxTurns: 3 },
      ],
    },
  });
  upsertBotProfile(home, {
    botId: 'qa-hardener',
    name: '质量打磨闭环',
    tier: 'assistant',
    cadencePolicy: {
      schemaVersion: 2,
      phases: [
        { id: 'hunt_and_fix', title: '深挖缺陷与修复', objective: 'harden', writePolicy: 'open', maxTurns: 8 },
        { id: 'test_and_accept', title: '补测与验收', objective: 'accept', writePolicy: 'open', maxTurns: 4 },
      ],
    },
  });

  createRequirement(
    { controllerHome: home },
    { repoId, requirementId: 'REQ-DL-1', title: 'Core flow', status: 'active', outcomeStatement: 'ship', acceptanceCriteria: ['ok'] },
  );
  executeBotControlAction(home, 'set_repo_policy', {
    repo_id: repoId,
    enforcement_mode: 'advisory',
    default_bot_id: 'product-builder',
    stage: 'build',
    auto_transition: true,
  });

  const buildView = projectStagePolicy(home, repoId);
  expect(buildView?.stage).toBe('build');
  expect(buildView?.workflowMode).toBe('build');
  expect(buildView?.guidance).toContain('阶段[build]');
  expect(buildView?.transitionSuggestion).toBeNull();

  // Complete active build requirement -> suggest & auto-transition to harden (qa-hardener)
  reviseRequirementSemantic({ controllerHome: home }, 'REQ-DL-1', {
    expectedRevision: 1,
    status: 'done',
    remainingWork: [],
    acceptedEvidenceRefs: ['test:ok'],
  });
  const toHarden = executeBotControlAction(home, 'reconcile_stage', { repo_id: repoId });
  expect(toHarden.structuredContent).toMatchObject({
    transition: { transitioned: true, fromStage: 'build', toStage: 'harden' },
    policy: { stage: 'harden', defaultBotId: 'qa-hardener' },
  });
  expect(projectStagePolicy(home, repoId)?.guidance).toContain('阶段[harden]');
});

test('archived bot redirects to repoPolicy defaultBotId and blocks when no redirect target exists', () => {
  upsertBotProfile(home, {
    botId: 'feature-builder',
    name: 'Legacy Builder',
    tier: 'assistant',
    lifecycle: 'archived',
    cadencePolicy: {
      schemaVersion: 2,
      phases: [{ id: 'impl', title: 'Impl', objective: 'Do work', writePolicy: 'open' }],
    },
  });
  upsertBotProfile(home, {
    botId: 'product-builder',
    name: 'Canonical Builder',
    tier: 'assistant',
    lifecycle: 'pinned',
    cadencePolicy: {
      schemaVersion: 2,
      phases: [{ id: 'excavate_and_implement', title: 'Build', objective: 'Build loop', writePolicy: 'open' }],
    },
  });
  executeBotControlAction(home, 'set_repo_policy', {
    repo_id: repoId,
    enforcement_mode: 'strict',
    stage: 'build',
    default_bot_id: 'product-builder',
  });

  const redirected = openBotSession(home, {
    botId: 'feature-builder',
    repoId,
  });
  expect(redirected.run.botId).toBe('product-builder');
  expect(redirected.run.repoId).toBe(repoId);

  expect(() =>
    openBotSession(home, {
      botId: 'feature-builder',
    }),
  ).toThrow('BOT_PROFILE_ARCHIVED: feature-builder');
});

test('projectStagePolicy filters closed focusScopes and auto-anchors highest-priority planned requirement', () => {
  createRequirement(
    { controllerHome: home },
    { repoId, requirementId: 'REQ-OLD-DONE', title: 'Old done req', status: 'active', outcomeStatement: 'ok', acceptanceCriteria: ['ok'] },
  );
  reviseRequirementSemantic({ controllerHome: home }, 'REQ-OLD-DONE', {
    expectedRevision: 1,
    status: 'done',
    remainingWork: [],
    acceptedEvidenceRefs: ['test:ok'],
  });
  createRequirement(
    { controllerHome: home },
    { repoId, requirementId: 'REQ-PLAN-LOW', title: 'Low priority planned', status: 'planned', priority: 'low', outcomeStatement: 'ok', acceptanceCriteria: ['ok'] },
  );
  createRequirement(
    { controllerHome: home },
    { repoId, requirementId: 'REQ-PLAN-HIGH', title: 'High priority planned feature', status: 'planned', priority: 'high', outcomeStatement: 'ok', acceptanceCriteria: ['ok'] },
  );

  executeBotControlAction(home, 'set_repo_policy', {
    repo_id: repoId,
    enforcement_mode: 'strict',
    stage: 'build',
    focus_scopes: ['REQ-OLD-DONE', 'Features/Score/'],
    stage_directive: '继续推进 REQ-OLD-DONE 收尾',
  });

  const view = projectStagePolicy(home, repoId);
  expect(view?.focusScopes).toEqual(['Features/Score/']);
  expect(view?.staleFocusScopes).toEqual(['REQ-OLD-DONE']);
  expect(view?.stageDirective).toBeUndefined();
  expect(view?.nextPlannedRequirementId).toBe('REQ-PLAN-HIGH');
  expect(view?.guidance).toContain('已自动忽略已关单焦点：REQ-OLD-DONE');
  expect(view?.guidance).toContain('自动主干锚点：REQ-PLAN-HIGH「High priority planned feature」');
});

test('projectStagePolicy keeps stageDirective when it references at least one open requirement', () => {
  createRequirement(
    { controllerHome: home },
    { repoId, requirementId: 'REQ-DONE-REF', title: 'Done ref', status: 'active', outcomeStatement: 'ok', acceptanceCriteria: ['ok'] },
  );
  reviseRequirementSemantic({ controllerHome: home }, 'REQ-DONE-REF', {
    expectedRevision: 1,
    status: 'done',
    remainingWork: [],
    acceptedEvidenceRefs: ['test:ok'],
  });
  createRequirement(
    { controllerHome: home },
    { repoId, requirementId: 'REQ-OPEN-REF', title: 'Open v1.7 trunk', status: 'planned', priority: 'high', outcomeStatement: 'ok', acceptanceCriteria: ['ok'] },
  );

  executeBotControlAction(home, 'set_repo_policy', {
    repo_id: repoId,
    enforcement_mode: 'strict',
    stage: 'build',
    focus_scopes: ['REQ-OPEN-REF'],
    stage_directive: 'REQ-DONE-REF 已关单，切入 REQ-OPEN-REF 闭环。',
  });

  const view = projectStagePolicy(home, repoId);
  expect(view?.stageDirective).toBe('REQ-DONE-REF 已关单，切入 REQ-OPEN-REF 闭环。');
  expect(view?.staleFocusScopes).toBeUndefined();
  expect(view?.nextPlannedRequirementId).toBe('REQ-OPEN-REF');
  expect(view?.guidance).toContain('用户指令（最高优先级，由模型据此自主编排阶段与优先级）：REQ-DONE-REF 已关单，切入 REQ-OPEN-REF 闭环。');
});

test('reconcile_stage clears stale release stageDirective and prunes closed focusScopes on maintenance -> build exit', () => {
  upsertBotProfile(home, {
    botId: 'product-builder',
    name: 'Canonical Builder',
    tier: 'assistant',
    lifecycle: 'pinned',
    cadencePolicy: {
      schemaVersion: 2,
      phases: [{ id: 'build', title: 'Build', objective: 'Build', writePolicy: 'open' }],
    },
  });
  createRequirement(
    { controllerHome: home },
    { repoId, requirementId: 'REQ-REL-EXIT', title: 'Release exit', status: 'active', outcomeStatement: 'ship', acceptanceCriteria: ['ok'] },
  );
  createRequirement(
    { controllerHome: home },
    { repoId, requirementId: 'REQ-NEXT-FEAT', title: 'Next feat trunk', status: 'planned', priority: 'high', outcomeStatement: 'feat', acceptanceCriteria: ['ok'] },
  );
  executeBotControlAction(home, 'set_repo_policy', {
    repo_id: repoId,
    enforcement_mode: 'strict',
    stage: 'build',
    default_bot_id: 'product-builder',
    release_requirement_id: 'REQ-REL-EXIT',
    release_submit_policy: 'manual_only',
    auto_transition: true,
    focus_scopes: ['REQ-REL-EXIT', 'Features/Core/'],
    stage_directive: '本版发布冻结范围，仅收口 REQ-REL-EXIT',
  });
  reviseRequirementSemantic({ controllerHome: home }, 'REQ-REL-EXIT', {
    expectedRevision: 1,
    status: 'done',
    remainingWork: [],
    acceptedEvidenceRefs: ['device:ok'],
  });

  const rec = executeBotControlAction(home, 'reconcile_stage', { repo_id: repoId });
  expect(rec.structuredContent).toMatchObject({
    transition: { transitioned: true, fromStage: 'maintenance', toStage: 'build' },
  });
  const policy = getBotRepoPolicy(home, repoId);
  expect(policy?.stage).toBe('build');
  expect(policy?.releaseSubmitPolicy).toBe('manual_only');
  expect(policy?.stageDirective).toBeUndefined();
  expect(policy?.focusScopes).toEqual(['Features/Core/']);

  const afterView = projectStagePolicy(home, repoId);
  expect(afterView?.nextPlannedRequirementId).toBe('REQ-NEXT-FEAT');
  expect(afterView?.guidance).toContain('自动主干锚点：REQ-NEXT-FEAT「Next feat trunk」');
});

test('selectNextPlannedRequirement blocks on open cross-repo dependencies and unblocks once closed', () => {
  const otherRepoId = 'repo_stage_upstream';
  createRequirement(
    { controllerHome: home },
    {
      repoId: otherRepoId,
      requirementId: 'REQ-CROSS-DEP-OPEN',
      title: 'Upstream dep',
      status: 'active',
      outcomeStatement: 'upstream',
      acceptanceCriteria: ['ok'],
    },
  );
  createRequirement(
    { controllerHome: home },
    {
      repoId,
      requirementId: 'REQ-BLOCKED-CROSS',
      title: 'Blocked by cross-repo dep',
      status: 'planned',
      priority: 'urgent',
      dependsOnRequirementIds: ['REQ-CROSS-DEP-OPEN'],
      outcomeStatement: 'blocked',
      acceptanceCriteria: ['ok'],
    },
  );
  createRequirement(
    { controllerHome: home },
    {
      repoId,
      requirementId: 'REQ-UNBLOCKED-LOWER',
      title: 'Unblocked normal',
      status: 'planned',
      priority: 'normal',
      outcomeStatement: 'ready',
      acceptanceCriteria: ['ok'],
    },
  );
  executeBotControlAction(home, 'set_repo_policy', {
    repo_id: repoId,
    enforcement_mode: 'advisory',
    stage: 'build',
  });

  expect(projectStagePolicy(home, repoId)?.nextPlannedRequirementId).toBe('REQ-UNBLOCKED-LOWER');

  reviseRequirementSemantic({ controllerHome: home }, 'REQ-CROSS-DEP-OPEN', {
    expectedRevision: 1,
    status: 'done',
    remainingWork: [],
    acceptedEvidenceRefs: ['test:ok'],
  });

  expect(projectStagePolicy(home, repoId)?.nextPlannedRequirementId).toBe('REQ-BLOCKED-CROSS');
});

test('projectStagePolicy treats closed cross-repo requirements in focusScopes and stageDirective as stale', () => {
  const otherRepoId = 'repo_stage_cross_closed';
  createRequirement(
    { controllerHome: home },
    {
      repoId: otherRepoId,
      requirementId: 'REQ-CROSS-CLOSED-REF',
      title: 'Closed upstream ref',
      status: 'active',
      outcomeStatement: 'upstream',
      acceptanceCriteria: ['ok'],
    },
  );
  reviseRequirementSemantic({ controllerHome: home }, 'REQ-CROSS-CLOSED-REF', {
    expectedRevision: 1,
    status: 'done',
    remainingWork: [],
    acceptedEvidenceRefs: ['test:ok'],
  });
  createRequirement(
    { controllerHome: home },
    {
      repoId,
      requirementId: 'REQ-LOCAL-NEXT',
      title: 'Local next planned feature',
      status: 'planned',
      priority: 'high',
      outcomeStatement: 'next',
      acceptanceCriteria: ['ok'],
    },
  );

  executeBotControlAction(home, 'set_repo_policy', {
    repo_id: repoId,
    enforcement_mode: 'advisory',
    stage: 'build',
    focus_scopes: ['REQ-CROSS-CLOSED-REF', 'src/runtime/bots/'],
    stage_directive: '等待 REQ-CROSS-CLOSED-REF 完成后继续',
  });

  const view = projectStagePolicy(home, repoId);
  expect(view?.focusScopes).toEqual(['src/runtime/bots/']);
  expect(view?.staleFocusScopes).toEqual(['REQ-CROSS-CLOSED-REF']);
  expect(view?.stageDirective).toBeUndefined();
  expect(view?.nextPlannedRequirementId).toBe('REQ-LOCAL-NEXT');
  expect(view?.guidance).toContain('已自动忽略已关单焦点：REQ-CROSS-CLOSED-REF');
});

test('applyAutoStageTransition skips archived bot profiles and avoids archived defaultBotId fallback', () => {
  upsertBotProfile(home, {
    botId: 'product-builder',
    name: 'Canonical Builder',
    tier: 'assistant',
    lifecycle: 'pinned',
    cadencePolicy: {
      schemaVersion: 2,
      phases: [{ id: 'build', title: 'Build', objective: 'Build', writePolicy: 'open' }],
    },
  });
  upsertBotProfile(home, {
    botId: 'product-dev',
    name: 'Legacy Product Dev',
    tier: 'specialist',
    parentBotId: 'product-builder',
    lifecycle: 'archived',
    cadencePolicy: {
      schemaVersion: 2,
      phases: [{ id: 'impl', title: 'Impl', objective: 'Impl', writePolicy: 'open' }],
    },
  });
  createRequirement(
    { controllerHome: home },
    { repoId, requirementId: 'REQ-DISC-1', title: 'Disc 1', status: 'active', outcomeStatement: 'ok', acceptanceCriteria: ['ok'] },
  );
  createRequirement(
    { controllerHome: home },
    { repoId, requirementId: 'REQ-DISC-2', title: 'Disc 2', status: 'active', outcomeStatement: 'ok', acceptanceCriteria: ['ok'] },
  );

  executeBotControlAction(home, 'set_repo_policy', {
    repo_id: repoId,
    enforcement_mode: 'advisory',
    stage: 'discovery',
    default_bot_id: 'product-dev',
    auto_transition: true,
  });

  const rec = executeBotControlAction(home, 'reconcile_stage', { repo_id: repoId });
  expect(rec.structuredContent).toMatchObject({
    transition: { transitioned: true, fromStage: 'discovery', toStage: 'beta_hardening' },
  });
  expect(getBotRepoPolicy(home, repoId)?.defaultBotId).toBe('product-builder');
});

test('applyAutoStageTransition does not assign an archived release-manager when falling back', () => {
  upsertBotProfile(home, {
    botId: 'archived-parent',
    name: 'Archived Parent',
    tier: 'assistant',
    lifecycle: 'archived',
    cadencePolicy: {
      schemaVersion: 2,
      phases: [{ id: 'plan', title: 'Plan', objective: 'Plan', writePolicy: 'readonly' }],
    },
  });
  upsertBotProfile(home, {
    botId: 'release-manager',
    name: 'Archived Release Manager',
    tier: 'specialist',
    parentBotId: 'archived-parent',
    lifecycle: 'archived',
    cadencePolicy: {
      schemaVersion: 2,
      phases: [{ id: 'freeze', title: 'Freeze', objective: 'Freeze', writePolicy: 'readonly' }],
    },
  });
  createRequirement(
    { controllerHome: home },
    { repoId, requirementId: 'REQ-HARDEN-DONE', title: 'Harden done', status: 'active', outcomeStatement: 'ok', acceptanceCriteria: ['ok'] },
  );
  reviseRequirementSemantic({ controllerHome: home }, 'REQ-HARDEN-DONE', {
    expectedRevision: 1,
    status: 'done',
    remainingWork: [],
    acceptedEvidenceRefs: ['test:ok'],
  });

  executeBotControlAction(home, 'set_repo_policy', {
    repo_id: repoId,
    enforcement_mode: 'advisory',
    stage: 'harden',
    default_bot_id: 'release-manager',
    auto_transition: true,
  });

  const rec = executeBotControlAction(home, 'reconcile_stage', { repo_id: repoId });
  expect(rec.structuredContent).toMatchObject({
    transition: { transitioned: true, fromStage: 'harden', toStage: 'release_converge' },
  });
  // No active candidate exists; targetDefaultBotId is undefined so no stale run retirement runs against an archived owner.
  expect(rec.structuredContent).toMatchObject({
    transition: { closedRunIds: [] },
  });
});


test('release_converge tracks consecutive clean bug-hunt rounds and resets on bug_fixed', () => {
  const { computeReleaseAuditStreak } = require('../../src/runtime/bots/stage');
  const mk = (ts: string, turn: number, verdict: string) => ({
    turns: [{ recordedAt: ts, turnNumber: turn, artifacts: { releaseAuditVerdict: verdict } }],
  });

  expect(computeReleaseAuditStreak([])).toEqual({
    cleanAuditStreak: 0,
    targetRounds: 3,
    readyToPackage: false,
  });

  const mixed = [
    mk('2026-12-29T10:00:00Z', 1, 'clean'),
    mk('2026-12-29T10:05:00Z', 2, 'trivial_only'),
    mk('2026-12-29T10:10:00Z', 3, 'bug_fixed'),
    mk('2026-12-29T10:15:00Z', 4, 'clean'),
  ];
  expect(computeReleaseAuditStreak(mixed)).toEqual({
    cleanAuditStreak: 1,
    targetRounds: 3,
    readyToPackage: false,
  });

  const ready = [
    ...mixed,
    mk('2026-12-29T10:20:00Z', 5, 'trivial_only'),
    mk('2026-12-29T10:25:00Z', 6, 'clean'),
  ];
  expect(computeReleaseAuditStreak(ready)).toEqual({
    cleanAuditStreak: 3,
    targetRounds: 3,
    readyToPackage: true,
  });
});
