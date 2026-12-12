import { executeScopedAutopilotWithNativeRuntime } from '../../src/runtime/autopilot/native-runtime';
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RoutableModelCandidate } from '../../src/runtime/autopilot/model-routing';
import {
  authorizeScopedAutopilot,
  activeScopedAutopilotGrant,
  cancelScopedAutopilot,
  ownerScopeForTarget,
  readScopedAutopilotRun,
  reconcileScopedAutopilotUnknownEffect,
  resumeScopedAutopilot,
  startScopedAutopilot,
  type AutopilotScopeTarget,
} from '../../src/runtime/autopilot/multi-scope';
import { publishProjectBroadcast } from '../../src/runtime/control-plane/project-broadcast';
import { revokeCanonicalGrant } from '../../packages/kernel/identity/api';
import {
  readNativeAgentRun,
  type DirectToolDispatcher,
  type ProviderCredentialRecord,
} from '../../src/runtime/execution/native-agent-runtime';

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-723-639-'));
  dirs.push(dir);
  return dir;
}

const CANDIDATES: RoutableModelCandidate[] = [
  {
    providerId: 'provider_alpha',
    modelId: 'alpha-coder',
    protocol: 'chat_completions',
    endpoint: 'https://alpha.example.invalid/v1',
    credentialBindingRef: 'cred_alpha',
    quotaState: 'available',
    availability: 'ready',
    capabilities: { coding: { declared: 0.94 }, reliability: { declared: 0.92 } },
  },
  {
    providerId: 'provider_beta',
    modelId: 'beta-responses',
    protocol: 'responses',
    endpoint: 'https://beta.example.invalid/v1',
    credentialBindingRef: 'cred_beta',
    quotaState: 'available',
    availability: 'ready',
    capabilities: { coding: { declared: 0.9 }, reliability: { declared: 0.95 } },
  },
];

const CREDENTIALS: ProviderCredentialRecord[] = [
  {
    credentialRef: 'cred_alpha',
    endpoint: 'https://alpha.example.invalid/v1',
    kind: 'api_key',
    secretValue: 'sk-alpha-test',
  },
  {
    credentialRef: 'cred_beta',
    endpoint: 'https://beta.example.invalid/v1',
    kind: 'endpoint_scoped_keychain',
    secretValue: 'sk-beta-test',
  },
];

function makeTools(log: string[], options?: { failCommandOnce?: boolean }): DirectToolDispatcher {
  let commandFailed = false;
  return {
    read_file: async ({ path }) => {
      log.push(`read_file:${path}`);
      return { ok: true, content: 'export const x = 1;' };
    },
    edit_file: async ({ path }) => {
      log.push(`edit_file:${path}`);
      return { ok: true, sha256: 'deadbeef' };
    },
    run_command: async ({ command }) => {
      log.push(`run_command:${command}`);
      if (options?.failCommandOnce && !commandFailed) {
        commandFailed = true;
        throw new Error('TRANSPORT_LOST_MID_COMMAND');
      }
      return { ok: true, exitCode: 0, output: 'ok' };
    },
    run_test: async ({ target }) => {
      log.push(`run_test:${target}`);
      return { ok: true, passed: 3, failed: 0 };
    },
  };
}

function makeTarget(kind: 'project' | 'requirement' | 'plan', suffix: string): AutopilotScopeTarget {
  if (kind === 'project') {
    return {
      kind: 'project',
      projectId: `proj_${suffix}`,
      repoId: `repo_${suffix}`,
      checkoutId: `chk_${suffix}`,
      projectRevision: 1,
    };
  }
  if (kind === 'requirement') {
    return {
      kind: 'requirement',
      projectId: `proj_${suffix}`,
      repoId: `repo_${suffix}`,
      checkoutId: `chk_${suffix}`,
      requirementId: `req_${suffix}`,
      requirementRevision: 2,
    };
  }
  return {
    kind: 'plan',
    projectId: `proj_${suffix}`,
    repoId: `repo_${suffix}`,
    checkoutId: `chk_${suffix}`,
    planId: `plan_${suffix}`,
    requirementId: `req_${suffix}`,
    requirementRevision: 2,
    planRevision: 3,
  };
}

describe('Forge Native Autopilot x Native Agent Runtime integration (#723 + #639)', () => {
  test('an in-flight invocation cannot execute or settle into a replacement scope run', async () => {
    for (const response of ['complete', 'tool_call'] as const) {
      const home = tempHome();
      const target = makeTarget('requirement', response);
      authorizeScopedAutopilot({ controllerHome: home, target, confirmAuthorization: true });
      const started = startScopedAutopilot({ controllerHome: home, target });
      const tools: string[] = [];
      let successorRunId = '';
      await expect(
        executeScopedAutopilotWithNativeRuntime({
          controllerHome: home,
          repoId: target.repoId,
          scopeKey: started.value.scopeKey,
          candidates: [CANDIDATES[0]!],
          credentials: CREDENTIALS,
          directTools: makeTools(tools),
          transport: async () => {
            cancelScopedAutopilot(home, target.repoId, started.value.scopeKey);
            successorRunId = startScopedAutopilot({ controllerHome: home, target }).value.runId;
            return response === 'complete'
              ? { kind: 'complete', summary: 'obsolete response' }
              : { kind: 'tool_call', toolCall: { name: 'edit_file', args: { path: 'src/a.ts', content: 'obsolete' } } };
          },
        }),
      ).rejects.toThrow('AUTOPILOT_RUN_SUPERSEDED');
      const current = readScopedAutopilotRun(home, target.repoId, started.value.scopeKey)!.value;
      expect(current.runId).toBe(successorRunId);
      expect(current.status).toBe('running');
      expect(current.nativeRunId).toBeUndefined();
      expect(tools).toEqual([]);
    }
  });

  test('enforces tool and turn budgets inside the native loop even without provider usage metadata', async () => {
    for (const budget of ['tools', 'turns'] as const) {
      const home = tempHome();
      const target = makeTarget('requirement', budget);
      authorizeScopedAutopilot({
        controllerHome: home,
        target,
        confirmAuthorization: true,
        policy: { maxToolCalls: budget === 'tools' ? 1 : 8, maxTurns: budget === 'turns' ? 1 : 8 },
      });
      const started = startScopedAutopilot({ controllerHome: home, target });
      const tools: string[] = [];
      const result = await executeScopedAutopilotWithNativeRuntime({
        controllerHome: home,
        repoId: target.repoId,
        scopeKey: started.value.scopeKey,
        candidates: [CANDIDATES[0]!],
        credentials: CREDENTIALS,
        directTools: makeTools(tools),
        transport: async () => ({ kind: 'tool_call', toolCall: { name: 'read_file', args: { path: 'src/a.ts' } } }),
      });
      expect(tools).toEqual(['read_file:src/a.ts']);
      expect(result.record.value.status).toBe('paused');
      expect(result.record.value.stopReason).toBe(budget === 'tools' ? 'max_tool_calls_reached' : 'max_turns_reached');
      expect(result.record.value.usage.turns).toBe(1);
      expect(result.record.value.usage.toolCalls).toBe(1);
    }
  });

  test('honors cancellation and grant revocation while a provider turn is in flight without dispatching its tool', async () => {
    for (const control of ['cancel', 'revoke'] as const) {
      const home = tempHome();
      const target = makeTarget('requirement', control);
      authorizeScopedAutopilot({ controllerHome: home, target, confirmAuthorization: true });
      const started = startScopedAutopilot({ controllerHome: home, target });
      const tools: string[] = [];
      const result = await executeScopedAutopilotWithNativeRuntime({
        controllerHome: home,
        repoId: target.repoId,
        scopeKey: started.value.scopeKey,
        candidates: [CANDIDATES[0]!],
        credentials: CREDENTIALS,
        directTools: makeTools(tools),
        transport: async () => {
          if (control === 'cancel') {
            cancelScopedAutopilot(home, target.repoId, started.value.scopeKey);
          } else {
            const grant = activeScopedAutopilotGrant(home, target)!;
            revokeCanonicalGrant(home, {
              grantId: grant.grantId,
              ownerScope: ownerScopeForTarget(target),
              reason: 'revoked during inference',
            });
          }
          return { kind: 'tool_call', toolCall: { name: 'edit_file', args: { path: 'src/a.ts', content: 'changed' } } };
        },
      });
      expect(tools).toEqual([]);
      expect(result.record.value.status).toBe(control === 'cancel' ? 'cancelled' : 'paused');
      expect(result.record.value.stopReason).toBe(
        control === 'cancel' ? 'cancelled_by_user' : 'authorization_expired_or_revoked',
      );
      expect(result.nativeRun?.value.hasUnknownExternalEffects).toBe(false);
      expect(result.nativeRun?.value.pendingToolDispatch).toBeUndefined();
    }
  });

  test('2-Provider x 3-Scope matrix runs Forge-owned read->edit->command->test loop via Native Agent Runtime', async () => {
    for (const provider of CANDIDATES) {
      for (const scopeKind of ['project', 'requirement', 'plan'] as const) {
        const home = tempHome();
        const target = makeTarget(scopeKind, `${provider.providerId}_${scopeKind}`);
        if (target.projectId) {
          publishProjectBroadcast(home, {
            projectId: target.projectId,
            audience: { kind: 'autopilot' },
            type: 'fact',
            epistemicKind: 'fact',
            title: 'P0 context',
            summary: 'Keep loop provider-neutral',
            author: { kind: 'system', id: 'ctrl_1' },
            provenance: { source: 'controller' },
            idempotencyKey: `bcast_${provider.providerId}_${scopeKind}`,
          });
        }

        authorizeScopedAutopilot({
          controllerHome: home,
          target,
          confirmAuthorization: true,
          policy: {
            endpoint: provider.endpoint,
            protocol: provider.protocol === 'responses' ? 'responses' : 'chat_completions',
            model: provider.modelId,
            maxTotalTokens: 10_000,
            maxTurns: 8,
            maxToolCalls: 8,
          },
        });
        const started = startScopedAutopilot({ controllerHome: home, target });
        const toolLog: string[] = [];

        const result = await executeScopedAutopilotWithNativeRuntime({
          controllerHome: home,
          repoId: target.repoId,
          scopeKey: started.value.scopeKey,
          candidates: CANDIDATES,
          credentials: CREDENTIALS,
          override: {
            providerId: provider.providerId,
            modelId: provider.modelId,
            reason: 'matrix_provider_pin',
          },
          directTools: makeTools(toolLog),
          transport: async ({ completedTools }) => {
            if (!completedTools.includes('read_file')) {
              return {
                kind: 'tool_call',
                toolCall: { name: 'read_file', args: { path: 'src/a.ts' } },
                usage: { promptTokens: 40, completionTokens: 10, totalTokens: 50 },
              };
            }
            if (!completedTools.includes('edit_file')) {
              return {
                kind: 'tool_call',
                toolCall: { name: 'edit_file', args: { path: 'src/a.ts', content: 'export const x = 2;' } },
                usage: { promptTokens: 50, completionTokens: 20, totalTokens: 70 },
              };
            }
            if (!completedTools.includes('run_command')) {
              return {
                kind: 'tool_call',
                toolCall: { name: 'run_command', args: { command: 'bun x tsc --noEmit' } },
                usage: { promptTokens: 30, completionTokens: 10, totalTokens: 40 },
              };
            }
            if (!completedTools.includes('run_test')) {
              return {
                kind: 'tool_call',
                toolCall: { name: 'run_test', args: { target: 'tests/a.test.ts' } },
                usage: { promptTokens: 30, completionTokens: 10, totalTokens: 40 },
              };
            }
            return {
              kind: 'complete',
              summary: `Completed ${scopeKind} via ${provider.providerId}`,
              evidenceRef: `ev:${provider.providerId}:${scopeKind}`,
              usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
            };
          },
        });

        expect(result.record.value.status).toBe('completed');
        expect(result.record.value.nativeRunId).toBe(`native_${started.value.runId}`);
        expect(result.record.value.policy.model).toBe(provider.modelId);
        expect(result.record.value.usage.totalTokens).toBe(230);
        expect(result.record.value.usage.toolCalls).toBe(4);
        expect(result.record.value.evidenceRefs).toContain(`ev:${provider.providerId}:${scopeKind}`);
        expect(toolLog).toEqual([
          'read_file:src/a.ts',
          'edit_file:src/a.ts',
          'run_command:bun x tsc --noEmit',
          'run_test:tests/a.test.ts',
        ]);
        expect(result.nativeRun?.value.contextRefs.length).toBe(1);
      }
    }
  });

  test('automatic quota failover switches providers mid-run and preserves restart deduplication with zero double-counted usage', async () => {
    const home = tempHome();
    const target = makeTarget('requirement', 'failover_restart');

    authorizeScopedAutopilot({
      controllerHome: home,
      target,
      confirmAuthorization: true,
      policy: {
        endpoint: CANDIDATES[0]!.endpoint,
        protocol: 'chat_completions',
        model: CANDIDATES[0]!.modelId,
        maxTotalTokens: 10_000,
        maxTurns: 10,
        maxToolCalls: 8,
      },
    });
    const started = startScopedAutopilot({ controllerHome: home, target });
    const toolLog: string[] = [];

    // First run: provider_alpha performs edit_file, then hits quota_exhausted -> switches to provider_beta, then pauses at maxSteps=3.
    const first = await executeScopedAutopilotWithNativeRuntime({
      controllerHome: home,
      repoId: target.repoId,
      scopeKey: started.value.scopeKey,
      candidates: CANDIDATES,
      credentials: CREDENTIALS,
      directTools: makeTools(toolLog),
      maxSteps: 3,
      transport: async ({ provider, stepIndex }) => {
        if (stepIndex === 0) {
          return {
            kind: 'tool_call',
            toolCall: {
              name: 'edit_file',
              args: { path: 'src/app.ts', content: 'export const v = 2;' },
              idempotencyKey: 'edit-app-v2',
            },
            usage: { promptTokens: 60, completionTokens: 20, totalTokens: 80 },
          };
        }
        if (provider.providerId === 'provider_alpha') {
          return {
            kind: 'quota_exhausted',
            usage: { promptTokens: 10, completionTokens: 0, totalTokens: 10 },
          };
        }
        return {
          kind: 'tool_call',
          toolCall: { name: 'run_test', args: { target: 'tests/app.test.ts' } },
          usage: { promptTokens: 40, completionTokens: 10, totalTokens: 50 },
        };
      },
    });

    expect(first.record.value.status).toBe('paused');
    expect(first.record.value.policy.model).toBe('beta-responses');
    expect(first.record.value.policy.protocol).toBe('responses');
    expect(first.record.value.usage.totalTokens).toBe(140);
    expect(first.nativeRun?.value.events.some((e) => e.type === 'provider_switched')).toBe(true);

    // Resume after simulated restart: model retries the exact same edit_file idempotencyKey -> deduplicated!
    resumeScopedAutopilot({
      controllerHome: home,
      repoId: target.repoId,
      scopeKey: started.value.scopeKey,
    });

    const resumed = await executeScopedAutopilotWithNativeRuntime({
      controllerHome: home,
      repoId: target.repoId,
      scopeKey: started.value.scopeKey,
      candidates: CANDIDATES,
      credentials: CREDENTIALS,
      directTools: makeTools(toolLog),
      transport: async ({ stepIndex }) => {
        if (stepIndex === 0) {
          return {
            kind: 'tool_call',
            toolCall: {
              name: 'edit_file',
              args: { path: 'src/app.ts', content: 'export const v = 2;' },
              idempotencyKey: 'edit-app-v2',
            },
            usage: { promptTokens: 20, completionTokens: 5, totalTokens: 25 },
          };
        }
        return {
          kind: 'complete',
          summary: 'Recovered and completed',
          usage: { promptTokens: 25, completionTokens: 10, totalTokens: 35 },
        };
      },
    });

    expect(resumed.record.value.status).toBe('completed');
    // edit_file executed ONLY ONCE across restart!
    expect(toolLog.filter((item) => item === 'edit_file:src/app.ts').length).toBe(1);
    expect(resumed.nativeRun?.value.events.some((e) => e.type === 'tool_deduplicated')).toBe(true);
    // Exact cumulative token accounting (140 + 25 + 35 = 200), zero double counting.
    expect(resumed.record.value.usage.totalTokens).toBe(200);
  });

  test('blocks destructive/release commands before execution without poisoning unknown-effect state', async () => {
    const home = tempHome();
    const target = makeTarget('plan', 'destructive_guard');

    authorizeScopedAutopilot({
      controllerHome: home,
      target,
      confirmAuthorization: true,
      policy: {
        endpoint: CANDIDATES[0]!.endpoint,
        protocol: 'chat_completions',
        model: CANDIDATES[0]!.modelId,
        maxTotalTokens: 10_000,
        maxTurns: 4,
        maxToolCalls: 4,
      },
    });
    const started = startScopedAutopilot({ controllerHome: home, target });
    const toolLog: string[] = [];

    const blocked = await executeScopedAutopilotWithNativeRuntime({
      controllerHome: home,
      repoId: target.repoId,
      scopeKey: started.value.scopeKey,
      candidates: CANDIDATES,
      credentials: CREDENTIALS,
      directTools: makeTools(toolLog),
      transport: async () => ({
        kind: 'tool_call',
        toolCall: { name: 'run_command', args: { command: 'git push origin main' } },
      }),
    });

    expect(blocked.record.value.status).toBe('blocked');
    expect(blocked.record.value.stopReason).toBe('AUTOPILOT_IMPLICIT_AUTHORIZATION_DENIED');
    expect(toolLog).toEqual([]);
    const nativeState = readNativeAgentRun(home, target.repoId, blocked.record.value.nativeRunId!);
    expect(nativeState?.value.hasUnknownExternalEffects).toBe(false);
  });

  test('unknown external effect blocks resume until reconciled across both ScopedAutopilotRun and NativeAgentRunState', async () => {
    const home = tempHome();
    const target = makeTarget('project', 'unknown_effect');

    authorizeScopedAutopilot({
      controllerHome: home,
      target,
      confirmAuthorization: true,
      policy: {
        endpoint: CANDIDATES[0]!.endpoint,
        protocol: 'chat_completions',
        model: CANDIDATES[0]!.modelId,
        maxTotalTokens: 10_000,
        maxTurns: 6,
        maxToolCalls: 6,
      },
    });
    const started = startScopedAutopilot({ controllerHome: home, target });
    const toolLog: string[] = [];

    const paused = await executeScopedAutopilotWithNativeRuntime({
      controllerHome: home,
      repoId: target.repoId,
      scopeKey: started.value.scopeKey,
      candidates: CANDIDATES,
      credentials: CREDENTIALS,
      directTools: makeTools(toolLog, { failCommandOnce: true }),
      transport: async () => ({
        kind: 'tool_call',
        toolCall: { name: 'run_command', args: { command: 'bun run build' } },
      }),
    });

    expect(paused.record.value.status).toBe('paused');
    expect(paused.record.value.stopReason).toContain('native_unknown_effect_pending:run_command');
    expect(paused.nativeRun?.value.hasUnknownExternalEffects).toBe(true);

    expect(() =>
      resumeScopedAutopilot({
        controllerHome: home,
        repoId: target.repoId,
        scopeKey: started.value.scopeKey,
      }),
    ).toThrow('UNKNOWN_EXTERNAL_EFFECTS_RECONCILE_REQUIRED');

    reconcileScopedAutopilotUnknownEffect({
      controllerHome: home,
      repoId: target.repoId,
      scopeKey: started.value.scopeKey,
      outcome: 'succeeded',
      evidenceRef: 'ev:reconciled-build',
    });

    const nativeAfterReconcile = readNativeAgentRun(home, target.repoId, paused.record.value.nativeRunId!);
    expect(nativeAfterReconcile?.value.hasUnknownExternalEffects).toBe(false);

    resumeScopedAutopilot({
      controllerHome: home,
      repoId: target.repoId,
      scopeKey: started.value.scopeKey,
    });

    const completed = await executeScopedAutopilotWithNativeRuntime({
      controllerHome: home,
      repoId: target.repoId,
      scopeKey: started.value.scopeKey,
      candidates: CANDIDATES,
      credentials: CREDENTIALS,
      directTools: makeTools(toolLog),
      transport: async () => ({
        kind: 'complete',
        summary: 'Finished after unknown effect reconciliation',
      }),
    });

    expect(completed.record.value.status).toBe('completed');
    const persisted = readScopedAutopilotRun(home, target.repoId, started.value.scopeKey);
    expect(persisted?.value.evidenceRefs).toContain('ev:reconciled-build');
  });

  test('rejects unsupported consumer/session auth fail-closed without fallback', async () => {
    const home = tempHome();
    const target = makeTarget('project', 'unsupported_auth');

    authorizeScopedAutopilot({
      controllerHome: home,
      target,
      confirmAuthorization: true,
      policy: {
        endpoint: CANDIDATES[0]!.endpoint,
        protocol: 'chat_completions',
        model: CANDIDATES[0]!.modelId,
        maxTotalTokens: 10_000,
        maxTurns: 4,
        maxToolCalls: 4,
      },
    });
    const started = startScopedAutopilot({ controllerHome: home, target });

    await expect(
      executeScopedAutopilotWithNativeRuntime({
        controllerHome: home,
        repoId: target.repoId,
        scopeKey: started.value.scopeKey,
        candidates: [CANDIDATES[0]!],
        credentials: [
          {
            credentialRef: 'cred_alpha',
            endpoint: CANDIDATES[0]!.endpoint,
            kind: 'session_token',
            secretValue: 'sess-unsupported',
          },
        ],
        directTools: makeTools([]),
        transport: async () => ({ kind: 'complete', summary: 'should not run' }),
      }),
    ).rejects.toThrow('UNSUPPORTED_CONSUMER_OR_SESSION_AUTH');
  });
});
