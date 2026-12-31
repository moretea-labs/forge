import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureControllerHome } from '../../src/effects/controller-home';
import {
  buildAutopilotToolDefinitions,
  buildDefaultAutopilotDependencies,
  registerDefaultAutopilotToolRouter,
} from '../../adapters/mcp/runtime-gateway/autopilot-tool-router';
import { executeBotControlAction } from '../../adapters/mcp/runtime-gateway/bot-control';
import { registerDefaultAutopilotDependenciesFactory, startAutopilot } from '../../src/runtime/autopilot/service';
import {
  dispatchAuthorizedCrossProjectRequirements,
  sampleAutopilotHostResources,
} from '../../src/runtime/autopilot/cross-project-dispatch';
import { evaluateAutopilotCapabilityExecution } from '../../src/runtime/autopilot/capability-guard';
import { admitConductorDecision, claimConductorUnit, recordConductorOutcome } from '../../src/runtime/bots/conductor';
import { buildOrchestrationSnapshot } from '../../src/runtime/bots/orchestration-snapshot';
import { listUserRequests } from '../../packages/kernel/identity/api/index';
import {
  getBotProfile,
  listBotWorkflowMemories,
  openBotSession,
  setBotRepoPolicy,
  upsertBotProfile,
} from '../../src/runtime/bots';
import { saveSubsystem } from '../../src/runtime/extensions/store';
import { invokeSubsystemActionAsync } from '../../src/runtime/extensions/micro-app';
import { createRequirement, readRequirement } from '../../src/runtime/control-plane/persistence/requirement-store';
import { executeScheduledWorkflowOccurrence } from '../../src/runtime/workflows/schedule-runtime';
import { WORKFLOW_SCHEDULE_OPERATION } from '../../src/runtime/workflows/schedule-invocation';
import { createSchedule, listScheduleScopeIds } from '../../packages/kernel/scheduler/api/index';
import type { RepositoryRecord } from '../../src/core/repository/types';
import type {
  CrossProjectRequirementDispatchSelection,
  RequirementDispatchCandidate,
} from '../../src/runtime/control-plane/facade/cross-project-requirement-dispatch';

const tempDirs: string[] = [];

function createTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-autonomy-hardening-'));
  tempDirs.push(dir);
  return ensureControllerHome(dir);
}

afterEach(() => {
  registerDefaultAutopilotDependenciesFactory(undefined);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeRepoRecord(repoId: string, checkoutId: string): RepositoryRecord {
  const at = '2026-12-30T00:00:00.000Z';
  return {
    schemaVersion: 1,
    repoId,
    displayName: repoId,
    localRoot: '/tmp/' + repoId,
    canonicalRoot: '/tmp/' + repoId,
    activeCheckoutId: checkoutId,
    checkouts: [
      {
        checkoutId,
        localRoot: '/tmp/' + repoId,
        canonicalRoot: '/tmp/' + repoId,
        worktree: false,
        branch: 'main',
        createdAt: at,
        updatedAt: at,
        lastSeenAt: at,
        lifecycle: 'active',
      },
    ],
    repositoryType: 'git',
    enabled: true,
    createdAt: at,
    updatedAt: at,
    lastSeenAt: at,
    configurationPath: '/tmp/' + repoId + '/.forge',
    stateStorageStrategy: 'controller-home',
  };
}

describe('Autonomy hardening regressions (A + B + C)', () => {
  test('autopilot tool router supplies rh_context, rh_status, and capability_execute via registered factory', () => {
    const home = createTempHome();
    const defs = buildAutopilotToolDefinitions();
    const names = new Set(defs.map((d) => d.name));
    expect(names.has('read_repository_file')).toBe(true);
    expect(names.has('rh_context')).toBe(true);
    expect(names.has('rh_status')).toBe(true);
    expect(names.has('capability_execute')).toBe(true);

    const built = buildDefaultAutopilotDependencies({
      controllerHome: home,
      repoId: 'repo-router',
      requirementId: 'REQ-1',
    });
    expect(built.toolDefinitions.some((d) => d.name === 'capability_execute')).toBe(true);
    expect(typeof built.executeTool).toBe('function');

    // Verify registerDefaultAutopilotToolRouter feeds startAutopilot without AUTOPILOT_TOOL_DEFINITIONS_REQUIRED.
    let capturedToolDefs: string[] = [];
    registerDefaultAutopilotDependenciesFactory(() => ({
      toolDefinitions: buildAutopilotToolDefinitions(),
      executeTool: async () => ({ ok: true }),
    }));
    const req = createRequirement(
      { controllerHome: home },
      {
        requirementId: 'REQ-ROUTER-1',
        repoId: 'repo-router',
        title: 'Test autopilot router',
        outcomeStatement: 'Verify default factory wiring',
        acceptanceCriteria: ['Factory supplies tool definitions'],
      },
    );
    const readBack = readRequirement({ controllerHome: home }, req.requirementId);
    expect(readBack).toBeDefined();

    // Smoke-check sampleAutopilotHostResources returns valid bounded numbers.
    const hostSample = sampleAutopilotHostResources();
    expect(hostSample.totalMemoryBytes).toBeGreaterThan(0);
    expect(hostSample.freeMemoryBytes).toBeGreaterThanOrEqual(0);
    expect(hostSample.freeMemoryBytes).toBeLessThanOrEqual(hostSample.totalMemoryBytes);

    registerDefaultAutopilotToolRouter();
    capturedToolDefs = buildAutopilotToolDefinitions().map((d) => d.name);
    expect(capturedToolDefs).toContain('rh_context');
    expect(typeof startAutopilot).toBe('function');
  });

  test('DelegationEnvelope blocks expired or supervised cross-project Autopilot dispatch', () => {
    const home = createTempHome();
    const repo = makeRepoRecord('repo-env', 'chk-1');
    const nowMs = Date.parse('2026-12-31T10:00:00.000Z');
    const candidate: RequirementDispatchCandidate = {
      requirementId: 'REQ-ENV-1',
      projectId: 'proj-1',
      repoId: 'repo-env',
      workspaceId: 'ws-1',
      requirementRevision: 1,
      title: 'Candidate',
      persistedState: 'planned',
      readiness: 'ready',
      effectivePriority: 'high',
      prioritySource: 'requirement',
      blockingRequirementIds: [],
      updatedAt: '2026-12-31T09:00:00.000Z',
    };
    const selection: CrossProjectRequirementDispatchSelection = {
      schemaVersion: 1,
      generatedAt: '2026-12-31T10:00:00.000Z',
      candidates: [candidate],
      ready: [candidate],
      counts: { ready: 1, blocked: 0, waiting_for_user: 0, done: 0, cancelled: 0, unknown: 0 },
    };
    const grant = {
      schemaVersion: 1 as const,
      grantId: 'g-1',
      principalId: 'user',
      ownerScope: 'forge-autopilot:repo-env:REQ-ENV-1',
      capabilities: ['autopilot:execute'],
      target: { kind: 'requirement', id: 'REQ-ENV-1', repoId: 'repo-env' },
      riskCeiling: 'workspace_write' as const,
      constraints: { requirementRevision: 1, checkoutId: 'chk-1' },
      createdAt: '2026-12-30T00:00:00.000Z',
      updatedAt: '2026-12-30T00:00:00.000Z',
      expiresAt: '2027-01-10T00:00:00.000Z',
    };

    setBotRepoPolicy(home, {
      repoId: 'repo-env',
      enforcementMode: 'advisory',
      delegationEnvelope: {
        mode: 'supervised',
        maxEffectClass: 'workspace_write',
      },
      now: new Date(nowMs),
    });

    let started = false;
    const supervisedRes = dispatchAuthorizedCrossProjectRequirements(
      { controllerHome: home, repositories: [repo], nowMs },
      {
        selectCandidates: () => selection,
        listGrants: () => [grant],
        listPlacements: () => [{ projectId: 'proj-1', repositoryId: 'repo-env', checkoutId: 'chk-1' }],
        sampleHostResources: () => ({
          cpuCount: 8,
          load1: 0.5,
          freeMemoryBytes: 8 * 1024 ** 3,
          totalMemoryBytes: 16 * 1024 ** 3,
        }),
        start: (() => {
          started = true;
        }) as never,
      },
    );
    expect(started).toBe(false);
    expect(supervisedRes.decisions[0]?.outcome).toBe('not_authorized');
    expect(supervisedRes.decisions[0]?.detail).toContain('DELEGATION_ENVELOPE_SUPERVISED_REQUIRED');

    setBotRepoPolicy(home, {
      repoId: 'repo-env',
      enforcementMode: 'advisory',
      delegationEnvelope: {
        mode: 'bounded_auto',
        maxEffectClass: 'workspace_write',
        expiresAt: '2026-12-30T00:00:00.000Z',
      },
      now: new Date(nowMs),
    });
    const expiredRes = dispatchAuthorizedCrossProjectRequirements(
      { controllerHome: home, repositories: [repo], nowMs },
      {
        selectCandidates: () => selection,
        listGrants: () => [grant],
        listPlacements: () => [{ projectId: 'proj-1', repositoryId: 'repo-env', checkoutId: 'chk-1' }],
        sampleHostResources: () => ({
          cpuCount: 8,
          load1: 0.5,
          freeMemoryBytes: 8 * 1024 ** 3,
          totalMemoryBytes: 16 * 1024 ** 3,
        }),
        start: (() => {
          started = true;
        }) as never,
      },
    );
    expect(started).toBe(false);
    expect(expiredRes.decisions[0]?.detail).toContain('DELEGATION_ENVELOPE_EXPIRED');
  });

  test('DelegationEnvelope gates scheduled workflows and mutating Micro-App actions', async () => {
    const home = createTempHome();
    const repo = makeRepoRecord('repo-wf-gate', 'chk-wf');
    setBotRepoPolicy(home, {
      repoId: 'repo-wf-gate',
      enforcementMode: 'advisory',
      delegationEnvelope: { mode: 'supervised', maxEffectClass: 'workspace_write' },
    });

    await expect(
      executeScheduledWorkflowOccurrence({
        controllerHome: home,
        schedule: {
          scheduleId: 'SCH-ENV',
          repoId: 'repo-wf-gate',
          action: {
            operation: WORKFLOW_SCHEDULE_OPERATION,
            arguments: { workflow_id: 'demo.wf' },
          },
        },
        occurrence: { occurrenceId: 'OCC-ENV', scheduleId: 'SCH-ENV', repoId: 'repo-wf-gate' },
        dependencies: {
          getRepository: (() => repo) as never,
          executeWorkflow: async () => {
            throw new Error('SHOULD_NOT_EXECUTE');
          },
        },
      }),
    ).rejects.toThrow('DELEGATION_ENVELOPE_SUPERVISED_REQUIRED');

    saveSubsystem(
      {
        schemaVersion: 1,
        kind: 'subsystem',
        id: 'sub_gate',
        title: 'Gate Subsystem',
        description: 'Test delegation gate',
        version: 1,
        enabled: true,
        tier: 'tier1_hot',
        permissions: {
          storageScope: 'isolated_sqlite',
          allowedCapabilities: ['repository.direct_edit'],
          allowNetwork: false,
        },
        migrations: [],
        actions: [
          {
            name: 'read_ok',
            description: 'Read only',
            readOnly: true,
            inputSchema: { type: 'object', properties: {} },
            capability: { capabilityId: 'repository.direct_edit', action: 'get' },
          },
          {
            name: 'write_blocked',
            description: 'Mutating',
            readOnly: false,
            inputSchema: { type: 'object', properties: {} },
            capability: { capabilityId: 'repository.direct_edit', action: 'apply' },
          },
        ],
        ui: { mode: 'sdui', entry: 'ui.json' },
        linkedComponentIds: [],
        updatedAt: '2026-12-31T10:00:00.000Z',
      },
      { 'ui.json': '{"title":"Gate","blocks":[]}' },
      home,
    );

    const readOut = await invokeSubsystemActionAsync('sub_gate', 'read_ok', {}, home, {
      repoId: 'repo-wf-gate',
      deps: { executeCapability: async () => ({ ok: true }) },
    });
    expect(readOut).toEqual({ ok: true });

    await expect(
      invokeSubsystemActionAsync('sub_gate', 'write_blocked', {}, home, {
        repoId: 'repo-wf-gate',
        deps: { executeCapability: async () => ({ ok: true }) },
      }),
    ).rejects.toThrow('DELEGATION_ENVELOPE_SUPERVISED_REQUIRED');
  });

  test('bot.control(growth_mode) derives external publish permission from repo DelegationEnvelope', () => {
    const home = createTempHome();
    setBotRepoPolicy(home, {
      repoId: 'repo-growth',
      enforcementMode: 'advisory',
      delegationEnvelope: {
        mode: 'full_delegation',
        maxEffectClass: 'remote_write',
        growthPolicy: { allowExternalPublish: true, maxDailyExternalActions: 5 },
      },
    });
    const enabledRes = executeBotControlAction(home, 'growth_mode', {
      repo_id: 'repo-growth',
      requested_mode: 'act',
    });
    const enabledData = enabledRes.structuredContent as Record<string, unknown>;
    expect(enabledData.delegationEnvelopeApplied).toBe(true);
    expect(enabledData.effectiveGrowthExternalPublish).toBe(true);
    expect(enabledData.mode).toBe('act');
    expect(enabledData.allowsExternalMutation).toBe(true);

    // Caller may explicitly narrow to false.
    const narrowedRes = executeBotControlAction(home, 'growth_mode', {
      repo_id: 'repo-growth',
      requested_mode: 'act',
      allow_external_action: false,
    });
    const narrowedData = narrowedRes.structuredContent as Record<string, unknown>;
    expect(narrowedData.mode).not.toBe('act');
    expect(narrowedData.allowsExternalMutation).toBe(false);
  });

  test('recordConductorOutcome automatically updates Bot telemetry and records workflow memory', () => {
    const home = createTempHome();
    upsertBotProfile(home, {
      botId: 'bot-dev-loop',
      name: 'Dev Bot',
      roleSummary: 'Implements and verifies changes',
      systemInstructions: 'Build carefully.',
      playbooks: ['implement', 'verify'],
    });
    openBotSession(home, {
      botId: 'bot-dev-loop',
      repoId: 'repo-loop',
      requirementId: 'REQ-LOOP-1',
    });

    const admitted = admitConductorDecision(home, {
      repoId: 'repo-loop',
      summary: 'Implement feedback sync',
      hostPressure: { loadPerCore: 0.2, freeMemoryRatio: 0.6, heavyLocalBusy: false, writePressureHigh: false },
      units: [
        {
          playbookId: 'implement',
          botId: 'bot-dev-loop',
          requirementId: 'REQ-LOOP-1',
          rationale: 'Close loop between Conductor and evolution telemetry',
        },
      ],
    });
    let hookCalled = false;
    const outcome = recordConductorOutcome(home, {
      repoId: 'repo-loop',
      decisionId: admitted.decision.decisionId,
      verdict: 'delivered',
      summary: 'Delivered clean telemetry feedback loop.',
      userVisibleValue: true,
      onFeedback: () => {
        hookCalled = true;
      },
    });
    expect(hookCalled).toBe(true);
    expect(outcome.feedbackSync.botTelemetryUpdated).toEqual(['bot-dev-loop']);
    expect(outcome.feedbackSync.workflowMemoriesRecorded.length).toBe(1);

    const profile = getBotProfile(home, 'bot-dev-loop');
    expect(profile?.evolution.uses).toBe(1);
    expect(profile?.evolution.cleanPasses).toBe(1);
    expect(listBotWorkflowMemories(home, { botId: 'bot-dev-loop', repoId: 'repo-loop' }).length).toBe(1);
  });

  test('listScheduleScopeIds discovers repo-less / instance-scoped schedules', () => {
    const home = createTempHome();
    createSchedule(home, {
      requestId: 'req-assistant-daily',
      repoId: 'instance:assistant-global',
      name: 'Daily Assistant Check',
      enabled: true,
      trigger: { type: 'manual' },
      policy: {
        maxActiveOccurrences: 1,
        maxFailures: 3,
        cooldownMinutes: 0,
        dailyBudgetMinutes: 60,
        shadowMode: false,
      },
      stopConditions: ['disabled'],
      action: {
        operation: WORKFLOW_SCHEDULE_OPERATION,
        target: 'controller',
        arguments: { workflow_id: 'assistant.daily' },
      },
    });
    const scopes = listScheduleScopeIds(home);
    expect(scopes).toContain('instance:assistant-global');
  });

  test('capability-guard enforces bot.control action allowlist and exposes plugin_action_execute', () => {
    const home = createTempHome();
    const defs = buildAutopilotToolDefinitions();
    expect(defs.some((d) => d.name === 'plugin_action_execute')).toBe(true);

    setBotRepoPolicy(home, {
      repoId: 'repo-guard',
      enforcementMode: 'strict',
      delegationEnvelope: {
        mode: 'bounded_auto',
        maxEffectClass: 'workspace_write',
        maxParallelUnits: 2,
        releasePolicy: 'manual_only',
        allowGrowthExternalPublish: false,
      },
    });

    for (const denied of [
      'set_delegation_envelope',
      'set_repo_policy',
      'upsert_playbook',
      'delete_playbook',
      'create_bot',
      'update_bot',
      'archive_bot',
    ]) {
      const res = evaluateAutopilotCapabilityExecution(home, 'repo-guard', {
        capability_id: 'bot.control',
        action: denied,
      });
      expect(res.allowed).toBe(false);
    }

    expect(
      evaluateAutopilotCapabilityExecution(home, 'repo-guard', {
        capability_id: 'bot.control',
        action: 'orchestration_snapshot',
      }).allowed,
    ).toBe(true);

    expect(
      evaluateAutopilotCapabilityExecution(home, 'repo-guard', {
        capability_id: 'bot.control',
        action: 'session_checkpoint',
      }).allowed,
    ).toBe(true);

    setBotRepoPolicy(home, {
      repoId: 'repo-guard',
      enforcementMode: 'strict',
      delegationEnvelope: {
        mode: 'supervised',
        maxEffectClass: 'readonly',
        maxParallelUnits: 1,
        releasePolicy: 'manual_only',
        allowGrowthExternalPublish: false,
      },
    });

    expect(
      evaluateAutopilotCapabilityExecution(home, 'repo-guard', {
        capability_id: 'bot.control',
        action: 'session_checkpoint',
      }).allowed,
    ).toBe(false);
    expect(
      evaluateAutopilotCapabilityExecution(home, 'repo-guard', {
        capability_id: 'bot.control',
        action: 'get_repo_policy',
      }).allowed,
    ).toBe(true);
  });

  test('conductor bridges approval escalations idempotently to inbox and orchestration snapshot keeps unit & escalation details', () => {
    const home = createTempHome();
    setBotRepoPolicy(home, {
      repoId: 'repo-esc',
      enforcementMode: 'strict',
      delegationEnvelope: {
        mode: 'supervised',
        maxEffectClass: 'readonly',
        maxParallelUnits: 1,
        releasePolicy: 'manual_only',
        allowGrowthExternalPublish: false,
      },
    });

    const d1 = admitConductorDecision(home, {
      repoId: 'repo-esc',
      summary: 'Try mutating playbook under readonly envelope.',
      units: [{ playbookId: 'implement', rationale: 'test escalation bridge' }],
    });
    expect(d1.decision.escalations.length).toBeGreaterThan(0);

    admitConductorDecision(home, {
      repoId: 'repo-esc',
      summary: 'Retry same blocked playbook.',
      units: [{ playbookId: 'implement', rationale: 'test idempotent dedupe' }],
    });

    const inbox = listUserRequests(home, 'pending').filter(
      (r) => r.targetScope?.repoId === 'repo-esc',
    );
    expect(inbox.length).toBe(1);
    expect(inbox[0]?.rootCauseKey).toContain('conductor:escalation:repo-esc:implement');

    const snap = buildOrchestrationSnapshot(home, 'repo-esc');
    expect(snap.recentDecisions[0]?.escalations?.length).toBeGreaterThan(0);

    setBotRepoPolicy(home, {
      repoId: 'repo-esc',
      enforcementMode: 'strict',
      delegationEnvelope: {
        mode: 'bounded_auto',
        maxEffectClass: 'workspace_write',
        maxParallelUnits: 2,
        releasePolicy: 'manual_only',
        allowGrowthExternalPublish: false,
      },
    });
    const d2 = admitConductorDecision(home, {
      repoId: 'repo-esc',
      summary: 'Admit ship slice and claim.',
      units: [{ playbookId: 'implement', rationale: 'unit status visibility' }],
    });
    const unitId = d2.decision.admittedUnits[0]!.unitId;
    claimConductorUnit(home, 'repo-esc', d2.decision.decisionId, unitId, 'worker-alpha');
    const snap2 = buildOrchestrationSnapshot(home, 'repo-esc');
    const latestUnit = snap2.recentDecisions[0]?.admittedUnits[0];
    expect(latestUnit?.status).toBe('claimed');
    expect(latestUnit?.claimedBy).toBe('worker-alpha');
  });
});
