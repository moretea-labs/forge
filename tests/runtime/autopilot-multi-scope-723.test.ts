import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publishProjectBroadcast } from '../../src/runtime/control-plane/project-broadcast';
import {
  authorizeScopedAutopilot,
  cancelScopedAutopilot,
  executeScopedAutopilotTurn,
  pauseScopedAutopilot,
  readScopedAutopilotRun,
  reconcileScopedAutopilotUnknownEffect,
  resumeScopedAutopilot,
  startScopedAutopilot,
  type AutopilotScopeTarget,
} from '../../src/runtime/autopilot/multi-scope';
import type { ModelRoutingRequest, RoutableModelCandidate } from '../../src/runtime/autopilot/model-routing';

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-723-autopilot-'));
  dirs.push(dir);
  return dir;
}

const PROVIDERS: Record<'provider_a' | 'provider_b', RoutableModelCandidate> = {
  provider_a: {
    providerId: 'provider_a_chat',
    modelId: 'model-alpha',
    protocol: 'chat_completions',
    endpoint: 'https://provider-a.example.invalid/v1',
    credentialBindingRef: 'cred_a',
    quotaState: 'available',
    availability: 'ready',
    capabilities: { coding: { declared: 0.9 }, reliability: { declared: 0.9 } },
  },
  provider_b: {
    providerId: 'provider_b_resp',
    modelId: 'model-beta',
    protocol: 'responses',
    endpoint: 'https://provider-b.example.invalid/v1',
    credentialBindingRef: 'cred_b',
    quotaState: 'available',
    availability: 'ready',
    capabilities: { coding: { declared: 0.92 }, reliability: { declared: 0.95 } },
  },
};

function makeTargets(suffix: string): Record<'project' | 'requirement' | 'plan', AutopilotScopeTarget> {
  return {
    project: {
      kind: 'project',
      projectId: `proj_${suffix}`,
      repoId: `repo_${suffix}`,
      checkoutId: `chk_${suffix}`,
      projectRevision: 1,
    },
    requirement: {
      kind: 'requirement',
      projectId: `proj_${suffix}`,
      repoId: `repo_${suffix}`,
      checkoutId: `chk_${suffix}`,
      requirementId: `req_${suffix}`,
      requirementRevision: 2,
    },
    plan: {
      kind: 'plan',
      projectId: `proj_${suffix}`,
      repoId: `repo_${suffix}`,
      checkoutId: `chk_${suffix}`,
      planId: `plan_${suffix}`,
      requirementId: `req_${suffix}`,
      requirementRevision: 2,
      planRevision: 3,
    },
  };
}

describe('Forge Native Autopilot multi-scope matrix (#723)', () => {
  test('2-Provider x 3-Scope matrix executes, persists delivery identity & broadcast context, and completes', async () => {
    for (const providerKey of ['provider_a', 'provider_b'] as const) {
      const candidate = PROVIDERS[providerKey];
      for (const scopeKind of ['project', 'requirement', 'plan'] as const) {
        const home = tempHome();
        const target = makeTargets(`${providerKey}_${scopeKind}`)[scopeKind];

        if (target.projectId) {
          publishProjectBroadcast(home, {
            projectId: target.projectId,
            audience: { kind: 'autopilot' },
            type: 'fact',
            epistemicKind: 'fact',
            title: 'P0 priority',
            summary: 'Focus on P0 verification',
            author: { kind: 'system', id: 'ctrl_1' },
            provenance: { source: 'controller' },
            idempotencyKey: `bcast_${providerKey}_${scopeKind}`,
          });
        }

        authorizeScopedAutopilot({
          controllerHome: home,
          target,
          confirmAuthorization: true,
          policy: {
            endpoint: candidate.endpoint,
            protocol: candidate.protocol === 'responses' ? 'responses' : 'chat_completions',
            model: candidate.modelId,
            maxTotalTokens: 10_000,
            maxTurns: 4,
            maxToolCalls: 8,
          },
        });

        const routingRequest: ModelRoutingRequest = {
          workType: 'coding',
          candidates: [PROVIDERS.provider_a, PROVIDERS.provider_b],
          explicitOneOffChoice: {
            providerId: candidate.providerId,
            modelId: candidate.modelId,
            mode: 'strict_pin',
          },
        };

        const started = startScopedAutopilot({
          controllerHome: home,
          target,
          routingRequest,
          deliveryIdentity: {
            sourceRevision: 'rev_abc123',
            buildId: 'build_42',
            artifactDigest: 'sha256:deadbeef',
            runningVersion: '1.2.3',
          },
        });
        expect(started.value.status).toBe('running');
        const expectedProtocol = candidate.protocol === 'responses' ? 'responses' : 'chat_completions';
        expect(started.value.policy.protocol).toBe(expectedProtocol);
        expect(started.value.deliveryIdentity?.buildId).toBe('build_42');
        expect(started.value.advisoryBroadcastIds.length).toBe(1);

        const turn = await executeScopedAutopilotTurn({
          controllerHome: home,
          repoId: target.repoId,
          scopeKey: started.value.scopeKey,
          capabilityProfile: candidate.capabilities,
          modelRound: async (args) => {
            expect(args.protocol).toBe(expectedProtocol);
            expect(args.model).toBe(candidate.modelId);
            return {
              usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 },
              decision: {
                action: 'complete',
                summary: `${providerKey} completed ${scopeKind}`,
                evidenceRefs: [`ev_${providerKey}_${scopeKind}`],
              },
            };
          },
        });

        expect(turn.record.value.status).toBe('completed');
        expect(turn.record.value.usage.totalTokens).toBe(150);
        expect(turn.updatedProfile?.reliability).not.toBe('unknown');
      }
    }
  });

  test('suppresses overlapping scopes and enforces #725 resource claim conflict arbitration', () => {
    const home = tempHome();
    const targets = makeTargets('overlap');

    authorizeScopedAutopilot({
      controllerHome: home,
      target: targets.project,
      confirmAuthorization: true,
    });
    startScopedAutopilot({
      controllerHome: home,
      target: targets.project,
      resourceClaims: [{ resourceKey: 'path:chk_overlap:src/a.ts', mode: 'write' }],
    });

    expect(() =>
      authorizeScopedAutopilot({
        controllerHome: home,
        target: targets.requirement,
        confirmAuthorization: true,
      }),
    ).toThrow(/AUTOPILOT_OVERLAPPING_SCOPE_ACTIVE/);

    expect(() =>
      authorizeScopedAutopilot({
        controllerHome: home,
        target: targets.plan,
        confirmAuthorization: true,
      }),
    ).toThrow(/AUTOPILOT_OVERLAPPING_SCOPE_ACTIVE/);

    // Independent project/repo with conflicting exclusive claim on same resource key is blocked
    const otherTarget: AutopilotScopeTarget = {
      kind: 'requirement',
      projectId: 'proj_other',
      repoId: targets.project.repoId,
      checkoutId: 'chk_overlap',
      requirementId: 'req_other',
      requirementRevision: 1,
    };
    cancelScopedAutopilot(home, targets.project.repoId, 'project:proj_overlap');

    const reqA = makeTargets('res_a').requirement;
    const reqB: AutopilotScopeTarget = {
      kind: 'requirement',
      projectId: 'proj_res_a',
      repoId: 'repo_res_a',
      checkoutId: 'chk_res_a',
      requirementId: 'req_res_b',
      requirementRevision: 2,
    };
    authorizeScopedAutopilot({ controllerHome: home, target: reqA, confirmAuthorization: true });
    startScopedAutopilot({
      controllerHome: home,
      target: reqA,
      resourceClaims: [{ resourceKey: 'host-service:ios-simulator-test', mode: 'exclusive' }],
    });
    authorizeScopedAutopilot({ controllerHome: home, target: reqB, confirmAuthorization: true });
    expect(() =>
      startScopedAutopilot({
        controllerHome: home,
        target: reqB,
        resourceClaims: [{ resourceKey: 'host-service:ios-simulator-test', mode: 'exclusive' }],
      }),
    ).toThrow(/AUTOPILOT_RESOURCE_CLAIM_CONFLICT/);
    void otherTarget;
  });

  test('handles unknown-effect reconciliation, safe provider switch on resume, checkpoint, budget, and denies scope expansion/destructive actions', async () => {
    const home = tempHome();
    const target = makeTargets('safety').plan;

    authorizeScopedAutopilot({
      controllerHome: home,
      target,
      confirmAuthorization: true,
      policy: {
        endpoint: PROVIDERS.provider_a.endpoint,
        protocol: 'chat_completions',
        model: PROVIDERS.provider_a.modelId,
        maxTotalTokens: 1_000,
        maxTurns: 5,
        maxToolCalls: 5,
        checkpointPlanIds: [target.kind === 'plan' ? target.planId : ''],
      },
    });
    const started = startScopedAutopilot({ controllerHome: home, target });

    // 1. Scope expansion / destructive action is blocked without implicit authorization
    const blocked = await executeScopedAutopilotTurn({
      controllerHome: home,
      repoId: target.repoId,
      scopeKey: started.value.scopeKey,
      modelRound: async () => ({
        action: { toolName: 'execute_command', commandText: 'git push origin main', risk: 'remote_write' },
      }),
    });
    expect(blocked.record.value.status).toBe('blocked');
    expect(blocked.record.value.stopReason).toBe('AUTOPILOT_IMPLICIT_AUTHORIZATION_DENIED');

    // Resume and test plan scope expansion
    resumeScopedAutopilot({ controllerHome: home, repoId: target.repoId, scopeKey: started.value.scopeKey });
    const planExpanded = await executeScopedAutopilotTurn({
      controllerHome: home,
      repoId: target.repoId,
      scopeKey: started.value.scopeKey,
      modelRound: async () => ({
        action: { toolName: 'plan_edit', targetPlanId: 'plan_other' },
      }),
    });
    expect(planExpanded.record.value.status).toBe('blocked');
    expect(planExpanded.record.value.stopReason).toBe('AUTOPILOT_PLAN_SCOPE_EXPANSION_DENIED');

    // 2. Unknown external effect pauses run and blocks model switch until reconciled
    resumeScopedAutopilot({ controllerHome: home, repoId: target.repoId, scopeKey: started.value.scopeKey });
    const unknownTurn = await executeScopedAutopilotTurn({
      controllerHome: home,
      repoId: target.repoId,
      scopeKey: started.value.scopeKey,
      modelRound: async () => ({
        usage: { totalTokens: 100 },
        action: { toolName: 'execute_command', pendingProcessId: 'proc_unknown_1' },
      }),
    });
    expect(unknownTurn.record.value.status).toBe('paused');
    expect(unknownTurn.record.value.stopReason).toBe('process_terminal_unconfirmed:proc_unknown_1');

    expect(() =>
      resumeScopedAutopilot({
        controllerHome: home,
        repoId: target.repoId,
        scopeKey: started.value.scopeKey,
        nextPolicy: {
          endpoint: PROVIDERS.provider_b.endpoint,
          protocol: 'responses',
          model: PROVIDERS.provider_b.modelId,
        },
      }),
    ).toThrow(/UNKNOWN_EXTERNAL_EFFECTS_RECONCILE_REQUIRED/);

    // Reconcile unknown effect -> now provider switch on resume succeeds
    reconcileScopedAutopilotUnknownEffect({
      controllerHome: home,
      repoId: target.repoId,
      scopeKey: started.value.scopeKey,
      outcome: 'succeeded',
      evidenceRef: 'proc_unknown_1:exit=0',
    });
    const switched = resumeScopedAutopilot({
      controllerHome: home,
      repoId: target.repoId,
      scopeKey: started.value.scopeKey,
      nextPolicy: {
        endpoint: PROVIDERS.provider_b.endpoint,
        protocol: 'responses',
        model: PROVIDERS.provider_b.modelId,
      },
    });
    expect(switched.value.policy.protocol).toBe('responses');
    expect(switched.value.policy.model).toBe(PROVIDERS.provider_b.modelId);

    // 3. Checkpoint pause + explicit approval + budget pause
    const checkpointTurn = await executeScopedAutopilotTurn({
      controllerHome: home,
      repoId: target.repoId,
      scopeKey: started.value.scopeKey,
      modelRound: async () => ({
        usage: { totalTokens: 100 },
        decision: {
          action: 'continue',
          summary: 'Reached checkpoint',
          currentPlanId: target.kind === 'plan' ? target.planId : undefined,
        },
      }),
    });
    expect(checkpointTurn.record.value.status).toBe('paused');
    expect(checkpointTurn.record.value.stopReason).toBe(
      `human_checkpoint:${target.kind === 'plan' ? target.planId : ''}`,
    );

    expect(() =>
      resumeScopedAutopilot({ controllerHome: home, repoId: target.repoId, scopeKey: started.value.scopeKey }),
    ).toThrow(/AUTOPILOT_CHECKPOINT_ACCEPTANCE_REQUIRED/);

    resumeScopedAutopilot({
      controllerHome: home,
      repoId: target.repoId,
      scopeKey: started.value.scopeKey,
      approvedCheckpointRunId: started.value.runId,
      approvedCheckpointPlanId: target.kind === 'plan' ? target.planId : '',
    });

    const budgetTurn = await executeScopedAutopilotTurn({
      controllerHome: home,
      repoId: target.repoId,
      scopeKey: started.value.scopeKey,
      modelRound: async () => ({
        usage: { totalTokens: 900 },
        decision: { action: 'continue', summary: 'Exhausted budget' },
      }),
    });
    expect(budgetTurn.record.value.status).toBe('paused');
    expect(budgetTurn.record.value.stopReason).toBe('max_total_tokens_reached');

    // Pause / cancel verification
    authorizeScopedAutopilot({
      controllerHome: home,
      target,
      confirmAuthorization: true,
      policy: { maxTotalTokens: 2_000 },
    });
    resumeScopedAutopilot({ controllerHome: home, repoId: target.repoId, scopeKey: started.value.scopeKey });
    const paused = pauseScopedAutopilot(home, target.repoId, started.value.scopeKey);
    expect(paused.value.status).toBe('paused');
    const cancelled = cancelScopedAutopilot(home, target.repoId, started.value.scopeKey);
    expect(cancelled.value.status).toBe('cancelled');
    expect(readScopedAutopilotRun(home, target.repoId, started.value.scopeKey)?.value.status).toBe('cancelled');
  });
});
