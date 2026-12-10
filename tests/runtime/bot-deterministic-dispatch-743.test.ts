import { describe, expect, test } from 'bun:test';
import type { RoutableModelCandidate } from '../../src/runtime/autopilot/model-routing';
import {
  resolveBotCommandDeterministically,
  type ProjectDeliveryRegistryEntry,
} from '../../src/runtime/control-plane/facade/bot-deterministic-dispatch';

const CANDIDATES: RoutableModelCandidate[] = [
  {
    providerId: 'openai',
    modelId: 'gpt-5-mini',
    protocol: 'responses',
    endpoint: 'https://api.openai.test/v1',
    credentialBindingRef: 'cred-openai-1',
    quotaState: 'available',
    availability: 'ready',
    capabilities: {
      speed: { declared: 0.95 },
      cost: { declared: 0.95 },
      coding: { declared: 0.72 },
      instructionFollowing: { declared: 0.88 },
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
    credentialBindingRef: 'cred-anthropic-1',
    quotaState: 'available',
    availability: 'ready',
    capabilities: {
      speed: { declared: 0.65 },
      cost: { declared: 0.55 },
      coding: { declared: 0.96, observed: 0.95, sampleCount: 12 },
      reasoning: { declared: 0.94 },
      toolUse: { declared: 0.95 },
      vision: true,
      contextWindow: 200_000,
    },
  },
];

function buildProjects(): ProjectDeliveryRegistryEntry[] {
  return [
    {
      projectId: 'leafspan',
      displayName: 'Leafspan',
      aliases: ['leafspan', 'leaf'],
      authority: {
        projectId: 'leafspan',
        authorityKind: 'github_issues_and_matrix',
        anchorRef: 'Leafspan #36/#37/#44',
        issueRefs: ['#36', '#37', '#44'],
      },
      activeTarget: {
        targetId: 'leafspan-matrix-v1',
        title: 'Leafspan #36/#37/#44 Delivery',
        mode: 'frozen_release',
        frozen: true,
        authority: {
          projectId: 'leafspan',
          authorityKind: 'github_issues_and_matrix',
          anchorRef: 'Leafspan #36/#37/#44',
          issueRefs: ['#36', '#37', '#44'],
        },
        items: [
          {
            id: 'case-042',
            title: 'Regression case 042',
            priority: 'P0',
            inScope: true,
            isBlockingDefect: false,
            stage: 'interaction_acceptance',
            status: 'remaining',
          },
          {
            id: 'case-017',
            title: 'Regression case 017',
            priority: 'P0',
            inScope: true,
            isBlockingDefect: false,
            stage: 'interaction_acceptance',
            status: 'remaining',
          },
        ],
      },
    },
    {
      projectId: 'avela',
      displayName: 'Avela',
      aliases: ['avela', 'yaozhunshi', '药准时'],
      authority: {
        projectId: 'avela',
        authorityKind: 'forge_requirement_and_markdown_ledger',
        anchorRef: 'Avela 1.0.6 Release Ledger',
        ledgerPaths: ['docs/releases/1.0.6.md'],
      },
      activeTarget: {
        targetId: 'avela-1.0.6',
        title: 'Avela 1.0.6 Frozen Release',
        mode: 'frozen_release',
        frozen: true,
        authority: {
          projectId: 'avela',
          authorityKind: 'forge_requirement_and_markdown_ledger',
          anchorRef: 'Avela 1.0.6 Release Ledger',
          ledgerPaths: ['docs/releases/1.0.6.md'],
        },
        items: [
          {
            id: 'avela-defect-41',
            title: 'Blocking reminder defect',
            priority: 'P0',
            inScope: true,
            isBlockingDefect: true,
            stage: 'development',
            status: 'remaining',
          },
        ],
      },
      activeRunSummary: {
        runId: 'run-avela-active',
        scopeKind: 'project',
        scopeKey: 'project:avela',
        status: 'running',
        targetRevision: 3,
        requiresReapproval: false,
        processReconciliationPending: false,
        deliveryProgress: {
          targetId: 'avela-1.0.6',
          mode: 'frozen_release',
          outcome: 'dispatch_next',
          authorityKind: 'forge_requirement_and_markdown_ledger',
          activeDeliveryItemId: 'avela-defect-41',
          counts: { remaining: 1, blocked: 0, unknown: 0, accepted: 0, deferredOutOfScope: 0 },
          deferredCount: 0,
          unverifiedAcceptanceIds: [],
          shouldStop: false,
        },
        evidenceRefs: [],
        evidenceTruncatedCount: 0,
        usage: { totalTokens: 200, turns: 1, toolCalls: 1 },
        createdAt: '2026-12-10T10:00:00Z',
        updatedAt: '2026-12-10T10:05:00Z',
      },
    },
  ];
}

describe('Deterministic Bot Command Dispatch & Zero-Model Overhead (#743 / #723)', () => {
  test('"Continue Leafspan" from no selected project resolves finite target, authority, and next item deterministically', () => {
    const projects = buildProjects();
    const r1 = resolveBotCommandDeterministically({
      utterance: 'Continue Leafspan',
      projects,
      candidates: CANDIDATES,
      nowIso: '2026-12-10T16:30:00Z',
    });
    const r2 = resolveBotCommandDeterministically({
      utterance: 'Continue Leafspan',
      projects,
      candidates: CANDIDATES,
      nowIso: '2026-12-10T16:30:00Z',
    });

    expect(r1.intent).toBe('continue_delivery');
    expect(r1.resolvedProjectId).toBe('leafspan');
    expect(r1.projectAssignedByUser).toBe(false);
    expect(r1.authority?.authorityKind).toBe('github_issues_and_matrix');
    expect(r1.deliveryResolution?.nextItem?.id).toBe('case-017');
    expect(r2.deliveryResolution?.nextItem?.id).toBe('case-017');
    expect(r1.delegationReceipt?.selectedModelId).toBe('gpt-5-mini');
    expect(r1.overhead.pathKind).toBe('model_routed_delegation');
    expect(r1.overhead.modelCallsUsed).toBe(1);
  });

  test('suppresses duplicate dispatch with zero model calls when active run already owns the delivery item', () => {
    const projects = buildProjects();
    const res = resolveBotCommandDeterministically({
      utterance: '继续 Avela',
      projects,
      candidates: CANDIDATES,
    });

    expect(res.intent).toBe('continue_delivery');
    expect(res.resolvedProjectId).toBe('avela');
    expect(res.authority?.authorityKind).toBe('forge_requirement_and_markdown_ledger');
    expect(res.deliveryResolution?.outcome).toBe('already_running');
    expect(res.deliveryResolution?.activeRunIds).toEqual(['run-avela-active']);
    expect(res.delegationReceipt).toBeUndefined();
    expect(res.overhead).toEqual({
      pathKind: 'deterministic_zero_model',
      modelCallsUsed: 0,
      modelCallsAvoided: 1,
      toolCallsUsed: 0,
      estimatedPromptTokens: 0,
    });
  });

  test('status, result, and control paths execute deterministically with zero model calls and exact-revision approval flags', () => {
    const projects = buildProjects();

    const status = resolveBotCommandDeterministically({
      utterance: 'Leafspan status',
      projects,
      candidates: CANDIDATES,
    });
    expect(status.intent).toBe('status_query');
    expect(status.resolvedProjectId).toBe('leafspan');
    expect(status.overhead.modelCallsUsed).toBe(0);
    expect(status.overhead.modelCallsAvoided).toBe(1);
    expect(status.overhead.estimatedPromptTokens).toBe(0);
    expect(status.summary).toContain('remaining=2');

    const pause = resolveBotCommandDeterministically({
      utterance: '暂停 Avela',
      projects,
      candidates: CANDIDATES,
    });
    expect(pause.intent).toBe('control_pause');
    expect(pause.controlAction).toEqual({
      action: 'pause',
      targetRunId: 'run-avela-active',
      targetRevision: 3,
      requiresExactRevisionApproval: false,
    });
    expect(pause.overhead.modelCallsUsed).toBe(0);

    const accept = resolveBotCommandDeterministically({
      utterance: '验收 Avela',
      projects,
      candidates: CANDIDATES,
    });
    expect(accept.intent).toBe('control_accept');
    expect(accept.controlAction?.requiresExactRevisionApproval).toBe(true);
    expect(accept.controlAction?.targetRevision).toBe(3);
    expect(accept.overhead.modelCallsUsed).toBe(0);
  });
});
