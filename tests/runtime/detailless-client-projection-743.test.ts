import { describe, expect, test } from 'bun:test';
import {
  CLIENT_PRIMARY_DESTINATIONS,
  CLIENT_UTILITY_DESTINATIONS,
  assertMobileReadyClientPayload,
} from '../../packages/protocols/client';
import type { RoutableModelCandidate } from '../../src/runtime/autopilot/model-routing';
import {
  createBotDelegationPlan,
  projectActivityAndProjects,
  projectDetaillessInbox,
  projectDetaillessTask,
  type CanonicalRequirementProjectionInput,
} from '../../src/runtime/control-plane/facade/detailless-client-projection';

const MODEL_CANDIDATES: RoutableModelCandidate[] = [
  {
    providerId: 'openai',
    modelId: 'gpt-5-mini',
    protocol: 'responses',
    endpoint: 'https://api.openai.test/v1',
    credentialBindingRef: 'cred:openai:default',
    quotaState: 'available',
    availability: 'ready',
    capabilities: {
      speed: { declared: 0.95 },
      cost: { declared: 0.95 },
      coding: { declared: 0.7 },
      instructionFollowing: { declared: 0.85 },
      toolUse: { declared: 0.85 },
      vision: false,
      contextWindow: 128_000,
    },
  },
  {
    providerId: 'anthropic',
    modelId: 'claude-sonnet',
    protocol: 'anthropic_messages',
    endpoint: 'https://api.anthropic.test/v1',
    credentialBindingRef: 'cred:anthropic:default',
    quotaState: 'available',
    availability: 'ready',
    capabilities: {
      speed: { declared: 0.65 },
      cost: { declared: 0.55 },
      coding: { declared: 0.96, observed: 0.95, sampleCount: 15 },
      reasoning: { declared: 0.94 },
      toolUse: { declared: 0.95 },
      vision: true,
      contextWindow: 200_000,
    },
  },
];

describe('Detailless Client Projection & Bot Delegation (#743 / #649)', () => {
  test('declares Bot · Activity · Project · Inbox + separate Settings IA and enforces mobile-ready boundary', () => {
    expect([...CLIENT_PRIMARY_DESTINATIONS]).toEqual(['bot', 'activity', 'project', 'inbox']);
    expect([...CLIENT_UTILITY_DESTINATIONS]).toEqual(['settings']);

    expect(() => assertMobileReadyClientPayload({ endpoint: 'http://localhost:8787/api' })).toThrow(
      'CLIENT_MOBILE_BOUNDARY_VIOLATION',
    );
    expect(() => assertMobileReadyClientPayload({ path: '/Users/greyson/DevProjects/forge' })).toThrow(
      'CLIENT_MOBILE_BOUNDARY_VIOLATION',
    );
    expect(() => assertMobileReadyClientPayload({ storage: 'macOS Keychain' })).toThrow(
      'CLIENT_MOBILE_BOUNDARY_VIOLATION',
    );
  });

  test('projects progressive disclosure (L0/L1 default; L2/L3/L4 only on demand)', () => {
    const input: CanonicalRequirementProjectionInput = {
      requirementId: 'req-101',
      projectId: 'proj-forge',
      projectDisplayName: 'Forge',
      title: 'Implement Detailless projection',
      goal: 'Deliver canonical Detailless projection without exposing internal noise',
      status: 'in_progress',
      progressSummary: 'Running verification suite',
      runtimeActive: true,
      remainingWorkCount: 1,
      acceptedEvidenceCount: 2,
      evidenceRefs: ['ev:check-1'],
      activeRun: {
        runId: 'run-42',
        status: 'running',
        currentPlanId: 'plan-7',
        lastSummary: 'Verifying projection contract',
        evidenceRefs: ['ev:check-2'],
        usage: { totalTokens: 1200, turns: 2, toolCalls: 5 },
        updatedAt: '2026-12-09T06:00:00Z',
      },
      activeProcessId: 'proc-9',
      routeProviderId: 'anthropic',
      routeModelId: 'claude-sonnet',
      routePrecedence: 'auto_policy',
      timeline: [{ timestamp: '2026-12-09T05:59:00Z', actor: 'autopilot', summary: 'Started run-42' }],
      logRefs: ['log:run-42:stdout'],
      updatedAt: '2026-12-09T05:58:00Z',
    };

    const l1 = projectDetaillessTask(input);
    expect(l1.disclosureLevel).toBe('L1_summary');
    expect(l1.l0Result.evidenceCount).toBe(2);
    expect(l1.l1Summary?.currentStage).toBe('Verifying projection contract');
    expect(l1.l2Plan).toBeUndefined();
    expect(l1.l3Timeline).toBeUndefined();
    expect(l1.l4Diagnostics).toBeUndefined();

    const l4 = projectDetaillessTask(input, 'L4_diagnostics');
    expect(l4.l2Plan?.planId).toBe('plan-7');
    expect(l4.l3Timeline).toHaveLength(1);
    expect(l4.l4Diagnostics?.toolCalls).toBe(5);
    expect(l4.l4Diagnostics?.routeModelId).toBe('claude-sonnet');
  });

  test('projects Activity and Project bidirectionally and separates active Requirement from actually running work', () => {
    const inputs: CanonicalRequirementProjectionInput[] = [
      {
        requirementId: 'req-running',
        runtimeActive: true,
        projectId: 'proj-alpha',
        projectDisplayName: 'Alpha',
        title: 'Ship API migration',
        status: 'in_progress',
        activeRun: {
          runId: 'run-1',
          status: 'running',
          evidenceRefs: [],
          usage: { totalTokens: 500, turns: 1, toolCalls: 2 },
          updatedAt: '2026-12-09T06:05:00Z',
        },
        updatedAt: '2026-12-09T06:05:00Z',
      },
      {
        requirementId: 'req-idle-open',
        projectId: 'proj-alpha',
        projectDisplayName: 'Alpha',
        title: 'Backlog open requirement',
        status: 'open',
        activeRun: null,
        updatedAt: '2026-12-09T06:04:00Z',
      },
    ];

    const { activity, projects } = projectActivityAndProjects(inputs);
    expect(activity).toHaveLength(2);
    expect(activity[0]!.navigationRef).toEqual({
      taskRef: 'req:req-running',
      projectId: 'proj-alpha',
      requirementId: 'req-running',
      activeRunId: 'run-1',
    });
    expect(activity[0]!.actuallyRunning).toBe(true);
    expect(activity[0]!.executionState).toBe('running');

    expect(activity[1]!.requirementActive).toBe(true);
    expect(activity[1]!.actuallyRunning).toBe(false);
    expect(activity[1]!.executionState).toBe('idle_requirement');

    expect(projects).toHaveLength(1);
    expect(projects[0]!.activeRequirementCount).toBe(2);
    expect(projects[0]!.actuallyRunningCount).toBe(1);
    expect(projects[0]!.taskRefs).toEqual(['req:req-running', 'req:req-idle-open']);
  });

  test('projects Inbox with delivery/decision/failure only and deduplicates repeated signals', () => {
    const inbox = projectDetaillessInbox([
      {
        eventId: 'ev-noise-1',
        kind: 'tool_log',
        taskRef: 'req:req-1',
        title: 'Ran git status',
        summary: 'clean',
        timestamp: '2026-12-09T06:00:00Z',
      },
      {
        eventId: 'ev-noise-2',
        kind: 'retry',
        taskRef: 'req:req-1',
        title: 'Retrying transient 429',
        summary: 'attempt 2',
        timestamp: '2026-12-09T06:00:05Z',
      },
      {
        eventId: 'ev-noise-3',
        kind: 'failure',
        transientRetry: true,
        taskRef: 'req:req-1',
        title: 'Transient timeout',
        summary: 'auto retrying',
        timestamp: '2026-12-09T06:00:10Z',
      },
      {
        eventId: 'ev-dec-1',
        kind: 'decision',
        dedupeKey: 'decision:req-1:deploy',
        taskRef: 'req:req-1',
        projectId: 'proj-alpha',
        requirementId: 'req-1',
        title: 'Approve production cutover',
        summary: 'Candidate B verified',
        actionRequired: 'approve_or_reject',
        timestamp: '2026-12-09T06:01:00Z',
      },
      {
        eventId: 'ev-dec-2',
        kind: 'decision',
        dedupeKey: 'decision:req-1:deploy',
        taskRef: 'req:req-1',
        projectId: 'proj-alpha',
        requirementId: 'req-1',
        title: 'Approve production cutover',
        summary: 'Candidate B verified (reminder)',
        actionRequired: 'approve_or_reject',
        timestamp: '2026-12-09T06:02:00Z',
      },
      {
        eventId: 'ev-del-1',
        kind: 'delivery',
        taskRef: 'req:req-2',
        projectId: 'proj-alpha',
        requirementId: 'req-2',
        title: 'PR ready for review',
        summary: 'All checks passed',
        timestamp: '2026-12-09T06:03:00Z',
      },
    ]);

    expect(inbox).toHaveLength(2);
    expect(inbox[0]!.category).toBe('delivery');
    expect(inbox[1]!.category).toBe('decision');
    expect(inbox[1]!.occurrenceCount).toBe(2);
    expect(inbox[1]!.summary).toBe('Candidate B verified (reminder)');
  });

  test('supports Bot delegation without forced project or model selection and survives disconnect', () => {
    const autoReceipt = createBotDelegationPlan({
      goal: 'Summarize today inbox deliveries',
      candidates: MODEL_CANDIDATES,
      nowIso: '2026-12-09T06:10:00Z',
    });
    expect(autoReceipt.projectId).toBeUndefined();
    expect(autoReceipt.projectAssignedByUser).toBe(false);
    expect(autoReceipt.selectedModelId).toBe('gpt-5-mini');
    expect(autoReceipt.routePrecedence).toBe('auto_policy');
    expect(autoReceipt.survivesClientDisconnect).toBe(true);
    expect(autoReceipt.taskRef).toMatch(/^task:/);

    const codingOverride = createBotDelegationPlan({
      goal: 'Refactor client sidebar navigation',
      projectId: 'proj-forge',
      requirementId: 'req-649',
      workType: 'coding',
      candidates: MODEL_CANDIDATES,
      explicitOneOffChoice: { modelId: 'claude-sonnet', mode: 'strict_pin' },
      nowIso: '2026-12-09T06:11:00Z',
    });
    expect(codingOverride.projectAssignedByUser).toBe(true);
    expect(codingOverride.taskRef).toBe('req:req-649');
    expect(codingOverride.selectedModelId).toBe('claude-sonnet');
    expect(codingOverride.routePrecedence).toBe('explicit_one_off');
    expect(codingOverride.selectionMode).toBe('strict_pin');
  });
  test('projects truthful terminal/waiting states and never marks cancelled or un-evidenced runs as completed', () => {
    const cancelled = projectDetaillessTask({
      requirementId: 'req-cancel',
      projectId: 'proj-alpha',
      projectDisplayName: 'Alpha',
      title: 'Cancelled migration',
      status: 'cancelled',
      activeRun: {
        runId: 'run-c',
        status: 'cancelled',
        evidenceRefs: [],
        usage: { totalTokens: 100, turns: 1, toolCalls: 1 },
        updatedAt: '2026-12-09T06:20:00Z',
      },
      updatedAt: '2026-12-09T06:20:00Z',
    });
    expect(cancelled.executionState).toBe('cancelled');
    expect(cancelled.actuallyRunning).toBe(false);

    const paused = projectDetaillessTask({
      requirementId: 'req-pause',
      projectId: 'proj-alpha',
      projectDisplayName: 'Alpha',
      title: 'Paused migration',
      status: 'in_progress',
      activeRun: {
        runId: 'run-p',
        status: 'paused',
        evidenceRefs: [],
        usage: { totalTokens: 100, turns: 1, toolCalls: 1 },
        updatedAt: '2026-12-09T06:21:00Z',
      },
      updatedAt: '2026-12-09T06:21:00Z',
    });
    expect(paused.executionState).toBe('paused');

    const queued = projectDetaillessTask({
      requirementId: 'req-queue',
      projectId: 'proj-alpha',
      projectDisplayName: 'Alpha',
      title: 'Queued migration',
      status: 'queued',
      updatedAt: '2026-12-09T06:22:00Z',
    });
    expect(queued.executionState).toBe('queued');

    const record: CanonicalRequirementProjectionInput = {
      requirementId: 'req-unverified',
      title: 'Run history',
      status: 'in_progress',
      updatedAt: '2026-12-09T06:23:00Z',
    };
    for (const status of ['completed', 'cancelled', 'running'] as const) {
      for (const evidenceRefs of [[], ['ev:result']]) {
        const activeRun = {
          runId: 'run-u',
          status,
          evidenceRefs,
          usage: { totalTokens: 0, turns: 2, toolCalls: 3 },
          updatedAt: record.updatedAt,
        };
        const task = projectDetaillessTask({ ...record, activeRun });
        expect(task.executionState).toBe(status === 'running' ? 'unknown' : 'idle_requirement');
        expect(task.actuallyRunning).toBe(false);
        expect(task.requirementActive).toBe(true);
        expect(projectDetaillessTask({ ...record, activeRun, status: 'completed' }).executionState).toBe('completed');
        expect(projectDetaillessTask({ ...record, activeRun, pendingDecisionTitle: 'Review' }).executionState).toBe(
          'waiting_decision',
        );
      }
    }

    const closedWithoutEvidence = projectDetaillessTask({
      requirementId: 'req-closed-empty',
      projectId: 'proj-alpha',
      projectDisplayName: 'Alpha',
      title: 'Closed without evidence',
      status: 'closed',
      activeRun: null,
      updatedAt: '2026-12-09T06:24:00Z',
    });
    expect(closedWithoutEvidence.executionState).toBe('unknown');
  });
});
