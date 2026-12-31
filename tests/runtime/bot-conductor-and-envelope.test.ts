import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'bun:test';
import { executeBotControlAction } from '../../adapters/mcp/runtime-gateway/bot-control';
import { getCoreCapabilityExecutionSchema } from '../../src/runtime/control-plane/facade/capability-registry';
import {
  admitConductorDecision,
  buildOrchestrationSnapshot,
  claimConductorUnit,
  deleteControllerPlaybook,
  evaluateEnvelopeAdmission,
  findActiveConductorDispatchUnit,
  getPlaybook,
  listConductorDecisions,
  listPlaybooks,
  recordConductorOutcome,
  resolveBotForPlaybook,
  resolveEffectiveDelegationEnvelope,
  resolveNextBotLaneDispatch,
  setBotRepoPolicy,
  upsertBotProfile,
  upsertControllerPlaybook,
} from '../../src/runtime/bots';
import { resolveBuiltinPlaybooksDir } from '../../src/runtime/bots/playbooks';
import { createRequirement } from '../../src/runtime/control-plane/persistence/requirement-store';

const tempHomes: string[] = [];

function createTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-conductor-test-'));
  tempHomes.push(dir);
  return dir;
}

afterEach(() => {
  while (tempHomes.length > 0) {
    const dir = tempHomes.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Playbook catalog, Delegation Envelope, and Model-Owned Conductor', () => {
  it('loads built-in pluggable playbooks and applies controller + repo override precedence', () => {
    const home = createTempHome();
    const repoRoot = mkdtempSync(join(tmpdir(), 'forge-playbook-repo-'));
    tempHomes.push(repoRoot);

    const builtins = listPlaybooks(home);
    const ids = builtins.map((p) => p.id);
    expect(ids).toContain('discover');
    expect(ids).toContain('design');
    expect(ids).toContain('triage');
    expect(ids).toContain('implement');
    expect(ids).toContain('verify');
    expect(ids).toContain('release');
    expect(ids).toContain('grow.learn');
    expect(ids).toContain('grow.act');
    expect(ids).toContain('maintain');

    // Controller override supersedes built-in asset.
    upsertControllerPlaybook(home, {
      id: 'implement',
      title: 'Custom Controller Implement',
      intent: 'Controller-specific implementation playbook',
      workMode: 'implement',
      effectClass: 'workspace_write',
      resourceProfile: 'light_write',
      guidance: 'Follow controller custom engineering standards.',
    });
    expect(getPlaybook(home, 'implement')?.source).toBe('controller_override');
    expect(getPlaybook(home, 'implement')?.title).toBe('Custom Controller Implement');

    // Repo `.forge/playbooks` override supersedes controller override.
    mkdirSync(join(repoRoot, '.forge', 'playbooks'), { recursive: true });
    writeFileSync(
      join(repoRoot, '.forge', 'playbooks', 'implement.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'implement',
        title: 'Repo Override Implement',
        intent: 'Repo-specific implementation flow',
        workMode: 'implement',
        effectClass: 'workspace_write',
        resourceProfile: 'light_write',
        guidance: 'Repo-local playbook guidance.',
      }),
      'utf8',
    );
    expect(getPlaybook(home, 'implement', repoRoot)?.source).toBe('repo_override');
    expect(getPlaybook(home, 'implement', repoRoot)?.title).toBe('Repo Override Implement');

    // Deleting controller override restores built-in asset cleanly.
    expect(deleteControllerPlaybook(home, 'implement')).toBe(true);
    expect(getPlaybook(home, 'implement')?.source).toBe('builtin_asset');
  });

  it('resolves bots by declared playbook capabilities without hardcoded legacy role IDs', () => {
    const home = createTempHome();
    const customBot = upsertBotProfile(home, {
      botId: 'autonomous-engineer',
      name: 'Autonomous Engineer',
      defaultRepoId: 'repo-neutral',
      playbooks: ['implement', 'verify', 'design'],
    });
    const growthBot = upsertBotProfile(home, {
      botId: 'aso-researcher',
      name: 'ASO Researcher',
      defaultRepoId: 'repo-neutral',
      playbooks: ['grow.learn'],
    });

    const implPb = getPlaybook(home, 'implement')!;
    const growPb = getPlaybook(home, 'grow.learn')!;
    expect(resolveBotForPlaybook([customBot, growthBot], implPb, { repoId: 'repo-neutral' })?.botId).toBe(
      'autonomous-engineer',
    );
    expect(resolveBotForPlaybook([customBot, growthBot], growPb, { repoId: 'repo-neutral' })?.botId).toBe(
      'aso-researcher',
    );
  });

  it('enforces Delegation Envelope effect ceiling, expiry fail-closed degradation, growth gate, and release sync', () => {
    const home = createTempHome();
    const now = new Date('2026-12-31T10:00:00Z');

    const policy = setBotRepoPolicy(home, {
      repoId: 'repo-env',
      enforcementMode: 'advisory',
      delegationEnvelope: {
        mode: 'bounded_auto',
        maxEffectClass: 'workspace_write',
        allowParallelUnits: true,
        maxParallelUnits: 2,
        releasePolicy: 'auto_testflight',
        growthPolicy: { allowExternalPublish: false, maxDailyExternalActions: 0 },
        autopilotPolicy: {
          enabled: true,
          defaultModel: 'gpt-5',
          maxTurns: 24,
          maxToolCalls: 64,
          maxTotalTokens: 120_000,
          minPriority: 'high',
        },
        expiresAt: '2026-12-31T12:00:00Z',
      },
      now,
    });
    // Single authority sync: releaseSubmitPolicy mirrors delegationEnvelope.releasePolicy.
    expect(policy.releaseSubmitPolicy).toBe('auto_testflight');

    const activeEnv = resolveEffectiveDelegationEnvelope(policy, now);
    expect(activeEnv.expired).toBe(false);
    expect(activeEnv.effectiveMaxEffectClass).toBe('workspace_write');
    expect(activeEnv.effectiveGrowthExternalPublish).toBe(false);

    const implPb = getPlaybook(home, 'implement')!;
    const growLearnPb = getPlaybook(home, 'grow.learn')!;
    const growActPb = getPlaybook(home, 'grow.act')!;

    expect(evaluateEnvelopeAdmission(activeEnv, implPb, { plannedParallelCount: 2 }).allowed).toBe(true);
    expect(evaluateEnvelopeAdmission(activeEnv, implPb, { plannedParallelCount: 3 }).code).toBe(
      'ENVELOPE_PARALLEL_LIMIT_REACHED',
    );
    const growActCheck = evaluateEnvelopeAdmission(activeEnv, growActPb, { plannedParallelCount: 1 });
    expect(growActCheck.allowed).toBe(false);
    expect(growActCheck.code).toBe('ENVELOPE_EFFECT_CEILING_EXCEEDED');
    expect(growActCheck.requiresUserApproval).toBe(true);

    // After expiry, envelope degrades fail-closed to readonly; grow.learn still allowed, implement blocked.
    const expiredEnv = resolveEffectiveDelegationEnvelope(policy, new Date('2026-12-31T13:00:00Z'));
    expect(expiredEnv.expired).toBe(true);
    expect(expiredEnv.effectiveMaxEffectClass).toBe('readonly');
    expect(evaluateEnvelopeAdmission(expiredEnv, growLearnPb).allowed).toBe(true);
    const expiredWrite = evaluateEnvelopeAdmission(expiredEnv, implPb);
    expect(expiredWrite.allowed).toBe(false);
    expect(expiredWrite.code).toBe('ENVELOPE_EXPIRED');
    expect(expiredWrite.requiresUserApproval).toBe(true);
  });

  it('admits disjoint parallel units, rejects conflicting claims, escalates policy breaches, and drives model_owned_auto dispatch', () => {
    const home = createTempHome();
    const now = new Date('2026-12-31T10:00:00Z');

    upsertBotProfile(home, {
      botId: 'dev-alpha',
      name: 'Dev Alpha',
      defaultRepoId: 'repo-auto',
      playbooks: ['implement', 'design'],
    });
    upsertBotProfile(home, {
      botId: 'growth-alpha',
      name: 'Growth Alpha',
      defaultRepoId: 'repo-auto',
      playbooks: ['grow.learn', 'grow.act'],
    });

    createRequirement(
      { controllerHome: home },
      {
        requirementId: 'REQ-AUTO-1',
        repoId: 'repo-auto',
        title: 'Ship unified envelope UI',
        outcomeStatement: 'Users can configure delegation envelope.',
        acceptanceCriteria: ['Envelope syncs to runtime'],
        triageStage: 'ready',
      },
    );

    setBotRepoPolicy(home, {
      repoId: 'repo-auto',
      enforcementMode: 'advisory',
      delegationEnvelope: {
        mode: 'full_delegation',
        maxEffectClass: 'workspace_write',
        allowParallelUnits: true,
        maxParallelUnits: 3,
      },
      now,
    });

    const admitted = admitConductorDecision(home, {
      repoId: 'repo-auto',
      decidedBy: 'llm-conductor',
      summary: 'Implement REQ-AUTO-1 while running growth learning in parallel; escalate external post.',
      reviewOutcome: 'Previous round delivered clean UI refactor with user-visible value.',
      hostPressure: { loadPerCore: 0.2, freeMemoryRatio: 0.6, heavyLocalBusy: false, writePressureHigh: false },
      units: [
        {
          unitId: 'u-impl-1',
          playbookId: 'implement',
          requirementId: 'REQ-AUTO-1',
          rationale: 'Deliver envelope UI slice',
          claims: ['path:apps/desktop-native/Sources/ForgeNative/UI/**'],
        },
        {
          unitId: 'u-impl-conflict',
          playbookId: 'implement',
          requirementId: 'REQ-AUTO-2',
          rationale: 'Overlapping UI write should be rejected',
          claims: ['path:apps/desktop-native/Sources/ForgeNative/UI/ProjectAutopilotPopover.swift'],
        },
        {
          unitId: 'u-grow-learn',
          playbookId: 'grow.learn',
          rationale: 'Collect ASO keyword gaps concurrently with engineering',
        },
        {
          unitId: 'u-grow-act',
          playbookId: 'grow.act',
          rationale: 'Publish announcement post externally',
        },
      ],
      deferred: [{ playbookId: 'release', reason: 'Wait for envelope UI acceptance', until: 'REQ-AUTO-1 done' }],
      now,
    });

    // u-impl-1 and u-grow-learn admitted concurrently; u-impl-conflict rejected on path overlap; u-grow-act escalated!
    expect(admitted.decision.admittedUnits.map((u) => u.unitId)).toEqual(['u-impl-1', 'u-grow-learn']);
    expect(admitted.decision.admittedUnits[0]?.botId).toBe('dev-alpha');
    expect(admitted.decision.admittedUnits[1]?.botId).toBe('growth-alpha');
    expect(admitted.decision.rejectedUnits.find((r) => r.unitId === 'u-impl-conflict')?.code).toBe(
      'CONCURRENT_PATH_CLAIM_CONFLICT',
    );
    expect(admitted.decision.escalations).toHaveLength(1);
    expect(admitted.decision.escalations[0]?.code).toBe('ENVELOPE_EFFECT_CEILING_EXCEEDED');

    // In model_owned_auto (no stage lock), dispatch uses the Conductor's admitted unit!
    const dispatch1 = resolveNextBotLaneDispatch(home, 'repo-auto', 'AutoApp', {
      now,
      hostPressure: { loadPerCore: 0.2, freeMemoryRatio: 0.6, heavyLocalBusy: false, writePressureHigh: false },
    });
    expect(dispatch1?.promptSource).toBe('forge_conductor');
    expect(dispatch1?.playbookId).toBe('implement');
    expect(dispatch1?.botId).toBe('dev-alpha');
    expect(dispatch1?.conductorDecisionId).toBe(admitted.decision.decisionId);

    // When a peer account is already running the implement lane, the second peer picks the parallel grow.learn unit!
    const dispatch2 = resolveNextBotLaneDispatch(home, 'repo-auto', 'AutoApp', {
      peerLanes: ['implement'],
      peerAccountCount: 1,
      now,
    });
    expect(dispatch2?.promptSource).toBe('forge_conductor');
    expect(dispatch2?.playbookId).toBe('grow.learn');
    expect(dispatch2?.botId).toBe('growth-alpha');

    // Record real outcome feedback and verify World State snapshot surfaces it cleanly.
    const outcome = recordConductorOutcome(home, {
      repoId: 'repo-auto',
      decisionId: admitted.decision.decisionId,
      verdict: 'delivered',
      summary: 'Delivered envelope sync + collected 12 ASO keyword hypotheses.',
      evidenceRefs: ['commit:abc1234'],
      userVisibleValue: true,
      now: new Date('2026-12-31T10:30:00Z'),
    });
    expect(outcome.metrics.deliveredCount).toBe(1);
    expect(outcome.metrics.userVisibleValueCount).toBe(1);
    expect(outcome.metrics.consecutiveNoEffect).toBe(0);

    const snapshot = buildOrchestrationSnapshot(home, 'repo-auto', {
      now: new Date('2026-12-31T10:35:00Z'),
    });
    expect(snapshot.orchestrationMode).toBe('model_owned_auto');
    expect(snapshot.delegationEnvelope.mode).toBe('full_delegation');
    expect(snapshot.availablePlaybooks.length).toBeGreaterThanOrEqual(9);
    expect(snapshot.availablePlaybooks.find((p) => p.id === 'grow.act')?.permitted).toBe(false);
    expect(snapshot.recentDecisions).toHaveLength(1);
    expect(snapshot.recentDecisions[0]?.outcome?.verdict).toBe('delivered');
    expect(snapshot.outcomeMetrics.userVisibleValueCount).toBe(1);
    // Once outcome is recorded, activeConductorPlan clears and fallback suggestion resumes cleanly.
    expect(snapshot.activeConductorPlan).toBeUndefined();
    expect(snapshot.fallbackSuggestion?.source).toBe('deterministic_fallback');
    expect(listConductorDecisions(home, 'repo-auto', 5)).toHaveLength(1);
  });

  it('exposes all Conductor, Playbook, and Delegation Envelope actions cleanly through bot.control MCP schema', () => {
    const home = createTempHome();
    const schema = getCoreCapabilityExecutionSchema('bot.control') as { actions?: Record<string, unknown> };
    for (const action of [
      'orchestration_snapshot',
      'list_playbooks',
      'upsert_playbook',
      'delete_playbook',
      'conductor_decide',
      'conductor_outcome',
      'conductor_history',
      'get_delegation_envelope',
      'set_delegation_envelope',
    ]) {
      expect(schema.actions?.[action]).toBeDefined();
    }

    const listRes = executeBotControlAction(home, 'list_playbooks', {});
    expect(listRes.isError).not.toBe(true);
    const playbooks = (listRes.structuredContent as { playbooks?: Array<{ id: string }> })?.playbooks ?? [];
    expect(playbooks.some((p) => p.id === 'design')).toBe(true);

    const envRes = executeBotControlAction(home, 'set_delegation_envelope', {
      repo_id: 'repo-mcp',
      delegation_envelope: {
        mode: 'full_delegation',
        maxEffectClass: 'remote_write',
        maxParallelUnits: 4,
        growthPolicy: { allowExternalPublish: true, maxDailyExternalActions: 3 },
      },
    });
    expect(envRes.isError).not.toBe(true);
    const envData = envRes.structuredContent as {
      delegationEnvelope?: { effectiveGrowthExternalPublish?: boolean; effectiveMaxParallelUnits?: number };
    };
    expect(envData.delegationEnvelope?.effectiveGrowthExternalPublish).toBe(true);
    expect(envData.delegationEnvelope?.effectiveMaxParallelUnits).toBe(4);

    const decideRes = executeBotControlAction(home, 'conductor_decide', {
      repo_id: 'repo-mcp',
      summary: 'Run authorized external growth post',
      units: [{ playbook_id: 'grow.act', rationale: 'Validated hypothesis ready for publishing' }],
    });
    expect(decideRes.isError).not.toBe(true);
    const decideData = decideRes.structuredContent as {
      decision?: { decisionId: string; admittedUnits: Array<{ playbookId: string }> };
    };
    expect(decideData.decision?.admittedUnits[0]?.playbookId).toBe('grow.act');

    const outcomeRes = executeBotControlAction(home, 'conductor_outcome', {
      repo_id: 'repo-mcp',
      decision_id: decideData.decision!.decisionId,
      verdict: 'delivered',
      summary: 'Post published with workflow receipt',
      user_visible_value: true,
    });
    expect(outcomeRes.isError).not.toBe(true);

    const snapRes = executeBotControlAction(home, 'orchestration_snapshot', { repo_id: 'repo-mcp' });
    expect(snapRes.isError).not.toBe(true);
    const snap = (snapRes.structuredContent as { snapshot?: { outcomeMetrics?: { deliveredCount?: number } } })
      ?.snapshot;
    expect(snap?.outcomeMetrics?.deliveredCount).toBe(1);
  });

  it('dispatches distinct same-lane parallel Conductor units via activeUnitIds/claimConductorUnit and seals decision only when all units finish', () => {
    const home = createTempHome();
    const now = new Date('2026-12-31T12:00:00Z');
    upsertBotProfile(home, {
      botId: 'dev-parallel',
      name: 'Parallel Dev',
      playbooks: ['implement'],
      defaultRepoId: 'repo-par',
    });
    setBotRepoPolicy(home, {
      repoId: 'repo-par',
      enforcementMode: 'advisory',
      stage: null,
      delegationEnvelope: {
        mode: 'full_delegation',
        maxEffectClass: 'workspace_write',
        allowParallelUnits: true,
        maxParallelUnits: 3,
      },
      now,
    });

    const calmHost = { loadPerCore: 0.2, freeMemoryRatio: 0.6, heavyLocalBusy: false, writePressureHigh: false };
    const admitted = admitConductorDecision(home, {
      repoId: 'repo-par',
      summary: 'Run two disjoint implement units concurrently on the same lane',
      units: [
        {
          unitId: 'u-auth',
          playbookId: 'implement',
          requirementId: 'REQ-PAR-1',
          rationale: 'Refactor auth module',
          claims: ['src/auth'],
        },
        {
          unitId: 'u-billing',
          playbookId: 'implement',
          requirementId: 'REQ-PAR-2',
          rationale: 'Refactor billing module',
          claims: ['src/billing'],
        },
      ],
      hostPressure: calmHost,
      now,
    });
    expect(admitted.decision.admittedUnits.map((u) => u.unitId)).toEqual(['u-auth', 'u-billing']);
    expect(admitted.decision.admittedUnits[0]?.executionPrompt).toContain('Unit:u-auth');
    expect(admitted.decision.admittedUnits[1]?.executionPrompt).toContain('Unit:u-billing');

    // Worker 1 receives u-auth; Worker 2 on the SAME lane with activeConductorUnitIds receives u-billing!
    const d1 = resolveNextBotLaneDispatch(home, 'repo-par', 'ParApp', { hostPressure: calmHost, now });
    expect(d1?.promptSource).toBe('forge_conductor');
    expect(d1?.conductorUnitId).toBe('u-auth');

    const d2 = resolveNextBotLaneDispatch(home, 'repo-par', 'ParApp', {
      peerLanes: ['implement'],
      activeConductorUnitIds: ['u-auth'],
      peerAccountCount: 1,
      hostPressure: calmHost,
      now,
    });
    expect(d2?.promptSource).toBe('forge_conductor');
    expect(d2?.conductorUnitId).toBe('u-billing');

    // Claiming u-auth explicitly also ensures findActiveConductorDispatchUnit skips u-auth for peers.
    const claimed = claimConductorUnit(home, 'repo-par', admitted.decision.decisionId, 'u-auth', 'worker-1', now);
    expect(claimed.status).toBe('claimed');
    const nextHit = findActiveConductorDispatchUnit(home, 'repo-par', { hostPressure: calmHost, now });
    expect(nextHit?.unit.unitId).toBe('u-billing');

    // Recording outcome for u-auth alone must NOT seal the parent decision; u-billing stays active.
    const partial = recordConductorOutcome(home, {
      repoId: 'repo-par',
      decisionId: admitted.decision.decisionId,
      unitId: 'u-auth',
      verdict: 'delivered',
      summary: 'Auth slice merged',
      evidenceRefs: ['commit:aaa111'],
      userVisibleValue: true,
      now: new Date('2026-12-31T12:10:00Z'),
    });
    expect(partial.decision.outcome).toBeUndefined();
    expect(partial.decision.admittedUnits.find((u) => u.unitId === 'u-auth')?.status).toBe('completed');
    expect(
      findActiveConductorDispatchUnit(home, 'repo-par', {
        hostPressure: calmHost,
        now: new Date('2026-12-31T12:11:00Z'),
      })?.unit.unitId,
    ).toBe('u-billing');

    // Recording outcome for u-billing seals the parent decision with aggregated evidence & summary.
    const finalRes = recordConductorOutcome(home, {
      repoId: 'repo-par',
      decisionId: admitted.decision.decisionId,
      unitId: 'u-billing',
      verdict: 'progressed',
      summary: 'Billing tests green',
      evidenceRefs: ['commit:bbb222'],
      now: new Date('2026-12-31T12:20:00Z'),
    });
    expect(finalRes.decision.outcome?.verdict).toBe('progressed');
    expect(finalRes.decision.outcome?.evidenceRefs).toEqual(['commit:aaa111', 'commit:bbb222']);
    expect(finalRes.decision.outcome?.userVisibleValue).toBe(true);
    expect(findActiveConductorDispatchUnit(home, 'repo-par', { now: new Date('2026-12-31T12:21:00Z') })).toBeNull();
  });

  it('model_owned_auto fallback prompt bootstraps live Conductor via orchestration_snapshot and conductor_decide', () => {
    const home = createTempHome();
    const calmHost = { loadPerCore: 0.2, freeMemoryRatio: 0.6, heavyLocalBusy: false, writePressureHigh: false };
    const now = new Date('2026-12-31T12:00:00Z');
    upsertBotProfile(home, {
      botId: 'dev-auto-boot',
      name: 'Dev Auto Boot',
      defaultRepoId: 'repo-auto-boot',
      playbooks: ['implement', 'design'],
    });
    setBotRepoPolicy(home, {
      repoId: 'repo-auto-boot',
      enforcementMode: 'advisory',
      delegationEnvelope: { mode: 'bounded_auto', maxParallelUnits: 2 },
    });
    createRequirement(
      { controllerHome: home },
      {
        requirementId: 'REQ-AUTO-BOOT-1',
        repoId: 'repo-auto-boot',
        title: 'Bootstrap autonomous Conductor',
        outcomeStatement: 'External MCP LLM can observe world state and submit conductor_decide.',
        acceptanceCriteria: ['Prompt exposes orchestration_snapshot and conductor_decide'],
        triageStage: 'ready',
      },
    );

    const decision = resolveNextBotLaneDispatch(home, 'repo-auto-boot', 'AutoBootApp', {
      hostPressure: calmHost,
      now,
    });
    expect(decision).not.toBeNull();
    expect(decision?.promptSource).toBe('forge_lane_scheduler');
    expect(decision?.prompt).toContain('orchestration_snapshot');
    expect(decision?.prompt).toContain('conductor_decide');
  });

  it('resolves built-in playbooks from packaged Runtime release root when bundled', () => {
    const releaseRoot = createTempHome();
    const packagedPlaybooksDir = join(releaseRoot, 'package', 'assets', 'playbooks');
    mkdirSync(packagedPlaybooksDir, { recursive: true });
    writeFileSync(join(packagedPlaybooksDir, 'implement.json'), JSON.stringify({ id: 'implement' }));

    const resolved = resolveBuiltinPlaybooksDir(
      { FORGE_RELEASE_PATH: releaseRoot },
      'file:///nonexistent/forge-runtime-bundle.js',
    );
    expect(resolved).toBe(packagedPlaybooksDir);
  });
});
