import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeControlPlaneRecord } from '../../src/runtime/control-plane/persistence/sqlite-store';
import { NativeAgentActionDeniedError } from '../../src/runtime/execution/native-agent-state';
import type { RoutableModelCandidate } from '../../src/runtime/autopilot/model-routing';
import {
  deriveModelWorkTypeFromTask,
  readNativeAgentRun,
  reconcileUnknownExternalEffects,
  resolveProviderCredentialBinding,
  runNativeAgentLoop,
  type DirectToolName,
  type ProviderCredentialRecord,
} from '../../src/runtime/execution/native-agent-runtime';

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
  test('rejects untrusted tool names instead of resolving inherited dispatcher methods', async () => {
    const home = tempHome();
    await expect(
      runNativeAgentLoop({
        controllerHome: home,
        repoId: 'repo_invalid_tool',
        taskId: 'task_invalid_tool',
        runId: 'run_invalid_tool',
        candidates: [PROVIDER_A],
        credentials: CREDENTIALS,
        directTools: {
          read_file: async () => ({ ok: true }),
          edit_file: async () => ({ ok: true }),
          run_command: async () => ({ ok: true, exitCode: 0 }),
          run_test: async () => ({ ok: true, passed: 1, failed: 0 }),
        },
        transport: async ({ stepIndex }) =>
          stepIndex === 0
            ? // Emulate an invalid model wire response crossing the typed callback boundary.
              { kind: 'tool_call', toolCall: { name: 'constructor' as DirectToolName, args: { ok: true } } }
            : { kind: 'complete', summary: 'inherited method is not a tool' },
      }),
    ).rejects.toThrow('NATIVE_AGENT_TOOL_NOT_ALLOWED');
    const state = readNativeAgentRun(home, 'repo_invalid_tool', 'run_invalid_tool')!.value;
    expect(state.completedReceipts).toEqual([]);
    expect(state.hasUnknownExternalEffects).toBe(false);
    expect(state.pendingToolDispatch).toBeUndefined();
  });

  test('does not infer non-applied mutations from error text or a spoofed denial name', async () => {
    for (const spoofedName of [false, true]) {
      const home = tempHome();
      let calls = 0;
      const error = new Error('EACCES: follow-up read failed after mutation');
      if (spoofedName) error.name = 'NativeAgentActionDeniedError';
      const input = {
        controllerHome: home,
        repoId: 'repo_unknown',
        taskId: 'task_unknown',
        runId: 'run_unknown',
        candidates: [PROVIDER_A],
        credentials: CREDENTIALS,
        directTools: {
          read_file: async () => ({ ok: true }),
          edit_file: async () => ({ ok: true }),
          run_command: async () => {
            calls += 1;
            throw error;
          },
          run_test: async () => ({ ok: true, passed: 1, failed: 0 }),
        },
        transport: async () => ({
          kind: 'tool_call' as const,
          toolCall: { name: 'run_command' as const, args: { command: 'perform-operation' } },
        }),
      };
      const paused = await runNativeAgentLoop(input);
      expect(paused.value.hasUnknownExternalEffects).toBe(true);
      expect(paused.value.status).toBe('paused');
      await runNativeAgentLoop(input);
      expect(calls).toBe(1);
    }
  });

  test('persists a trusted pre-effect denial before surfacing it, without leaving a pending dispatch', async () => {
    const home = tempHome();
    const denial = new NativeAgentActionDeniedError('AUTHORIZATION_REVOKED');
    await expect(
      runNativeAgentLoop({
        controllerHome: home,
        repoId: 'repo_denied',
        taskId: 'task_denied',
        runId: 'run_denied',
        candidates: [PROVIDER_A],
        credentials: CREDENTIALS,
        directTools: {
          read_file: async () => ({ ok: true }),
          edit_file: async () => ({ ok: true }),
          run_command: async () => {
            throw denial;
          },
          run_test: async () => ({ ok: true, passed: 1, failed: 0 }),
        },
        transport: async () => ({
          kind: 'tool_call',
          toolCall: { name: 'run_command', args: { command: 'bun test' } },
        }),
      }),
    ).rejects.toBe(denial);
    const state = readNativeAgentRun(home, 'repo_denied', 'run_denied')!.value;
    expect(state.status).toBe('paused');
    expect(state.pendingToolDispatch).toBeUndefined();
    expect(state.hasUnknownExternalEffects).toBe(false);
    expect(state.completedReceipts).toEqual([]);
  });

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

  test('passes structured toolResults/objective to transport, handles failures/retries, rejects premature complete, and re-runs reads/tests after edits (A21-A23, A25)', async () => {
    const home = tempHome();
    const repoDir = tempHome();
    const targetFile = join(repoDir, 'math.ts');
    writeFileSync(targetFile, 'export const add = (a: number, b: number) => a - b;\n', 'utf8');

    let readCount = 0;
    let testCount = 0;
    let cmdCount = 0;
    let sawRejection = false;

    const result = await runNativeAgentLoop({
      controllerHome: home,
      repoId: 'repo_639_a21',
      taskId: 'task_real_loop',
      objective: 'Fix add(a, b) in math.ts and verify tests pass',
      contextRefs: ['issue:639'],
      maxSteps: 12,
      candidates: [PROVIDER_A],
      credentials: CREDENTIALS,
      directTools: {
        read_file: async ({ path }) => {
          readCount += 1;
          try {
            return { ok: true, content: readFileSync(join(repoDir, path), 'utf8') };
          } catch (err) {
            return { ok: false, error: err instanceof Error ? err.message : String(err) };
          }
        },
        edit_file: async ({ path, content }) => {
          writeFileSync(join(repoDir, path), content, 'utf8');
          return { ok: true, sha256: createHash('sha256').update(content).digest('hex') };
        },
        run_command: async () => {
          cmdCount += 1;
          const src = readFileSync(targetFile, 'utf8');
          return src.includes('a + b')
            ? { ok: true, exitCode: 0, output: 'typecheck ok' }
            : { ok: true, exitCode: 1, output: 'lint failed: expected a + b' };
        },
        run_test: async () => {
          testCount += 1;
          const src = readFileSync(targetFile, 'utf8');
          return src.includes('a + b')
            ? { ok: true, passed: 2, failed: 0, output: '2 pass, 0 fail' }
            : { ok: true, passed: 0, failed: 1, output: 'expected 5, got -1' };
        },
      },
      transport: async ({ objective, contextRefs, toolResults, lastToolResult, stepIndex }) => {
        expect(objective).toBe('Fix add(a, b) in math.ts and verify tests pass');
        expect(contextRefs).toEqual(['issue:639']);

        if (stepIndex === 0) {
          return { kind: 'tool_call', toolCall: { name: 'read_file', args: { path: 'math.ts' } } };
        }
        if (lastToolResult?.toolName === 'read_file' && lastToolResult.content?.includes('a - b')) {
          // Intentionally write a still-broken version first to exercise failure + re-read + re-test
          return {
            kind: 'tool_call',
            toolCall: {
              name: 'edit_file',
              args: { path: 'math.ts', content: 'export const add = (a: number, b: number) => a * b;\n' },
            },
          };
        }
        if (
          lastToolResult?.toolName === 'edit_file' &&
          toolResults.filter((r) => r.toolName === 'edit_file').length === 1
        ) {
          return { kind: 'tool_call', toolCall: { name: 'run_test', args: { target: 'math.test.ts' } } };
        }
        if (lastToolResult?.toolName === 'run_test' && lastToolResult.outcome === 'failed' && !sawRejection) {
          sawRejection = true;
          // Model tries to prematurely report complete right after failed test without evidenceRef -> must be rejected!
          return { kind: 'complete', summary: 'premature self-report' };
        }
        if (lastToolResult?.toolName === 'run_test' && lastToolResult.outcome === 'failed') {
          // Re-read the same path (must NOT be deduplicated!)
          return { kind: 'tool_call', toolCall: { name: 'read_file', args: { path: 'math.ts' } } };
        }
        if (lastToolResult?.toolName === 'read_file' && lastToolResult.content?.includes('a * b')) {
          return {
            kind: 'tool_call',
            toolCall: {
              name: 'edit_file',
              args: { path: 'math.ts', content: 'export const add = (a: number, b: number) => a + b;\n' },
            },
          };
        }
        if (
          lastToolResult?.toolName === 'edit_file' &&
          toolResults.filter((r) => r.toolName === 'edit_file').length === 2
        ) {
          return { kind: 'tool_call', toolCall: { name: 'run_command', args: { command: 'check' } } };
        }
        if (lastToolResult?.toolName === 'run_command' && lastToolResult.ok) {
          return { kind: 'tool_call', toolCall: { name: 'run_test', args: { target: 'math.test.ts' } } };
        }
        if (lastToolResult?.toolName === 'run_test' && lastToolResult.ok) {
          return { kind: 'complete', summary: 'Fixed and verified', evidenceRef: 'ev_math_fixed' };
        }
        throw new Error(`Unexpected state at step ${stepIndex}: ${JSON.stringify(lastToolResult)}`);
      },
    });

    expect(result.value.status).toBe('completed');
    expect(readCount).toBe(2);
    expect(testCount).toBe(2);
    expect(cmdCount).toBe(1);
    expect(result.value.events.some((e) => e.type === 'tool_failed')).toBe(true);
    expect(result.value.events.some((e) => e.type === 'completion_rejected')).toBe(true);
    expect(result.value.completedReceipts.filter((r) => r.toolName === 'run_test')).toHaveLength(1);
    expect(result.value.evidenceRefs).toContain('ev_math_fixed');
  });

  test('classifies readonly ENOENT as tool_failed (not unknown_effect) and rejects idempotencyKey args mismatch (A22, A23)', async () => {
    const home = tempHome();
    let editCalls = 0;

    const result = await runNativeAgentLoop({
      controllerHome: home,
      repoId: 'repo_639_a22',
      taskId: 'task_errors',
      candidates: [PROVIDER_A],
      credentials: CREDENTIALS,
      directTools: {
        read_file: async () => {
          throw new Error('ENOENT: missing.ts');
        },
        edit_file: async ({ content }) => {
          editCalls += 1;
          return { ok: true, sha256: createHash('sha256').update(content).digest('hex') };
        },
        run_command: async () => ({ ok: true, exitCode: 0 }),
        run_test: async () => ({ ok: true, passed: 1, failed: 0 }),
      },
      transport: async ({ stepIndex, lastToolResult }) => {
        if (stepIndex === 0) {
          return { kind: 'tool_call', toolCall: { name: 'read_file', args: { path: 'missing.ts' } } };
        }
        if (stepIndex === 1) {
          expect(lastToolResult?.outcome).toBe('failed');
          expect(lastToolResult?.error).toContain('ENOENT');
          return {
            kind: 'tool_call',
            toolCall: { name: 'edit_file', args: { path: 'a.ts', content: 'v1' }, idempotencyKey: 'edit-k1' },
          };
        }
        if (stepIndex === 2) {
          // Replay same key with DIFFERENT args -> must fail with IDEMPOTENCY_KEY_ARGS_MISMATCH
          return {
            kind: 'tool_call',
            toolCall: { name: 'edit_file', args: { path: 'a.ts', content: 'v2' }, idempotencyKey: 'edit-k1' },
          };
        }
        if (stepIndex === 3) {
          expect(lastToolResult?.outcome).toBe('failed');
          expect(lastToolResult?.error).toContain('IDEMPOTENCY_KEY_ARGS_MISMATCH');
          // Replay same key with SAME args -> deduplicated and original sha256 result replayed
          return {
            kind: 'tool_call',
            toolCall: { name: 'edit_file', args: { path: 'a.ts', content: 'v1' }, idempotencyKey: 'edit-k1' },
          };
        }
        expect(lastToolResult?.ok).toBe(true);
        expect(lastToolResult?.sha256).toBe(createHash('sha256').update('v1').digest('hex'));
        return { kind: 'complete', summary: 'Handled errors & idempotency' };
      },
    });

    expect(result.value.status).toBe('completed');
    expect(result.value.hasUnknownExternalEffects).toBe(false);
    expect(editCalls).toBe(1);
    expect(result.value.events.some((e) => e.type === 'tool_deduplicated')).toBe(true);
  });

  test('persists pendingToolDispatch before mutating tool execution and pauses fail-closed on interrupted dispatch (A24)', async () => {
    const home = tempHome();
    const runId = 'native_run_crash_window_639';
    let observedPendingMidHandler = false;

    const first = await runNativeAgentLoop({
      controllerHome: home,
      repoId: 'repo_639',
      taskId: 'task_crash_window',
      runId,
      candidates: [PROVIDER_A],
      credentials: CREDENTIALS,
      directTools: {
        read_file: async () => ({ ok: true, content: 'ok' }),
        edit_file: async () => {
          const mid = readNativeAgentRun(home, 'repo_639', runId);
          observedPendingMidHandler = mid?.value.pendingToolDispatch?.toolName === 'edit_file';
          return { ok: true, sha256: 'abc' };
        },
        run_command: async () => ({ ok: true, exitCode: 0 }),
        run_test: async () => ({ ok: true, passed: 1, failed: 0 }),
      },
      transport: async ({ stepIndex }) =>
        stepIndex === 0
          ? {
              kind: 'tool_call',
              toolCall: { name: 'edit_file', args: { path: 'a.ts', content: 'x' }, idempotencyKey: 'k-mid' },
            }
          : { kind: 'complete', summary: 'done' },
    });

    expect(observedPendingMidHandler).toBe(true);
    expect(first.value.pendingToolDispatch).toBeUndefined();

    // Now simulate a crash right after persisting pendingToolDispatch before receipt persistence
    const crashRunId = 'native_run_crashed_mid_dispatch';
    writeControlPlaneRecord(home, {
      namespace: 'native_agent_run',
      scope: 'repo_639',
      key: crashRunId,
      schemaVersion: 1,
      action: 'simulate_crash',
      expectedRevision: null,
      value: {
        ...first.value,
        runId: crashRunId,
        status: 'running',
        hasUnknownExternalEffects: false,
        completedTools: [],
        completedReceipts: [],
        toolResults: [],
        pendingToolDispatch: {
          receiptId: 'cmd-push-1',
          toolName: 'run_command',
          argsDigest: 'digest_push_1',
          stepIndex: 0,
          dispatchedAt: new Date().toISOString(),
        },
      },
    });

    let transportCalled = 0;
    const paused = await runNativeAgentLoop({
      controllerHome: home,
      repoId: 'repo_639',
      taskId: 'task_crash_window',
      runId: crashRunId,
      candidates: [PROVIDER_A],
      credentials: CREDENTIALS,
      directTools: {
        read_file: async () => ({ ok: true }),
        edit_file: async () => ({ ok: true }),
        run_command: async () => ({ ok: true, exitCode: 0 }),
        run_test: async () => ({ ok: true, passed: 1, failed: 0 }),
      },
      transport: async () => {
        transportCalled += 1;
        return { kind: 'complete', summary: 'should not run' };
      },
    });

    expect(transportCalled).toBe(0);
    expect(paused.value.status).toBe('paused');
    expect(paused.value.hasUnknownExternalEffects).toBe(true);
    expect(paused.value.pendingUnknownEffect?.receiptId).toBe('cmd-push-1');

    const reconciled = reconcileUnknownExternalEffects({
      controllerHome: home,
      repoId: 'repo_639',
      runId: crashRunId,
      resolution: 'confirmed_applied',
      evidenceRef: 'ev_crash_reconciled',
    });
    expect(reconciled.value.completedReceipts.some((r) => r.receiptId === 'cmd-push-1')).toBe(true);
  });

  test('enforces maxSteps across resumes and persists failed status when transport throws (A25)', async () => {
    const home = tempHome();
    const runId = 'native_run_step_budget_639';
    const ac = new AbortController();

    const run1 = await runNativeAgentLoop({
      controllerHome: home,
      repoId: 'repo_639',
      taskId: 'task_steps',
      runId,
      maxSteps: 3,
      candidates: [PROVIDER_A],
      credentials: CREDENTIALS,
      signal: ac.signal,
      directTools: {
        read_file: async () => ({ ok: true, content: 'x' }),
        edit_file: async () => ({ ok: true }),
        run_command: async () => ({ ok: true, exitCode: 0 }),
        run_test: async () => ({ ok: true, passed: 1, failed: 0 }),
      },
      transport: async ({ stepIndex }) => {
        if (stepIndex === 2) {
          ac.abort();
          return { kind: 'complete', summary: 'aborted' };
        }
        return { kind: 'tool_call', toolCall: { name: 'read_file', args: { path: `f${stepIndex}.ts` } } };
      },
    });
    expect(run1.value.status).toBe('cancelled');
    expect(run1.value.budgets.spentSteps).toBe(2);

    // Resume with maxSteps: 3 -> only 1 step remaining!
    let run2Turns = 0;
    const run2 = await runNativeAgentLoop({
      controllerHome: home,
      repoId: 'repo_639',
      taskId: 'task_steps',
      runId,
      maxSteps: 3,
      candidates: [PROVIDER_A],
      credentials: CREDENTIALS,
      directTools: {
        read_file: async () => ({ ok: true, content: 'y' }),
        edit_file: async () => ({ ok: true }),
        run_command: async () => ({ ok: true, exitCode: 0 }),
        run_test: async () => ({ ok: true, passed: 1, failed: 0 }),
      },
      transport: async () => {
        run2Turns += 1;
        return { kind: 'tool_call', toolCall: { name: 'read_file', args: { path: 'f2.ts' } } };
      },
    });
    expect(run2Turns).toBe(1);
    expect(run2.value.status).toBe('paused');
    expect(run2.value.budgets.spentSteps).toBe(3);

    // Resume again with 0 remaining steps -> pauses immediately without calling transport
    let run3Turns = 0;
    const run3 = await runNativeAgentLoop({
      controllerHome: home,
      repoId: 'repo_639',
      taskId: 'task_steps',
      runId,
      maxSteps: 3,
      candidates: [PROVIDER_A],
      credentials: CREDENTIALS,
      directTools: {
        read_file: async () => ({ ok: true }),
        edit_file: async () => ({ ok: true }),
        run_command: async () => ({ ok: true, exitCode: 0 }),
        run_test: async () => ({ ok: true, passed: 1, failed: 0 }),
      },
      transport: async () => {
        run3Turns += 1;
        return { kind: 'complete', summary: 'should not run' };
      },
    });
    expect(run3Turns).toBe(0);
    expect(run3.value.status).toBe('paused');
    expect(run3.value.events.some((e) => e.type === 'budget_exhausted')).toBe(true);

    // Transport throw persists terminal 'failed' status instead of orphaned 'running'
    const failRunId = 'native_run_transport_throw_639';
    const failed = await runNativeAgentLoop({
      controllerHome: home,
      repoId: 'repo_639',
      taskId: 'task_fail',
      runId: failRunId,
      candidates: [PROVIDER_A],
      credentials: CREDENTIALS,
      directTools: {
        read_file: async () => ({ ok: true }),
        edit_file: async () => ({ ok: true }),
        run_command: async () => ({ ok: true, exitCode: 0 }),
        run_test: async () => ({ ok: true, passed: 1, failed: 0 }),
      },
      transport: async () => {
        throw new Error('UPSTREAM_503');
      },
    });
    expect(failed.value.status).toBe('failed');
    expect(failed.value.events.some((e) => e.type === 'transport_failed')).toBe(true);
    expect(readNativeAgentRun(home, 'repo_639', failRunId)?.value.status).toBe('failed');
  });
});

test('completed native Run is idempotent and rejects a different task identity', async () => {
  const home = tempHome();
  const directTools = {
    read_file: async () => ({ ok: true }),
    edit_file: async () => ({ ok: true }),
    run_command: async () => ({ ok: true, exitCode: 0 }),
    run_test: async () => ({ ok: true, passed: 1, failed: 0 }),
  };
  const input = {
    controllerHome: home,
    repoId: 'repo_exact',
    taskId: 'task_exact',
    runId: 'run_exact',
    candidates: [PROVIDER_A],
    credentials: CREDENTIALS,
    directTools,
  };
  const first = await runNativeAgentLoop({
    ...input,
    transport: async () => ({
      kind: 'complete',
      summary: 'done',
      evidenceRef: 'ev_exact',
    }),
  });
  expect(first.value.status).toBe('completed');
  let calls = 0;
  const replay = await runNativeAgentLoop({
    ...input,
    candidates: [],
    credentials: [],
    transport: async () => {
      calls++;
      return { kind: 'complete', summary: 'unexpected' };
    },
  });
  expect(replay.revision).toBe(first.revision);
  expect(calls).toBe(0);
  await expect(
    runNativeAgentLoop({
      ...input,
      taskId: 'other_task',
      transport: async () => ({
        kind: 'complete',
        summary: 'unexpected',
      }),
    }),
  ).rejects.toThrow('NATIVE_AGENT_RUN_IDENTITY_MISMATCH');
});

test('paused unknown effect is observable without a live provider or credential', async () => {
  const home = tempHome();
  const directTools = {
    read_file: async () => ({ ok: true }),
    edit_file: async () => {
      throw new Error('unknown effect');
    },
    run_command: async () => ({ ok: true, exitCode: 0 }),
    run_test: async () => ({ ok: true, passed: 1, failed: 0 }),
  };
  const input = {
    controllerHome: home,
    repoId: 'repo_unknown',
    taskId: 'task_unknown',
    runId: 'run_unknown',
    candidates: [PROVIDER_A],
    credentials: CREDENTIALS,
    directTools,
  };
  const paused = await runNativeAgentLoop({
    ...input,
    transport: async () => ({
      kind: 'tool_call',
      toolCall: { name: 'edit_file', args: { path: 'a.ts', content: 'new' } },
    }),
  });
  expect(paused.value.hasUnknownExternalEffects).toBe(true);
  let calls = 0;
  const observed = await runNativeAgentLoop({
    ...input,
    candidates: [],
    credentials: [],
    transport: async () => {
      calls++;
      return { kind: 'complete', summary: 'unexpected' };
    },
  });
  expect(observed.value.status).toBe('paused');
  expect(observed.revision).toBe(paused.revision);
  expect(calls).toBe(0);
});
