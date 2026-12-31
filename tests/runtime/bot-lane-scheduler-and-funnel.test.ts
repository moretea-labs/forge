import {
  applyAutoStageTransition,
  DEFAULT_IDLE_UNBOUND_RUN_TTL_MS,
  retireIdleUnboundRuns,
  retireStaleRunsForStagePolicy,
} from '../../src/runtime/bots/stage';
import {
  resetAutonomousReconcileThrottleForTests,
  resolveLaneForAssignment,
} from '../../src/runtime/autopilot/executor-dispatch-lanes';
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseDarwinAvailableMemoryBytes } from '../../src/runtime/bots/lane-scheduler';
import { ForgeExecutorDispatcher } from '../../src/runtime/autopilot/executor-dispatch';
import {
  buildOrchestrationSnapshot,
  completeBotSessionRun,
  openBotSession,
  projectStagePolicy,
  recordJourneyCoverageAudit,
  resolveNextBotLaneDispatch,
  setBotRepoPolicy,
  upsertBotProfile,
} from '../../src/runtime/bots';
import {
  createRequirement,
  readRequirement,
  reviseRequirementSemantic,
} from '../../src/runtime/control-plane/persistence/requirement-store';
import {
  syncBotClosedRequirementsToAuthority,
  syncBotDiscoveredIssuesToAuthority,
} from '../../adapters/mcp/runtime-gateway/bot-requirement-closure';

const tempDirs: string[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-bot-lane-funnel-'));
  tempDirs.push(dir);
  return dir;
}

function seedStandardBots(home: string, repoId: string): void {
  upsertBotProfile(home, {
    botId: 'mocha',
    name: 'Assistant',
    tier: 'assistant',
    lifecycle: 'pinned',
    defaultRepoId: repoId,
  });
  upsertBotProfile(home, {
    botId: 'product-discoverer',
    name: 'Product Discoverer',
    tier: 'specialist',
    parentBotId: 'mocha',
    lifecycle: 'pinned',
    defaultRepoId: repoId,
    cadencePolicy: {
      schemaVersion: 2,
      phases: [
        {
          id: 'live_persona_walkthrough',
          title: 'Discover',
          objective: 'Discover',
          writePolicy: 'readonly',
          maxTurns: 3,
        },
      ],
    },
  });
  upsertBotProfile(home, {
    botId: 'product-planner',
    name: 'Product Planner',
    tier: 'specialist',
    parentBotId: 'mocha',
    lifecycle: 'pinned',
    defaultRepoId: repoId,
    cadencePolicy: {
      schemaVersion: 2,
      phases: [{ id: 'requirement_audit', title: 'Triage', objective: 'Triage', writePolicy: 'readonly', maxTurns: 2 }],
    },
  });
  upsertBotProfile(home, {
    botId: 'product-builder',
    name: 'Product Builder',
    tier: 'assistant',
    lifecycle: 'pinned',
    defaultRepoId: repoId,
    cadencePolicy: {
      schemaVersion: 2,
      phases: [
        { id: 'implement_slice', title: 'Implement', objective: 'Implement', writePolicy: 'open', maxTurns: 10 },
        { id: 'product_ux_excavate', title: 'Excavate', objective: 'Excavate', writePolicy: 'readonly', maxTurns: 2 },
      ],
    },
  });
  upsertBotProfile(home, {
    botId: 'qa-hardener',
    name: 'QA Hardener',
    tier: 'assistant',
    lifecycle: 'pinned',
    defaultRepoId: repoId,
    cadencePolicy: {
      schemaVersion: 2,
      phases: [{ id: 'test_and_accept', title: 'Verify', objective: 'Verify', writePolicy: 'open', maxTurns: 4 }],
    },
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Bot funnel governance, coverage map, and resource-aware lane scheduler', () => {
  it('never throttles user requirements even when bot_discovery hits discoveryBacklogCap, and routes user inbox to global triage first', () => {
    const home = makeTempHome();
    const repoId = 'repo_test_app';
    seedStandardBots(home, repoId);
    setBotRepoPolicy(home, {
      repoId,
      enforcementMode: 'strict',
      stage: 'build',
      defaultBotId: 'product-builder',
      wipCap: 3,
      discoveryBacklogCap: 2,
      journeyCoverage: [
        { journey: 'onboarding', label: '首次上手体验' },
        { journey: 'core_editor', label: '核心编辑主链路' },
      ],
    });

    // Fill bot_discovery backlog to cap (2)
    createRequirement(
      { controllerHome: home },
      {
        requirementId: 'REQ-BOT-1',
        repoId,
        origin: 'bot_discovery',
        triageStage: 'inbox',
        journeyTag: 'onboarding',
        title: 'Bot clue 1',
        outcomeStatement: 'Cluster clue 1',
      },
    );
    createRequirement(
      { controllerHome: home },
      {
        requirementId: 'REQ-BOT-2',
        repoId,
        origin: 'bot_discovery',
        triageStage: 'ready',
        journeyTag: 'onboarding',
        title: 'Bot ready 2',
        outcomeStatement: 'Ready slice 2',
      },
    );

    // User submits a brand new requirement into inbox -> must NOT be blocked and must score P0 triage
    createRequirement(
      { controllerHome: home },
      {
        requirementId: 'REQ-USER-NEW',
        repoId,
        origin: 'user',
        triageStage: 'inbox',
        title: 'User priority feature',
        outcomeStatement: 'Ship user requested workflow',
      },
    );

    const stage = projectStagePolicy(home, repoId);
    expect(stage?.discoveryBackpressureActive).toBe(true);
    expect(stage?.botDiscoveryOpenCount).toBe(2);
    expect(stage?.userInboxCount).toBe(1);
    expect(stage?.readyCount).toBe(1);
    expect(stage?.nextPlannedRequirementId).toBe('REQ-BOT-2'); // inbox items never leak into executable selection

    const decision = resolveNextBotLaneDispatch(home, repoId, 'TestApp', {
      hostPressure: { heavyLocalBusy: false, writePressureHigh: false },
    });
    expect(decision?.lane).toBe('triage');
    expect(decision?.botId).toBe('product-planner');
    expect(decision?.targetRequirementId).toBe('REQ-USER-NEW');
    expect(decision?.score).toBe(100);
  });

  it('rotates anti-local-bias journey coverage map after each discovery audit', () => {
    const home = makeTempHome();
    const repoId = 'repo_cov';
    seedStandardBots(home, repoId);
    setBotRepoPolicy(home, {
      repoId,
      enforcementMode: 'strict',
      stage: 'build',
      defaultBotId: 'product-builder',
      journeyCoverage: [
        { journey: 'onboarding', label: '引导' },
        { journey: 'sync_recovery', label: '云同步与冲突恢复' },
      ],
    });

    // Empty pipeline -> picks discoverer with first never-audited journey
    const d1 = resolveNextBotLaneDispatch(home, repoId, 'CovApp', {
      hostPressure: { heavyLocalBusy: false, writePressureHigh: false },
    });
    expect(d1?.lane).toBe('discover');
    expect(d1?.botId).toBe('product-discoverer');
    expect(d1?.journeyTag).toContain('onboarding');

    recordJourneyCoverageAudit(home, repoId, 'onboarding', new Date('2026-12-28T10:00:00Z'));

    const d2 = resolveNextBotLaneDispatch(home, repoId, 'CovApp', {
      hostPressure: { heavyLocalBusy: false, writePressureHigh: false },
    });
    expect(d2?.lane).toBe('discover');
    expect(d2?.journeyTag).toContain('sync_recovery');
  });

  it('decouples verification and steals work to zero_build_readonly under host pressure', () => {
    const home = makeTempHome();
    const repoId = 'repo_verify';
    seedStandardBots(home, repoId);
    setBotRepoPolicy(home, {
      repoId,
      enforcementMode: 'strict',
      stage: 'build',
      defaultBotId: 'product-builder',
      journeyCoverage: [{ journey: 'export_pipeline', label: '导出与分享' }],
    });

    const req = createRequirement(
      { controllerHome: home },
      {
        requirementId: 'REQ-SLICE-1',
        repoId,
        origin: 'user',
        triageStage: 'ready',
        status: 'active',
        title: 'Export redesign',
        outcomeStatement: 'Deliver full export pipeline',
        acceptanceCriteria: ['End-to-end export verified'],
      },
    );
    reviseRequirementSemantic({ controllerHome: home }, req.requirementId, {
      expectedRevision: 1,
      verificationState: 'awaiting_verification',
    });

    // Host free -> dispatches independent Tier-2 verification (qa-hardener)
    const verifyDecision = resolveNextBotLaneDispatch(home, repoId, 'VerifyApp', {
      hostPressure: { heavyLocalBusy: false, writePressureHigh: false },
    });
    expect(verifyDecision?.lane).toBe('verify');
    expect(verifyDecision?.botId).toBe('qa-hardener');
    expect(verifyDecision?.resourceProfile).toBe('heavy_local');

    // Host under heavy load -> skips heavy_local verify and steals readonly discovery/backfill
    const pressureDecision = resolveNextBotLaneDispatch(home, repoId, 'VerifyApp', {
      hostPressure: { heavyLocalBusy: true, writePressureHigh: true, reason: 'xcodebuild_active' },
    });
    expect(pressureDecision?.resourceProfile).toBe('zero_build_readonly');
    expect(['discover', 'backfill', 'triage']).toContain(pressureDecision?.lane ?? '');
  });

  it('routes bot discoveries to inbox and QA P0 regressions to ready acceptance_blocker, and enforces session reset on lane change', () => {
    const home = makeTempHome();
    const repoId = 'repo_dispatch';
    seedStandardBots(home, repoId);
    setBotRepoPolicy(home, {
      repoId,
      enforcementMode: 'strict',
      stage: 'build',
      defaultBotId: 'product-builder',
    });

    const disc = syncBotDiscoveredIssuesToAuthority(home, {
      repoId,
      botId: 'product-discoverer',
      runId: 'botrun-disc-1',
      phaseId: 'live_persona_walkthrough',
      journeyTag: 'onboarding',
      discoveredIssues: 'P1 首次进入缺少核心能力引导与状态恢复提示',
    });
    expect(disc.status).toBe('created');
    const createdDisc = readRequirement({ controllerHome: home }, disc.requirementId!)?.value;
    expect(createdDisc?.origin).toBe('bot_discovery');
    expect(createdDisc?.triageStage).toBe('inbox');
    expect(createdDisc?.journeyTag).toBe('onboarding');

    const qaBlocker = syncBotDiscoveredIssuesToAuthority(home, {
      repoId,
      botId: 'qa-hardener',
      runId: 'botrun-qa-1',
      phaseId: 'test_and_accept',
      discoveredIssues: 'P0 导出 PDF 时崩溃导致用户内容丢失',
    });
    expect(qaBlocker.status).toBe('created');
    const createdBlocker = readRequirement({ controllerHome: home }, qaBlocker.requirementId!)?.value;
    expect(createdBlocker?.origin).toBe('acceptance_blocker');
    expect(createdBlocker?.triageStage).toBe('ready');

    // Dispatcher sync + followup lifecycle
    const dispatcher = new ForgeExecutorDispatcher({
      controllerHome: home,
      hostPressureOverride: { heavyLocalBusy: false, writePressureHigh: false },
      loadProjects: () => [
        {
          id: 'dispatch-app',
          name: 'DispatchApp',
          status: 'ready',
          priority: 10,
          repositoryId: repoId,
        },
      ],
    });
    const synced = dispatcher.sync({
      executorId: 'ext-1',
      workers: [
        { workerId: 'w1', accountId: 'google:a@test.com', email: 'a@test.com', authUserIndex: 0, status: 'idle' },
      ],
      now: 1_700_000_000_000,
    });
    expect(synced.assignments.length).toBe(1);
    const assignment = synced.assignments[0]!;
    expect(assignment.promptSource).toBe('forge_lane_scheduler');
    expect(assignment.lane).toBe('implement');
    expect(assignment.targetRequirementId).toBe(qaBlocker.requirementId);

    // Same lane & requirement -> stays in hot conversation
    const fuSame = dispatcher.followup({
      leaseId: assignment.leaseId,
      projectId: 'dispatch-app',
      accountId: 'google:a@test.com',
      round: 1,
      now: 1_700_000_060_000,
    });
    expect(fuSame.ok).toBe(true);
    expect(fuSame.action).toBe('followup');
    expect(fuSame.promptSource).toBe('forge_lane_scheduler');

    // New user inbox arrives -> perspective switches from implement to triage -> forces clean new session!
    createRequirement(
      { controllerHome: home },
      {
        requirementId: 'REQ-USER-INTERRUPT',
        repoId,
        origin: 'user',
        triageStage: 'inbox',
        title: 'Urgent user request',
        outcomeStatement: 'Needs global triage',
      },
    );
    const fuSwitch = dispatcher.followup({
      leaseId: assignment.leaseId,
      projectId: 'dispatch-app',
      accountId: 'google:a@test.com',
      round: 2,
      now: 1_700_000_120_000,
    });
    expect(fuSwitch.ok).toBe(true);
    expect(fuSwitch.action).toBe('reset_session');
    expect(fuSwitch.resetReason).toContain('lane_perspective_switched:implement->triage');

    // Also test verificationPending closure handoff
    const closeRes = syncBotClosedRequirementsToAuthority(home, {
      repoId,
      requirementIds: [qaBlocker.requirementId!],
      botId: 'product-builder',
      runId: 'botrun-builder-1',
      summary: 'Implemented fix + unit tests passed',
      evidenceRefs: ['requirement:' + qaBlocker.requirementId!],
      verificationPending: true,
    });
    // Without observed commit/job/process ref, verification fails closed as expected
    expect(closeRes[0]?.status).toBe('failed');
  });

  it('activates discovery backpressure when ready backlog hits 10 even with zero bot_discovery open items', () => {
    const home = makeTempHome();
    const repoId = 'repo_ready_backlog';
    seedStandardBots(home, repoId);
    setBotRepoPolicy(home, {
      repoId,
      enforcementMode: 'strict',
      stage: 'build',
      defaultBotId: 'product-builder',
      wipCap: 4,
      discoveryBacklogCap: 6,
    });

    for (let i = 0; i < 10; i++) {
      createRequirement(
        { controllerHome: home },
        {
          requirementId: `REQ-READY-${i}`,
          repoId,
          origin: 'user',
          triageStage: 'ready',
          title: `Ready item ${i}`,
          outcomeStatement: `Ship ready item ${i}`,
        },
      );
    }

    const stage = projectStagePolicy(home, repoId);
    expect(stage?.botDiscoveryOpenCount).toBe(0);
    expect(stage?.readyCount).toBe(10);
    expect(stage?.discoveryBackpressureActive).toBe(true);
    expect(stage?.guidance).toContain('ready 池已积压 10 条');

    // When a peer account is already running implement, scheduler must NOT spawn discover under high ready backlog
    const decision = resolveNextBotLaneDispatch(home, repoId, 'ReadyBacklogApp', {
      hostPressure: { heavyLocalBusy: false, writePressureHigh: false },
      peerLanes: ['implement'],
    });
    expect(decision?.lane).not.toBe('discover');
  });

  it('blocks discover lane during release_converge and maintenance stages even when backlog is small', () => {
    const home = makeTempHome();
    const repoId = 'repo_release_stage';
    seedStandardBots(home, repoId);
    setBotRepoPolicy(home, {
      repoId,
      enforcementMode: 'strict',
      stage: 'release_converge',
      defaultBotId: 'product-builder',
      wipCap: 2,
      discoveryBacklogCap: 6,
    });

    const decision = resolveNextBotLaneDispatch(home, repoId, 'ReleaseApp', {
      hostPressure: { heavyLocalBusy: false, writePressureHigh: false },
      peerLanes: ['implement'],
    });
    expect(decision?.lane).not.toBe('discover');
  });

  it('blocks openBotSession from starting a new product-discoverer run in release_converge or under backpressure', () => {
    const home = makeTempHome();
    const repoId = 'repo_guard_disc';
    seedStandardBots(home, repoId);
    setBotRepoPolicy(home, {
      repoId,
      enforcementMode: 'strict',
      stage: 'release_converge',
      defaultBotId: 'product-builder',
      wipCap: 2,
      discoveryBacklogCap: 6,
    });

    expect(() =>
      openBotSession(home, {
        botId: 'product-discoverer',
        repoId,
        newRun: true,
      }),
    ).toThrow(/BOT_DISCOVERY_BLOCKED_BY_STAGE/);

    setBotRepoPolicy(home, {
      repoId,
      enforcementMode: 'strict',
      stage: 'build',
      defaultBotId: 'product-builder',
      wipCap: 2,
      discoveryBacklogCap: 1,
    });
    createRequirement(
      { controllerHome: home },
      {
        requirementId: 'REQ-DISC-CAP-1',
        repoId,
        origin: 'bot_discovery',
        triageStage: 'inbox',
        title: 'Bot backlog item',
        outcomeStatement: 'Triggers discovery backpressure',
      },
    );

    expect(() =>
      openBotSession(home, {
        botId: 'product-discoverer',
        repoId,
        newRun: true,
      }),
    ).toThrow(/BOT_DISCOVERY_BACKPRESSURE_ACTIVE/);
  });

  it('skips recently triaged non-user inbox items during backfill so product-planner does not spin', () => {
    const home = makeTempHome();
    const repoId = 'repo_planner_cooldown';
    seedStandardBots(home, repoId);
    setBotRepoPolicy(home, {
      repoId,
      enforcementMode: 'strict',
      stage: 'build',
      defaultBotId: 'product-builder',
      wipCap: 4,
      discoveryBacklogCap: 1,
    });

    createRequirement(
      { controllerHome: home },
      {
        requirementId: 'REQ-STUCK-INBOX',
        repoId,
        origin: 'bot_discovery',
        triageStage: 'inbox',
        title: 'Stuck bot discovery item',
        outcomeStatement: 'Not promoted to ready',
      },
    );
    createRequirement(
      { controllerHome: home },
      {
        requirementId: 'REQ-READY-WORK',
        repoId,
        origin: 'user',
        triageStage: 'ready',
        title: 'Ready work item',
        outcomeStatement: 'Should be built without planner spin',
      },
    );

    const now = new Date('2026-12-29T11:30:00Z');
    const plannerSession = openBotSession(home, {
      botId: 'product-planner',
      repoId,
      requirementId: 'REQ-STUCK-INBOX',
      newRun: true,
      now: new Date('2026-12-29T11:20:00Z'),
    });
    completeBotSessionRun(home, {
      runId: plannerSession.run.runId,
      outcome: 'clean',
      summary: 'Reviewed inbox item without promoting',
      now: new Date('2026-12-29T11:22:00Z'),
    });

    const decision = resolveNextBotLaneDispatch(home, repoId, 'PlannerCooldownApp', {
      hostPressure: { heavyLocalBusy: true, writePressureHigh: true, reason: 'xcodebuild_active' },
      now,
    });
    expect(decision?.targetRequirementId).not.toBe('REQ-STUCK-INBOX');
  });

  it('strips journeyTag and discovery prompt phrasing from backfill during release_converge', () => {
    const home = makeTempHome();
    const repoId = 'repo_release_backfill';
    seedStandardBots(home, repoId);
    setBotRepoPolicy(home, {
      repoId,
      enforcementMode: 'strict',
      stage: 'release_converge',
      defaultBotId: 'product-builder',
      wipCap: 2,
      discoveryBacklogCap: 6,
      journeyCoverage: [{ journey: 'onboarding_flow', label: 'Onboarding' }],
    });

    const decision = resolveNextBotLaneDispatch(home, repoId, 'ReleaseBackfillApp', {
      hostPressure: { heavyLocalBusy: true, writePressureHigh: true, reason: 'xcodebuild_active' },
    });
    expect(decision?.lane).toBe('backfill');
    expect(decision?.botId).not.toBe('product-discoverer');
    expect(decision?.journeyTag).toBeUndefined();
    expect(decision?.prompt).not.toContain('Journey:');
    expect(decision?.prompt).not.toContain('未覆盖旅程走查');
    expect(decision?.prompt).toContain('严禁扩项或启动新需求挖掘');
  });

  it('enforces generic polish-only and autonomous verification guardrails during harden and beta_hardening stages', () => {
    const home = makeTempHome();
    const repoId = 'repo_polish_generic';
    seedStandardBots(home, repoId);
    setBotRepoPolicy(home, {
      repoId,
      enforcementMode: 'strict',
      stage: 'harden',
      defaultBotId: 'product-builder',
      discoveryBacklogCap: 6,
    });
    createRequirement(
      { controllerHome: home },
      {
        requirementId: 'REQ-POLISH-IMPL-1',
        repoId,
        title: 'Fix chart clipping and overlap',
        outcomeStatement: 'Existing screen rendering defect',
        priority: 'high',
        origin: 'user',
        triageStage: 'ready',
      },
    );

    const implDecision = resolveNextBotLaneDispatch(home, repoId, 'GenericApp', { hostPressure: { heavyLocalBusy: false, writePressureHigh: false } });
    expect(implDecision?.lane).toBe('implement');
    expect(implDecision?.prompt).toContain('只优化现有功能与修复阻塞');
    expect(implDecision?.prompt).toContain('严禁扩项或自动提交商店审核');
    expect(implDecision?.prompt).toContain('勿要求用户逐项手检');

    createRequirement(
      { controllerHome: home },
      {
        requirementId: 'REQ-POLISH-USER-INBOX-1',
        repoId,
        title: 'User polish feedback',
        outcomeStatement: 'Inbox item during hardening',
        priority: 'high',
        origin: 'user',
        triageStage: 'inbox',
      },
    );
    const triageDecision = resolveNextBotLaneDispatch(home, repoId, 'GenericApp', { hostPressure: { heavyLocalBusy: false, writePressureHigh: false } });
    expect(triageDecision?.lane).toBe('triage');
    expect(triageDecision?.prompt).toContain('当前版本全貌');
    expect(triageDecision?.prompt).not.toContain('1.0 全貌');
    expect(triageDecision?.prompt).toContain('大型新功能延后至下一版');
  });

  it('constrains discover lane to existing-feature defect audits in beta_hardening when pipeline is empty', () => {
    const home = makeTempHome();
    const repoId = 'repo_beta_hardening_empty';
    seedStandardBots(home, repoId);
    setBotRepoPolicy(home, {
      repoId,
      enforcementMode: 'strict',
      stage: 'beta_hardening',
      defaultBotId: 'product-builder',
      discoveryBacklogCap: 6,
    });

    const decision = resolveNextBotLaneDispatch(home, repoId, 'GenericBetaApp', { hostPressure: { heavyLocalBusy: false, writePressureHigh: false } });
    expect(decision?.lane).toBe('discover');
    expect(decision?.prompt).toContain('仅审计现有功能');
    expect(decision?.prompt).toContain('严禁提出大型新功能');
  });

  it('parses macOS vm_stat reclaimable memory bytes accurately and returns null on malformed output', () => {
    const sample = [
      'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
      'Pages free:                                   100000.',
      'Pages active:                                 480000.',
      'Pages inactive:                               400000.',
      'Pages speculative:                              5000.',
      'Pages wired down:                             190000.',
      'Pages purgeable:                               15000.',
    ].join('\n');
    expect(parseDarwinAvailableMemoryBytes(sample)).toBe((100000 + 400000 + 5000 + 15000) * 16384);
    expect(parseDarwinAvailableMemoryBytes('invalid output')).toBeNull();
  });

  it('reports peer lane contention accurately instead of host pressure when backfill runs on healthy host', () => {
    const home = makeTempHome();
    const repoId = 'repo_peer_contention_backfill';
    seedStandardBots(home, repoId);
    setBotRepoPolicy(home, {
      repoId,
      enforcementMode: 'strict',
      stage: 'release_converge',
      defaultBotId: 'qa-hardener',
    });

    const decision = resolveNextBotLaneDispatch(home, repoId, 'GenericReleaseApp', {
      peerLanes: ['implement'],
      hostPressure: { heavyLocalBusy: false, writePressureHigh: false },
    });
    expect(decision?.lane).toBe('backfill');
    expect(decision?.prompt).toContain('当前主写轨已由其他账号占用');
    expect(decision?.prompt).not.toContain('当前本机重构建/写轨受限');
  });

  it('prioritizes urgent user requirement over non-urgent acceptance_blocker and skips stale awaiting_verification runs', () => {
    const home = makeTempHome();
    const repoId = 'repo_user_urgent_priority';
    seedStandardBots(home, repoId);
    setBotRepoPolicy(home, {
      repoId,
      enforcementMode: 'strict',
      stage: 'build',
      defaultBotId: 'product-builder',
    });

    createRequirement(
      { controllerHome: home },
      {
        requirementId: 'REQ-BLOCKER-HIGH',
        repoId,
        title: 'Old acceptance blocker',
        outcomeStatement: 'Fix minor blocker',
        acceptanceCriteria: ['Fixed'],
        priority: 'high',
        origin: 'acceptance_blocker',
        triageStage: 'ready',
      },
    );
    createRequirement(
      { controllerHome: home },
      {
        requirementId: 'REQ-USER-URGENT',
        repoId,
        title: 'Urgent user re-architecture',
        outcomeStatement: 'Re-architect client',
        acceptanceCriteria: ['Done'],
        priority: 'urgent',
        origin: 'user',
        triageStage: 'ready',
      },
    );

    // Open a stale run bound to an already-delivered awaiting_verification blocker
    createRequirement(
      { controllerHome: home },
      {
        requirementId: 'REQ-BLOCKER-WAITING',
        repoId,
        title: 'Already fixed blocker awaiting verification',
        outcomeStatement: 'Wait for QA',
        acceptanceCriteria: ['Verified'],
        priority: 'urgent',
        origin: 'acceptance_blocker',
        triageStage: 'ready',
      },
    );
    const waitingReq = readRequirement({ controllerHome: home }, 'REQ-BLOCKER-WAITING')!;
    reviseRequirementSemantic({ controllerHome: home }, 'REQ-BLOCKER-WAITING', {
      expectedRevision: waitingReq.revision,
      status: 'active',
      verificationState: 'awaiting_verification',
    });
    openBotSession(home, {
      botId: 'product-builder',
      repoId,
      requirementId: 'REQ-BLOCKER-WAITING',
      runId: 'botrun-stale-awaiting',
    });

    const decision = resolveNextBotLaneDispatch(home, repoId, 'ForgeTest', {
      hostPressure: { heavyLocalBusy: false, writePressureHigh: false },
    });
    expect(decision?.lane).toBe('implement');
    expect(decision?.targetRequirementId).toBe('REQ-USER-URGENT');
    expect(decision?.reason).toBe('user_ready_implementation');
    expect(decision?.botRunId).not.toBe('botrun-stale-awaiting');

    const snapshot = buildOrchestrationSnapshot(home, repoId, {
      hostPressure: { heavyLocalBusy: false, writePressureHigh: false },
    });
    expect(snapshot.activeRuns.find((r) => r.runId === 'botrun-stale-awaiting')?.staleReason).toBe(
      'requirement_awaiting_verification',
    );
    expect(snapshot.recommendedNext?.targetRequirementId).toBe('REQ-USER-URGENT');
  });

  it('surfaces releaseFacts and policyStaleHints when release_converge meets WAITING_FOR_REVIEW', () => {
    const home = makeTempHome();
    const repoId = 'repo_release_facts';
    setBotRepoPolicy(home, {
      repoId,
      enforcementMode: 'strict',
      stage: 'release_converge',
      releaseFacts: {
        version: '1.5',
        build: '211',
        status: 'WAITING_FOR_REVIEW',
        source: 'asc',
      },
    });

    const staleSnap = buildOrchestrationSnapshot(home, repoId, {
      hostPressure: { heavyLocalBusy: false, writePressureHigh: false },
    });
    expect(staleSnap.releaseFacts?.status).toBe('WAITING_FOR_REVIEW');
    expect(staleSnap.policyStaleHints?.length).toBe(1);
    expect(staleSnap.policyStaleHints?.[0]).toContain('WAITING_FOR_REVIEW');

    setBotRepoPolicy(home, {
      repoId,
      enforcementMode: 'strict',
      stage: 'build',
    });
    const buildSnap = buildOrchestrationSnapshot(home, repoId, {
      hostPressure: { heavyLocalBusy: false, writePressureHigh: false },
    });
    expect(buildSnap.policyStaleHints).toBeUndefined();
    expect(buildSnap.releaseFacts?.build).toBe('211');

    setBotRepoPolicy(home, {
      repoId,
      enforcementMode: 'strict',
      releaseFacts: null,
    });
    const clearedSnap = buildOrchestrationSnapshot(home, repoId, {
      hostPressure: { heavyLocalBusy: false, writePressureHigh: false },
    });
    expect(clearedSnap.releaseFacts).toBeUndefined();
    expect(clearedSnap.orchestrationMode).toBe('configured_stage');

    setBotRepoPolicy(home, {
      repoId,
      enforcementMode: 'strict',
      stage: null,
    });
    const autoSnap = buildOrchestrationSnapshot(home, repoId, {
      hostPressure: { heavyLocalBusy: false, writePressureHigh: false },
    });
    expect(autoSnap.orchestrationMode).toBe('model_owned_auto');
    expect(autoSnap.stage).toBeUndefined();
  });

  it('surfaces topOpenRequirements and requirement_missing in model_owned_auto and retires release runs when defaultBotId cleared', () => {
    const home = makeTempHome();
    const repoId = 'repo_model_owned_facts';
    seedStandardBots(home, repoId);
    setBotRepoPolicy(home, {
      repoId,
      enforcementMode: 'strict',
      stage: null,
      defaultBotId: null,
      stageDirective: '模型自主推进高优用户需求',
    });

    createRequirement(
      { controllerHome: home },
      {
        requirementId: 'REQ-AUTO-USER-URGENT',
        repoId,
        title: 'Urgent user task',
        outcomeStatement: 'Deliver core flow',
        acceptanceCriteria: ['Done'],
        priority: 'urgent',
        origin: 'user',
        triageStage: 'ready',
      },
    );
    openBotSession(home, {
      botId: 'product-builder',
      repoId,
      requirementId: 'REQ-ARCHIVED-OR-MISSING',
      runId: 'botrun-missing-req',
    });

    const snap = buildOrchestrationSnapshot(home, repoId, {
      hostPressure: { heavyLocalBusy: false, writePressureHigh: false },
    });
    expect(snap.orchestrationMode).toBe('model_owned_auto');
    expect(snap.stageDirective).toBe('模型自主推进高优用户需求');
    expect(snap.activeRuns.find((r) => r.runId === 'botrun-missing-req')?.staleReason).toBe('requirement_missing');
    expect(snap.topOpenRequirements?.[0]?.requirementId).toBe('REQ-AUTO-USER-URGENT');

    const closed = retireStaleRunsForStagePolicy(
      home,
      repoId,
      undefined,
      'leaving release into model_owned_auto',
      { previousReleaseReqId: 'REQ-OLD-RELEASE', leavingRelease: true },
    );
    expect(closed).toEqual([]);
  });

  it('guards build->harden against queued ready work, supports harden->build on user inbox, and auto-exits post-submit release_converge', () => {
    const home = makeTempHome();
    const repoId = 'repo_llm_native_transitions';
    seedStandardBots(home, repoId);

    // 1. Done req + ready req in build => must NOT prematurely suggest harden
    createRequirement(
      { controllerHome: home },
      {
        requirementId: 'REQ-DONE-1',
        repoId,
        title: 'Completed feature',
        status: 'active',
        outcomeStatement: 'ok',
        acceptanceCriteria: ['ok'],
      },
    );
    reviseRequirementSemantic({ controllerHome: home }, 'REQ-DONE-1', {
      expectedRevision: 1,
      status: 'done',
      remainingWork: [],
      acceptedEvidenceRefs: ['check:ok'],
    });
    createRequirement(
      { controllerHome: home },
      {
        requirementId: 'REQ-READY-NEXT',
        repoId,
        title: 'Queued v1.6 feature',
        status: 'planned',
        triageStage: 'ready',
        origin: 'user',
        outcomeStatement: 'ok',
        acceptanceCriteria: ['ok'],
      },
    );
    setBotRepoPolicy(home, {
      repoId,
      enforcementMode: 'strict',
      stage: 'build',
      autoTransition: true,
    });
    expect(projectStagePolicy(home, repoId)?.transitionSuggestion).toBeNull();

    // 2. In harden, new user inbox requirement suggests re-entering build
    createRequirement(
      { controllerHome: home },
      {
        requirementId: 'REQ-USER-INBOX-NEW',
        repoId,
        title: 'New user feature during harden',
        status: 'planned',
        triageStage: 'inbox',
        origin: 'user',
        outcomeStatement: 'ok',
        acceptanceCriteria: ['ok'],
      },
    );
    setBotRepoPolicy(home, {
      repoId,
      enforcementMode: 'strict',
      stage: 'harden',
      autoTransition: true,
    });
    expect(projectStagePolicy(home, repoId)?.transitionSuggestion?.targetStage).toBe('build');

    // 3. Post-submit ASC releaseFacts auto-exits release_converge -> build and clears releaseRequirementId
    createRequirement(
      { controllerHome: home },
      {
        requirementId: 'REQ-REL-V15',
        repoId,
        title: 'Release v1.5',
        status: 'active',
        outcomeStatement: 'ship',
        acceptanceCriteria: ['ok'],
      },
    );
    setBotRepoPolicy(home, {
      repoId,
      enforcementMode: 'strict',
      stage: 'release_converge',
      releaseRequirementId: 'REQ-REL-V15',
      autoTransition: true,
      releaseFacts: {
        version: '1.5',
        build: '211',
        status: 'WAITING_FOR_REVIEW',
        source: 'asc',
      },
    });
    const autoExit = applyAutoStageTransition(home, repoId);
    expect(autoExit.transitioned).toBe(true);
    expect(autoExit.fromStage).toBe('release_converge');
    expect(autoExit.toStage).toBe('build');
    expect(autoExit.policy?.releaseRequirementId).toBeUndefined();
  });

  it('purifies World State snapshot (idle_unbound & stale directive) and retires orphans while preserving healthy parallel runs', () => {
    const home = makeTempHome();
    const repoId = 'repo_world_state_hygiene';
    seedStandardBots(home, repoId);
    upsertBotProfile(home, {
      botId: 'bug-hunter',
      name: 'bug-hunter',
      tier: 'assistant',
      metadata: { collaborationRole: 'readonly-auditor' },
      cadencePolicy: {
        schemaVersion: 2,
        phases: [{ id: 'audit', title: 'audit', objective: 'audit', writePolicy: 'readonly' }],
      },
    });

    createRequirement(
      { controllerHome: home },
      {
        requirementId: 'REQ-CLOSED-OLD',
        repoId,
        title: 'Old closed req',
        status: 'active',
        outcomeStatement: 'ok',
        acceptanceCriteria: ['ok'],
      },
    );
    reviseRequirementSemantic({ controllerHome: home }, 'REQ-CLOSED-OLD', {
      expectedRevision: 1,
      status: 'done',
      remainingWork: [],
      acceptedEvidenceRefs: ['check:ok'],
    });
    createRequirement(
      { controllerHome: home },
      {
        requirementId: 'REQ-LIVE-PARALLEL',
        repoId,
        title: 'Live parallel workstream',
        status: 'active',
        outcomeStatement: 'ok',
        acceptanceCriteria: ['ok'],
      },
    );

    setBotRepoPolicy(home, {
      repoId,
      enforcementMode: 'strict',
      stage: null,
      defaultBotId: null,
      stageDirective: '聚焦 REQ-CLOSED-OLD 收尾',
    });

    const baseTime = new Date('2026-12-31T00:00:00.000Z');
    const afterFiveHours = new Date(baseTime.getTime() + DEFAULT_IDLE_UNBOUND_RUN_TTL_MS + 60 * 60 * 1000);

    openBotSession(home, {
      botId: 'product-builder',
      repoId,
      runId: 'botrun-idle-orphan',
      now: baseTime,
    });
    openBotSession(home, {
      botId: 'product-planner',
      repoId,
      requirementId: 'REQ-LIVE-PARALLEL',
      runId: 'botrun-live-parallel',
      newRun: true,
      now: baseTime,
    });
    openBotSession(home, {
      botId: 'bug-hunter',
      repoId,
      runId: 'botrun-auditor-keep',
      newRun: true,
      now: baseTime,
    });

    const snap = buildOrchestrationSnapshot(home, repoId, {
      now: afterFiveHours,
      hostPressure: { heavyLocalBusy: false, writePressureHigh: false },
    });
    expect(snap.stageDirective).toBeUndefined();
    expect(snap.policyStaleHints?.some((h) => h.includes('stageDirective'))).toBe(true);
    expect(snap.activeRuns.find((r) => r.runId === 'botrun-idle-orphan')?.staleReason).toBe('idle_unbound');
    expect(snap.activeRuns.find((r) => r.runId === 'botrun-live-parallel')?.staleReason).toBeUndefined();

    const retired = retireIdleUnboundRuns(home, repoId, { now: afterFiveHours });
    expect(retired).toEqual(['botrun-idle-orphan']);

    // Top-level autopilot lane assignment also runs throttled autonomous reconcile cleanly
    resetAutonomousReconcileThrottleForTests();
    openBotSession(home, {
      botId: 'product-builder',
      repoId,
      runId: 'botrun-idle-orphan-2',
      newRun: true,
      now: baseTime,
    });
    resolveLaneForAssignment({
      controllerHome: home,
      project: {
        id: 'hygiene-proj',
        name: 'Hygiene',
        status: 'ready',
        priority: 10,
        repositoryId: repoId,
      },
      peerLanes: [],
      peerAccountCount: 0,
      hostPressure: { heavyLocalBusy: false, writePressureHigh: false },
      heavyLocalDeferred: false,
      now: afterFiveHours.getTime(),
    });
    const postTickSnap = buildOrchestrationSnapshot(home, repoId, {
      now: afterFiveHours,
      hostPressure: { heavyLocalBusy: false, writePressureHigh: false },
    });
    expect(postTickSnap.activeRuns.some((r) => r.runId === 'botrun-idle-orphan-2')).toBe(false);
    expect(postTickSnap.activeRuns.some((r) => r.runId === 'botrun-live-parallel')).toBe(true);
    expect(postTickSnap.activeRuns.some((r) => r.runId === 'botrun-auditor-keep')).toBe(true);
  });
});
