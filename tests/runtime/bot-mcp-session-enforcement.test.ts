import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { callCoreCapabilityAdapter } from '../../adapters/mcp/runtime-gateway/core-capability-adapter';
import {
  attachBotGovernanceAdvisory,
  guardBotDirectEditApply,
  guardBotExecuteCommand,
  resetMcpSessionBotRunBindings,
  resolveMcpSessionBotRunId,
  resolveRepoBotGovernanceContext,
} from '../../adapters/mcp/runtime-gateway/bot-control';
import { result as wrapResult } from '../../adapters/mcp/runtime-gateway/result-adapter';
import { completeBotSessionRun, readBotSessionRun } from '../../src/runtime/bots';

const roots: string[] = [];
afterEach(() => {
  resetMcpSessionBotRunBindings();
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function tempHome(): string {
  const value = mkdtempSync(join(tmpdir(), 'forge-bot-mcp-enforce-'));
  roots.push(value);
  return value;
}

function makeCtx(controllerHome: string, sessionId = 'mcp-session-1', repoId?: string) {
  return {
    controllerHome,
    sessionId,
    ...(repoId ? { repoId } : {}),
    principalId: 'test-principal',
    controllerInstanceId: 'test-controller',
    repositories: [],
  } as never;
}

function parseResult(res: Awaited<ReturnType<typeof callCoreCapabilityAdapter>> | ReturnType<typeof wrapResult>) {
  const item = res?.content?.[0];
  if (!item || item.type !== 'text') throw new Error('Expected text content');
  return JSON.parse(item.text) as Record<string, unknown>;
}

async function createSpecialistBot(controllerHome: string, botId: string, repoId: string) {
  await callCoreCapabilityAdapter(makeCtx(controllerHome), 'capability_execute', {
    capability_id: 'bot.control',
    action: 'upsert',
    request_id: `upsert-assistant-${botId}`,
    arguments: {
      bot_id: 'mocha-assistant',
      name: 'Mocha Assistant',
      tier: 'assistant',
    },
  });
  const created = parseResult(
    await callCoreCapabilityAdapter(makeCtx(controllerHome), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'upsert',
      request_id: `upsert-${botId}`,
      arguments: {
        bot_id: botId,
        name: `Specialist ${botId}`,
        tier: 'specialist',
        parent_bot_id: 'mocha-assistant',
        default_repo_id: repoId,
        cadence_policy: {
          schemaVersion: 2,
          phases: [
            {
              id: 'analyze',
              title: 'Analyze',
              objective: 'Read and plan before mutating',
              writePolicy: 'readonly',
            },
            {
              id: 'implement',
              title: 'Implement',
              objective: 'Apply scoped changes',
              writePolicy: 'open',
            },
          ],
        },
      },
    }),
  );
  expect(created.bot).toBeDefined();
  return created;
}

describe('repo-level bot governance & MCP session auto-binding', () => {
  test('strict mode blocks unbound MCP mutations, allows readonly commands, and auto-binds on session_open', async () => {
    const h = tempHome();
    const repoId = 'repo_strict_demo';
    await createSpecialistBot(h, 'spec-coder', repoId);

    const setRes = parseResult(
      await callCoreCapabilityAdapter(makeCtx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'set_repo_policy',
        request_id: 'set-strict',
        arguments: {
          repo_id: repoId,
          enforcement_mode: 'strict',
          default_bot_id: 'spec-coder',
        },
      }),
    );
    expect((setRes.policy as { enforcementMode: string; defaultBotId?: string }).enforcementMode).toBe('strict');
    expect((setRes.policy as { defaultBotId?: string }).defaultBotId).toBe('spec-coder');

    const getRes = parseResult(
      await callCoreCapabilityAdapter(makeCtx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'get_repo_policy',
        request_id: 'get-strict',
        arguments: { repo_id: repoId },
      }),
    );
    expect((getRes.policy as { enforcementMode: string }).enforcementMode).toBe('strict');

    const overview = parseResult(
      await callCoreCapabilityAdapter(makeCtx(h), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'project_bots',
        request_id: 'overview-strict',
        arguments: { repo_id: repoId },
      }),
    );
    expect((overview.repoPolicy as { enforcementMode: string }).enforcementMode).toBe('strict');

    const sessionCtx = makeCtx(h, 'mcp-strict-session');

    // Readonly command is allowed without a bot session
    const readonlyGuard = guardBotExecuteCommand(sessionCtx, {
      repo_id: repoId,
      command: ['git', 'status', '-sb'],
    });
    expect(readonlyGuard.blocked).toBeUndefined();

    // Mutating execute_command is blocked with BOT_SESSION_REQUIRED
    const mutCmdGuard = guardBotExecuteCommand(sessionCtx, {
      repo_id: repoId,
      command: ['rm', 'foo.txt'],
    });
    expect(mutCmdGuard.blocked?.isError).toBe(true);
    const mutCmdErr = parseResult(mutCmdGuard.blocked!).error as Record<string, unknown>;
    expect(mutCmdErr.code).toBe('BOT_SESSION_REQUIRED');
    expect(mutCmdErr.enforcementMode).toBe('strict');
    expect(mutCmdErr.suggestedBotIds).toEqual(['spec-coder']);

    // direct_edit apply is also blocked with BOT_SESSION_REQUIRED
    const editBlocked = guardBotDirectEditApply(
      sessionCtx,
      { repo_id: repoId },
      { operations: [{ type: 'replace', path: 'src/a.ts' }] },
    );
    expect(editBlocked.blocked?.isError).toBe(true);
    expect((parseResult(editBlocked.blocked!).error as Record<string, unknown>).code).toBe('BOT_SESSION_REQUIRED');

    // Open a bot session in this MCP session -> auto-binds!
    const opened = parseResult(
      await callCoreCapabilityAdapter(sessionCtx, 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_open',
        request_id: 'open-strict',
        arguments: { bot_id: 'spec-coder', repo_id: repoId },
      }),
    );
    const runId = (opened.run as { runId: string }).runId;
    expect(resolveMcpSessionBotRunId('mcp-strict-session', repoId)).toBe(runId);

    // Without passing bot_run_id, direct_edit now enforces the bound run's readonly phase!
    const readonlyPhaseEdit = guardBotDirectEditApply(
      sessionCtx,
      { repo_id: repoId },
      { operations: [{ type: 'replace', path: 'src/a.ts' }] },
    );
    expect(readonlyPhaseEdit.blocked?.isError).toBe(true);
    const phaseErr = parseResult(readonlyPhaseEdit.blocked!).error as Record<string, unknown>;
    expect(phaseErr.code).toBe('BOT_WRITE_GUARD_BLOCKED');
    expect(phaseErr.phaseId).toBe('analyze');

    // Shift to implement (open) phase -> direct_edit without bot_run_id succeeds & records mutation receipt
    await callCoreCapabilityAdapter(sessionCtx, 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_shift',
      request_id: 'shift-implement',
      arguments: { run_id: runId, target_phase_id: 'implement', reason: 'manual' },
    });
    const openPhaseEdit = guardBotDirectEditApply(
      sessionCtx,
      { repo_id: repoId },
      { operations: [{ type: 'replace', path: 'src/a.ts' }] },
    );
    expect(openPhaseEdit.blocked).toBeUndefined();
    const runAfterEdit = readBotSessionRun(h, runId);
    expect(runAfterEdit?.recordedMutations?.some((m) => m.path === 'src/a.ts')).toBe(true);

    // Complete session -> auto-unbinds; next unbound mutation is blocked again
    await callCoreCapabilityAdapter(sessionCtx, 'capability_execute', {
      capability_id: 'bot.control',
      action: 'session_complete',
      request_id: 'complete-strict',
      arguments: { run_id: runId, outcome: 'clean', summary: 'done' },
    });
    expect(resolveMcpSessionBotRunId('mcp-strict-session', repoId)).toBeUndefined();
    const afterCompleteEdit = guardBotDirectEditApply(
      sessionCtx,
      { repo_id: repoId },
      { operations: [{ type: 'replace', path: 'src/a.ts' }] },
    );
    expect(afterCompleteEdit.blocked?.isError).toBe(true);
    expect((parseResult(afterCompleteEdit.blocked!).error as Record<string, unknown>).code).toBe(
      'BOT_SESSION_REQUIRED',
    );
  });

  test('advisory mode allows unbound mutations and attaches non-blocking botGovernanceAdvisory', async () => {
    const h = tempHome();
    const repoId = 'repo_advisory_demo';
    await createSpecialistBot(h, 'spec-helper', repoId);
    await callCoreCapabilityAdapter(makeCtx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'set_repo_policy',
      request_id: 'set-advisory',
      arguments: { repo_id: repoId, enforcement_mode: 'advisory', default_bot_id: 'spec-helper' },
    });

    const guard = guardBotDirectEditApply(
      makeCtx(h, 'mcp-advisory-session'),
      { repo_id: repoId },
      { operations: [{ type: 'replace', path: 'src/b.ts' }] },
    );
    expect(guard.blocked).toBeUndefined();
    expect(guard.advisoryWarnings?.length).toBe(1);
    expect(guard.advisoryWarnings?.[0]).toContain('BOT_SESSION_ADVISORY');

    const baseResult = wrapResult({ ok: true, changed: ['src/b.ts'] });
    const withNotice = attachBotGovernanceAdvisory(baseResult, guard.advisoryWarnings);
    const parsed = parseResult(withNotice);
    expect((parsed.botGovernanceAdvisory as { nonBlocking: boolean; warnings: string[] }).nonBlocking).toBe(true);
    expect((parsed.botGovernanceAdvisory as { warnings: string[] }).warnings[0]).toContain('spec-helper');
  });

  test('stale external run completion auto-unbinds MCP session cleanly and falls back to BOT_SESSION_REQUIRED', async () => {
    const h = tempHome();
    const repoId = 'repo_stale_demo';
    await createSpecialistBot(h, 'spec-a', repoId);
    await callCoreCapabilityAdapter(makeCtx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'set_repo_policy',
      request_id: 'set-strict-stale',
      arguments: { repo_id: repoId, enforcement_mode: 'strict' },
    });

    const sessionCtx = makeCtx(h, 'mcp-stale-session');
    const opened = parseResult(
      await callCoreCapabilityAdapter(sessionCtx, 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_open',
        request_id: 'open-stale',
        arguments: { bot_id: 'spec-a', repo_id: repoId },
      }),
    );
    const runId = (opened.run as { runId: string }).runId;

    // Complete externally (bypassing this MCP session's unbind)
    completeBotSessionRun(h, { runId, outcome: 'clean', summary: 'external complete' });

    const editGuard = guardBotDirectEditApply(
      sessionCtx,
      { repo_id: repoId },
      { operations: [{ type: 'replace', path: 'src/c.ts' }] },
    );
    expect(editGuard.blocked?.isError).toBe(true);
    expect((parseResult(editGuard.blocked!).error as Record<string, unknown>).code).toBe('BOT_SESSION_REQUIRED');
    expect(resolveMcpSessionBotRunId('mcp-stale-session', repoId)).toBeUndefined();
  });

  test('off mode and unset policy impose zero interception or advisory overhead', () => {
    const h = tempHome();
    const guard = guardBotDirectEditApply(
      makeCtx(h, 'mcp-off-session'),
      { repo_id: 'repo_unconfigured' },
      { operations: [{ type: 'replace', path: 'src/d.ts' }] },
    );
    expect(guard.blocked).toBeUndefined();
    expect(guard.advisoryWarnings).toBeUndefined();
    expect(resolveRepoBotGovernanceContext(h, 'repo_unconfigured', 'mcp-off-session')).toBeUndefined();
  });

  test('resolveRepoBotGovernanceContext surfaces strict/advisory policy and live MCP session binding', async () => {
    const h = tempHome();
    const repoId = 'repo_ctx_demo';
    await createSpecialistBot(h, 'spec-ctx', repoId);
    await callCoreCapabilityAdapter(makeCtx(h), 'capability_execute', {
      capability_id: 'bot.control',
      action: 'set_repo_policy',
      request_id: 'set-ctx-strict',
      arguments: { repo_id: repoId, enforcement_mode: 'strict', default_bot_id: 'spec-ctx' },
    });

    const beforeOpen = resolveRepoBotGovernanceContext(h, repoId, 'mcp-ctx-session');
    expect(beforeOpen?.enforcementMode).toBe('strict');
    expect(beforeOpen?.defaultBotId).toBe('spec-ctx');
    expect(beforeOpen?.boundRunId).toBeNull();
    expect(beforeOpen?.suggestedBotIds).toEqual(['spec-ctx']);

    const opened = parseResult(
      await callCoreCapabilityAdapter(makeCtx(h, 'mcp-ctx-session'), 'capability_execute', {
        capability_id: 'bot.control',
        action: 'session_open',
        request_id: 'open-ctx',
        arguments: { bot_id: 'spec-ctx', repo_id: repoId },
      }),
    );
    const runId = (opened.run as { runId: string }).runId;
    const afterOpen = resolveRepoBotGovernanceContext(h, repoId, 'mcp-ctx-session');
    expect(afterOpen?.boundRunId).toBe(runId);
  });
});
