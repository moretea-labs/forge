import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RoutableModelCandidate } from '../../src/runtime/autopilot/model-routing';
import {
  deriveModelWorkTypeFromTask,
  readNativeAgentRun,
  reconcileUnknownExternalEffects,
  resolveProviderCredentialBinding,
  runNativeAgentLoop,
  type DirectToolName,
  type ProviderCredentialRecord,
} from '../../src/runtime/model-clients/native-agent-runtime';

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-639-native-'));
  dirs.push(dir);
  return dir;
}

const PROVIDER_A: RoutableModelCandidate = {
  providerId: 'native_provider_a',
  modelId: 'model-a',
  protocol: 'chat_completions',
  endpoint: 'https://provider-a.example.invalid/v1',
  credentialBindingRef: 'cred_a',
  quotaState: 'available',
  availability: 'ready',
  capabilities: { coding: { declared: 0.95 }, reliability: { declared: 0.95 } },
};

const PROVIDER_B: RoutableModelCandidate = {
  providerId: 'native_provider_b',
  modelId: 'model-b',
  protocol: 'responses',
  endpoint: 'https://provider-b.example.invalid/v1',
  credentialBindingRef: 'cred_b',
  quotaState: 'available',
  availability: 'ready',
  capabilities: { coding: { declared: 0.9 }, reliability: { declared: 0.9 } },
};

const CREDENTIALS: ProviderCredentialRecord[] = [
  { credentialRef: 'cred_a', endpoint: 'https://provider-a.example.invalid/v1', kind: 'api_key', secretValue: 'sk-a' },
  {
    credentialRef: 'cred_b',
    endpoint: 'https://provider-b.example.invalid/v1',
    kind: 'endpoint_scoped_keychain',
    secretValue: 'sk-b',
  },
  {
    credentialRef: 'cred_session',
    endpoint: 'https://consumer.example.invalid/v1',
    kind: 'joycode_session',
    secretValue: 'cookie-123',
  },
  {
    credentialRef: 'cred_codex',
    endpoint: 'https://codex.example.invalid/v1',
    kind: 'codex_cli',
    secretValue: 'tok-456',
  },
];

describe('Forge Native Agent Runtime (#639)', () => {
  test('isolates credentials by endpoint and keeps unsupported auth Unsupported', () => {
    const crossEndpoint = resolveProviderCredentialBinding({
      endpoint: 'https://provider-b.example.invalid/v1',
      credentialRef: 'cred_a',
      records: CREDENTIALS,
    });
    expect(crossEndpoint.status).toBe('missing');

    const joycode = resolveProviderCredentialBinding({
      endpoint: 'https://consumer.example.invalid/v1',
      credentialRef: 'cred_session',
      records: CREDENTIALS,
    });
    expect(joycode.status).toBe('unsupported');
    if (joycode.status === 'unsupported') {
      expect(joycode.reason).toBe('UNSUPPORTED_CONSUMER_OR_SESSION_AUTH');
    }

    const codex = resolveProviderCredentialBinding({
      endpoint: 'https://codex.example.invalid/v1',
      credentialRef: 'cred_codex',
      records: CREDENTIALS,
    });
    expect(codex.status).toBe('unsupported');
  });

  test('two native Providers complete the Forge-owned read -> edit -> command -> test loop with ordered events', async () => {
    for (const candidate of [PROVIDER_A, PROVIDER_B]) {
      const home = tempHome();
      const dispatched: DirectToolName[] = [];
      const sequence: Array<{ name: DirectToolName; args: Record<string, unknown> }> = [
        { name: 'read_file', args: { path: 'src/a.ts' } },
        { name: 'edit_file', args: { path: 'src/a.ts', content: 'export const x = 1;' } },
        { name: 'run_command', args: { command: 'bunx tsc --noEmit' } },
        { name: 'run_test', args: { target: 'tests/a.test.ts' } },
      ];

      const result = await runNativeAgentLoop({
        controllerHome: home,
        repoId: 'repo_639',
        taskId: `task_${candidate.providerId}`,
        candidates: [candidate],
        credentials: CREDENTIALS,
        directTools: {
          read_file: async () => {
            dispatched.push('read_file');
            return { ok: true, content: '' };
          },
          edit_file: async () => {
            dispatched.push('edit_file');
            return { ok: true, sha256: 'abc' };
          },
          run_command: async () => {
            dispatched.push('run_command');
            return { ok: true, exitCode: 0 };
          },
          run_test: async () => {
            dispatched.push('run_test');
            return { ok: true, passed: 1, failed: 0 };
          },
        },
        transport: async ({ completedTools }) => {
          const next = sequence[completedTools.length];
          if (next) {
            return {
              kind: 'tool_call',
              toolCall: next,
              usage: { promptTokens: 50, completionTokens: 20, totalTokens: 70 },
            };
          }
          return {
            kind: 'complete',
            summary: 'All 4 direct tool steps completed',
            evidenceRef: 'ev_complete',
            usage: { promptTokens: 30, completionTokens: 10, totalTokens: 40 },
          };
        },
      });

      expect(result.value.status).toBe('completed');
      expect(dispatched).toEqual(['read_file', 'edit_file', 'run_command', 'run_test']);
      expect(result.value.events.map((e) => e.seq)).toEqual(result.value.events.map((_, idx) => idx + 1));
      const key = `${candidate.providerId}:${candidate.modelId}`;
      expect(result.value.usageByProviderModel[key]?.totalTokens).toBe(320);
      expect(result.value.usageByProviderModel[key]?.turns).toBe(5);
    }
  });

  test('handles quota exhaustion auto-switch, cancel, and restart continuation preserving run & usage attribution', async () => {
    const home = tempHome();
    const controller = new AbortController();
    const runId = 'native_run_matrix_1';

    const cancelled = await runNativeAgentLoop({
      controllerHome: home,
      repoId: 'repo_639',
      taskId: 'task_matrix',
      runId,
      candidates: [PROVIDER_A, PROVIDER_B],
      credentials: CREDENTIALS,
      signal: controller.signal,
      directTools: {
        read_file: async () => ({ ok: true, content: 'x' }),
        edit_file: async () => ({ ok: true }),
        run_command: async () => ({ ok: true, exitCode: 0 }),
        run_test: async () => ({ ok: true, passed: 1, failed: 0 }),
      },
      transport: async ({ provider, completedTools }) => {
        if (provider.providerId === 'native_provider_a' && completedTools.length === 0) {
          return {
            kind: 'tool_call',
            toolCall: { name: 'read_file', args: { path: 'src/a.ts' } },
            usage: { promptTokens: 40, completionTokens: 10, totalTokens: 50 },
          };
        }
        if (provider.providerId === 'native_provider_a') {
          return {
            kind: 'quota_exhausted',
            usage: { promptTokens: 10, completionTokens: 0, totalTokens: 10 },
          };
        }
        // After switching to Provider B, simulate user cancel before finishing
        controller.abort();
        return {
          kind: 'tool_call',
          toolCall: { name: 'edit_file', args: { path: 'src/a.ts', content: 'y' } },
          usage: { promptTokens: 20, completionTokens: 5, totalTokens: 25 },
        };
      },
    });

    expect(cancelled.value.status).toBe('cancelled');
    expect(cancelled.value.completedTools).toEqual(['read_file']);
    expect(cancelled.value.events.some((e) => e.type === 'quota_exhausted')).toBe(true);
    expect(cancelled.value.events.some((e) => e.type === 'provider_switched')).toBe(true);

    // Restart / automatic continuation on the same canonical runId
    const resumed = await runNativeAgentLoop({
      controllerHome: home,
      repoId: 'repo_639',
      taskId: 'task_matrix',
      runId,
      candidates: [PROVIDER_B],
      credentials: CREDENTIALS,
      directTools: {
        read_file: async () => ({ ok: true }),
        edit_file: async () => ({ ok: true }),
        run_command: async () => ({ ok: true, exitCode: 0 }),
        run_test: async () => ({ ok: true, passed: 1, failed: 0 }),
      },
      transport: async ({ completedTools }) => {
        if (!completedTools.includes('run_test')) {
          return {
            kind: 'tool_call',
            toolCall: { name: 'run_test', args: { target: 'tests/a.test.ts' } },
            usage: { promptTokens: 60, completionTokens: 20, totalTokens: 80 },
          };
        }
        return {
          kind: 'complete',
          summary: 'Recovered and completed',
          evidenceRef: 'ev_recovered',
          usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
        };
      },
    });

    expect(resumed.value.status).toBe('completed');
    expect(resumed.value.runId).toBe(runId);
    expect(resumed.value.taskId).toBe('task_matrix');
    expect(resumed.value.events.some((e) => e.type === 'restarted_recovered')).toBe(true);
    expect(resumed.value.usageByProviderModel['native_provider_a:model-a']?.totalTokens).toBe(60);
    expect(resumed.value.usageByProviderModel['native_provider_b:model-b']?.totalTokens).toBe(110);
    expect(readNativeAgentRun(home, 'repo_639', runId)?.value.status).toBe('completed');
  });
  test('blocks retry or provider switch on unknown external effects until reconciled, then resumes cleanly', async () => {
    const home = tempHome();
    const runId = 'native_run_unknown_effect_1';
    const executedTools: DirectToolName[] = [];

    const paused = await runNativeAgentLoop({
      controllerHome: home,
      repoId: 'repo_639',
      taskId: 'task_reconcile',
      runId,
      candidates: [PROVIDER_A, PROVIDER_B],
      credentials: CREDENTIALS,
      directTools: {
        read_file: async () => {
          executedTools.push('read_file');
          return { ok: true, content: 'x' };
        },
        edit_file: async () => {
          executedTools.push('edit_file');
          return { ok: true, sha256: 'abc' };
        },
        run_command: async () => {
          executedTools.push('run_command');
          throw new Error('TRANSPORT_INTERRUPTED_AFTER_DISPATCH');
        },
        run_test: async () => {
          executedTools.push('run_test');
          return { ok: true, passed: 1, failed: 0 };
        },
      },
      transport: async ({ completedTools }) => {
        if (!completedTools.includes('read_file')) {
          return {
            kind: 'tool_call',
            toolCall: { name: 'read_file', args: { path: 'src/a.ts' } },
            usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
          };
        }
        return {
          kind: 'tool_call',
          toolCall: { name: 'run_command', args: { command: 'git push' } },
          usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
        };
      },
    });

    expect(paused.value.status).toBe('paused');
    expect(paused.value.hasUnknownExternalEffects).toBe(true);
    expect(paused.value.pendingUnknownEffect?.toolName).toBe('run_command');
    expect(paused.value.events.some((e) => e.type === 'unknown_effect_detected')).toBe(true);

    // Attempting to resume or switch to PROVIDER_B before reconciliation must stay fail-closed
    let blockedTransportCalls = 0;
    const stillBlocked = await runNativeAgentLoop({
      controllerHome: home,
      repoId: 'repo_639',
      taskId: 'task_reconcile',
      runId,
      candidates: [PROVIDER_B],
      credentials: CREDENTIALS,
      directTools: {
        read_file: async () => ({ ok: true }),
        edit_file: async () => ({ ok: true }),
        run_command: async () => ({ ok: true, exitCode: 0 }),
        run_test: async () => ({ ok: true, passed: 1, failed: 0 }),
      },
      transport: async () => {
        blockedTransportCalls += 1;
        return { kind: 'complete', summary: 'should not run' };
      },
    });
    expect(stillBlocked.value.status).toBe('paused');
    expect(stillBlocked.value.hasUnknownExternalEffects).toBe(true);
    expect(blockedTransportCalls).toBe(0);

    // Reconcile the unknown external effect as confirmed_applied so run_command is not duplicated
    const reconciled = reconcileUnknownExternalEffects({
      controllerHome: home,
      repoId: 'repo_639',
      runId,
      resolution: 'confirmed_applied',
      detail: 'verified_remote_ref_updated',
      evidenceRef: 'ev_reconcile_push',
    });
    expect(reconciled.value.hasUnknownExternalEffects).toBe(false);
    expect(reconciled.value.pendingUnknownEffect).toBeUndefined();
    expect(reconciled.value.completedTools).toEqual(['read_file', 'run_command']);
    expect(reconciled.value.evidenceRefs).toContain('ev_reconcile_push');
    expect(reconciled.value.events.some((e) => e.type === 'unknown_effect_reconciled')).toBe(true);

    // Resume on PROVIDER_B after reconciliation completes cleanly without duplicating run_command
    const completed = await runNativeAgentLoop({
      controllerHome: home,
      repoId: 'repo_639',
      taskId: 'task_reconcile',
      runId,
      candidates: [PROVIDER_B],
      credentials: CREDENTIALS,
      directTools: {
        read_file: async () => ({ ok: true }),
        edit_file: async () => ({ ok: true }),
        run_command: async () => {
          executedTools.push('run_command');
          return { ok: true, exitCode: 0 };
        },
        run_test: async () => {
          executedTools.push('run_test');
          return { ok: true, passed: 1, failed: 0 };
        },
      },
      transport: async ({ completedTools }) => {
        if (!completedTools.includes('run_test')) {
          return {
            kind: 'tool_call',
            toolCall: { name: 'run_test', args: { target: 'tests/a.test.ts' } },
            usage: { promptTokens: 30, completionTokens: 20, totalTokens: 50 },
          };
        }
        return {
          kind: 'complete',
          summary: 'Completed after unknown-effect reconciliation',
          evidenceRef: 'ev_done_after_reconcile',
          usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
        };
      },
    });

    expect(completed.value.status).toBe('completed');
    expect(completed.value.activeProviderId).toBe('native_provider_b');
    expect(completed.value.completedTools).toEqual(['read_file', 'run_command', 'run_test']);
    expect(executedTools).toEqual(['read_file', 'run_command', 'run_test']);
    expect(completed.value.events.map((e) => e.seq)).toEqual(completed.value.events.map((_, idx) => idx + 1));
  });

  test('derives task workType from objective (never hardcoded coding) and enforces durable receipts & token budgets (#639)', async () => {
    expect(deriveModelWorkTypeFromTask({ objective: 'Review PR #751 security boundaries' })).toBe('review');
    expect(deriveModelWorkTypeFromTask({ objective: 'Design architecture roadmap for Q3' })).toBe('planning');
    expect(deriveModelWorkTypeFromTask({ objective: 'Investigate latency regression in gateway' })).toBe('research');
    expect(deriveModelWorkTypeFromTask({ objective: 'Triage incoming P0 alert' })).toBe('triage');
    expect(deriveModelWorkTypeFromTask({ objective: 'Fix TypeScript bug in store.ts' })).toBe('coding');

    const home = tempHome();
    const planningSpecialist: RoutableModelCandidate = {
      ...PROVIDER_B,
      capabilities: {
        coding: { declared: 0.4 },
        planning: { declared: 0.99 },
        reasoning: { declared: 0.99 },
        reliability: { declared: 0.98 },
      },
    };
    const codingSpecialist: RoutableModelCandidate = {
      ...PROVIDER_A,
      capabilities: {
        coding: { declared: 0.99 },
        planning: { declared: 0.3 },
        reasoning: { declared: 0.3 },
        reliability: { declared: 0.95 },
      },
    };

    let editExecutions = 0;
    const controller1 = new AbortController();
    const runId = 'native_run_dedupe_budget_639';

    // Run 1: planning objective selects planningSpecialist (not codingSpecialist), completes edit_file, then cancels.
    const first = await runNativeAgentLoop({
      controllerHome: home,
      repoId: 'repo_639',
      taskId: 'task_plan_639',
      runId,
      objective: 'Design architecture roadmap for runtime convergence',
      contextRefs: ['issue:639', 'doc:arch-v2'],
      candidates: [codingSpecialist, planningSpecialist],
      credentials: CREDENTIALS,
      signal: controller1.signal,
      directTools: {
        read_file: async () => ({ ok: true, content: '' }),
        edit_file: async () => {
          editExecutions += 1;
          return { ok: true, sha256: 'deadbeef' };
        },
        run_command: async () => ({ ok: true, exitCode: 0 }),
        run_test: async () => ({ ok: true, passed: 1, failed: 0 }),
      },
      transport: async ({ stepIndex }) => {
        if (stepIndex === 0) {
          return {
            kind: 'tool_call',
            toolCall: {
              name: 'edit_file',
              args: { path: 'docs/plan.md', content: '# Plan' },
              idempotencyKey: 'edit-plan-v1',
            },
            usage: { promptTokens: 40, completionTokens: 20, totalTokens: 60 },
          };
        }
        controller1.abort();
        return { kind: 'complete', summary: 'aborted' };
      },
    });

    expect(first.value.status).toBe('cancelled');
    expect(first.value.workType).toBe('planning');
    expect(first.value.activeProviderId).toBe(planningSpecialist.providerId);
    expect(first.value.objective).toBe('Design architecture roadmap for runtime convergence');
    expect(first.value.contextRefs).toEqual(['issue:639', 'doc:arch-v2']);
    expect(first.value.completedReceipts).toHaveLength(1);
    expect(first.value.completedReceipts[0]?.receiptId).toBe('edit-plan-v1');
    expect(editExecutions).toBe(1);

    // Run 2 (restart): model re-emits the SAME edit_file call; runtime deduplicates without double-applying.
    const resumed = await runNativeAgentLoop({
      controllerHome: home,
      repoId: 'repo_639',
      taskId: 'task_plan_639',
      runId,
      candidates: [codingSpecialist, planningSpecialist],
      credentials: CREDENTIALS,
      directTools: {
        read_file: async () => ({ ok: true, content: '' }),
        edit_file: async () => {
          editExecutions += 1;
          return { ok: true, sha256: 'deadbeef' };
        },
        run_command: async () => ({ ok: true, exitCode: 0 }),
        run_test: async () => ({ ok: true, passed: 1, failed: 0 }),
      },
      transport: async ({ stepIndex }) => {
        if (stepIndex === 0) {
          return {
            kind: 'tool_call',
            toolCall: {
              name: 'edit_file',
              args: { path: 'docs/plan.md', content: '# Plan' },
              idempotencyKey: 'edit-plan-v1',
            },
            usage: { promptTokens: 30, completionTokens: 10, totalTokens: 40 },
          };
        }
        return {
          kind: 'complete',
          summary: 'Resumed and completed without duplicate edit',
          usage: { promptTokens: 20, completionTokens: 10, totalTokens: 30 },
        };
      },
    });

    expect(resumed.value.status).toBe('completed');
    expect(editExecutions).toBe(1);
    expect(resumed.value.events.some((e) => e.type === 'tool_deduplicated')).toBe(true);
    expect(resumed.value.budgets.spentTokens).toBe(130);

    // Budget enforcement test: maxTokens pauses cleanly with budget_exhausted.
    const budgeted = await runNativeAgentLoop({
      controllerHome: home,
      repoId: 'repo_639',
      taskId: 'task_budget_639',
      objective: 'Review audit checklist',
      maxTokens: 50,
      candidates: [PROVIDER_A],
      credentials: CREDENTIALS,
      directTools: {
        read_file: async () => ({ ok: true, content: '' }),
        edit_file: async () => ({ ok: true }),
        run_command: async () => ({ ok: true, exitCode: 0 }),
        run_test: async () => ({ ok: true, passed: 0, failed: 0 }),
      },
      transport: async () => ({
        kind: 'tool_call',
        toolCall: { name: 'read_file', args: { path: 'README.md' } },
        usage: { promptTokens: 40, completionTokens: 20, totalTokens: 60 },
      }),
    });

    expect(budgeted.value.status).toBe('paused');
    expect(budgeted.value.workType).toBe('review');
    expect(budgeted.value.events.some((e) => e.type === 'budget_exhausted')).toBe(true);
  });
});
