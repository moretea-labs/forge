import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeBotRepoPolicyAction } from '../../adapters/mcp/runtime-gateway/bot-policy-actions';
import { openBotSession } from '../../src/runtime/bots/cadence-engine';
import { getBotRepoPolicy, readBotSessionRun, upsertBotProfile } from '../../src/runtime/bots/store';

let home: string;
const repoId = 'repo_policy_actions_test';

function parsePayload(res: ReturnType<typeof executeBotRepoPolicyAction>): Record<string, unknown> {
  const sc = (res as { structuredContent?: Record<string, unknown> }).structuredContent;
  if (sc) return sc;
  const text = (res as { content?: Array<{ type: string; text?: string }> }).content?.find((c) => c.type === 'text')?.text;
  return JSON.parse(text ?? '{}') as Record<string, unknown>;
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'forge-policy-actions-'));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

test('get_repo_policy returns default shape before any policy is configured', () => {
  const payload = parsePayload(executeBotRepoPolicyAction(home, 'get_repo_policy', {}, repoId));
  expect(payload.repoId).toBe(repoId);
  expect(payload.supportsRelease).toBe(true);
  expect(payload.supportsStage).toBe(true);
  expect(payload.policy).toBeNull();
  expect(payload.release).toBeUndefined();
  expect(payload.stagePolicy).toBeUndefined();
});

test('set_repo_policy persists valid fields, preserves wipCap when omitted, and clears on null', () => {
  const setRes = parsePayload(
    executeBotRepoPolicyAction(
      home,
      'set_repo_policy',
      {
        enforcement_mode: 'advisory',
        stage: 'beta_hardening',
        wip_cap: 5,
        auto_transition: true,
        release_submit_policy: 'auto_testflight',
        focus_scopes: ['runtime', 'gateway'],
        stage_directive: 'Keep changes minimal',
      },
      repoId,
    ),
  );
  const policy = setRes.policy as Record<string, unknown>;
  expect(policy.enforcementMode).toBe('advisory');
  expect(policy.stage).toBe('beta_hardening');
  expect(policy.wipCap).toBe(5);
  expect(policy.autoTransition).toBe(true);
  expect(policy.releaseSubmitPolicy).toBe('auto_testflight');
  expect(policy.focusScopes).toEqual(['runtime', 'gateway']);
  expect(policy.stageDirective).toBe('Keep changes minimal');

  const preserved = parsePayload(
    executeBotRepoPolicyAction(home, 'set_repo_policy', { enforcement_mode: 'strict' }, repoId),
  ).policy as Record<string, unknown>;
  expect(preserved.enforcementMode).toBe('strict');
  expect(preserved.wipCap).toBe(5);

  const cleared = parsePayload(
    executeBotRepoPolicyAction(home, 'set_repo_policy', { enforcement_mode: 'strict', wip_cap: null }, repoId),
  ).policy as Record<string, unknown>;
  expect(cleared.wipCap).toBeUndefined();
});

test('set_repo_policy rejects invalid wip_cap values instead of silently preserving existing value', () => {
  executeBotRepoPolicyAction(
    home,
    'set_repo_policy',
    { enforcement_mode: 'advisory', stage: 'beta_hardening', wip_cap: 8 },
    repoId,
  );

  for (const invalid of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '5', 0, -1, 51, 2.5, true]) {
    expect(() =>
      executeBotRepoPolicyAction(home, 'set_repo_policy', { enforcement_mode: 'advisory', wip_cap: invalid }, repoId),
    ).toThrow(/BOT_REPO_POLICY_WIP_CAP_INVALID/);
  }

  expect(getBotRepoPolicy(home, repoId)?.wipCap).toBe(8);
});

test('set_repo_policy rejects invalid stage and release_submit_policy', () => {
  expect(() =>
    executeBotRepoPolicyAction(home, 'set_repo_policy', { enforcement_mode: 'advisory', stage: 'invalid_stage' }, repoId),
  ).toThrow(/BOT_REPO_POLICY_STAGE_INVALID/);

  expect(() =>
    executeBotRepoPolicyAction(
      home,
      'set_repo_policy',
      { enforcement_mode: 'advisory', release_submit_policy: 'invalid_policy' },
      repoId,
    ),
  ).toThrow(/BOT_REPO_POLICY_RELEASE_SUBMIT_POLICY_INVALID/);
});

test('reconcile_stage returns expected no-op payload when policy is absent', () => {
  const payload = parsePayload(executeBotRepoPolicyAction(home, 'reconcile_stage', {}, repoId));
  expect(payload.repoId).toBe(repoId);
  expect((payload.transition as { transitioned: boolean }).transitioned).toBe(false);
  expect(payload.policy).toBeNull();
});

function registerBot(botId: string, collaborationRole?: string) {
  upsertBotProfile(home, {
    botId,
    name: botId,
    tier: 'assistant',
    ...(collaborationRole ? { metadata: { collaborationRole } } : {}),
    cadencePolicy: {
      schemaVersion: 2,
      phases: [{ id: 'work', title: 'work', objective: 'work', writePolicy: 'open' }],
    },
  });
}

test('set_repo_policy retires stale active runs on stage/default_bot_id switch while preserving defaultBotId and readonly-auditor', () => {
  registerBot('qa-hardener');
  registerBot('product-builder');
  registerBot('bug-hunter', 'readonly-auditor');

  executeBotRepoPolicyAction(
    home,
    'set_repo_policy',
    { enforcement_mode: 'strict', stage: 'harden', default_bot_id: 'qa-hardener', auto_transition: true },
    repoId,
  );

  const staleQaRun = openBotSession(home, {
    botId: 'qa-hardener',
    repoId,
    runId: 'stale-qa-run',
  }).run;
  const builderRun = openBotSession(home, {
    botId: 'product-builder',
    repoId,
    runId: 'target-builder-run',
    newRun: true,
  }).run;
  const auditorRun = openBotSession(home, {
    botId: 'bug-hunter',
    repoId,
    runId: 'readonly-auditor-run',
    newRun: true,
  }).run;

  const payload = parsePayload(
    executeBotRepoPolicyAction(
      home,
      'set_repo_policy',
      { enforcement_mode: 'strict', stage: 'build', default_bot_id: 'product-builder' },
      repoId,
    ),
  );

  expect(payload.closedRunIds).toEqual([staleQaRun.runId]);
  expect(readBotSessionRun(home, staleQaRun.runId)?.status).toBe('completed');
  expect(readBotSessionRun(home, staleQaRun.runId)?.outcome).toBe('clean');
  expect(readBotSessionRun(home, builderRun.runId)?.status).toBe('active');
  expect(readBotSessionRun(home, auditorRun.runId)?.status).toBe('active');
});

test('reconcile_stage retires stale non-default active runs even when no stage transitionSuggestion exists', () => {
  registerBot('qa-hardener');
  registerBot('product-builder');
  registerBot('bug-hunter', 'readonly-auditor');

  executeBotRepoPolicyAction(
    home,
    'set_repo_policy',
    { enforcement_mode: 'strict', stage: 'build', default_bot_id: 'product-builder', auto_transition: true },
    repoId,
  );

  const staleQaRun = openBotSession(home, {
    botId: 'qa-hardener',
    repoId,
    runId: 'orphan-qa-run',
  }).run;
  const auditorRun = openBotSession(home, {
    botId: 'bug-hunter',
    repoId,
    runId: 'auditor-stays-active',
    newRun: true,
  }).run;

  const payload = parsePayload(executeBotRepoPolicyAction(home, 'reconcile_stage', {}, repoId));
  expect((payload.transition as { transitioned: boolean }).transitioned).toBe(false);
  expect(payload.closedRunIds).toEqual([staleQaRun.runId]);
  expect(readBotSessionRun(home, staleQaRun.runId)?.status).toBe('completed');
  expect(readBotSessionRun(home, staleQaRun.runId)?.outcome).toBe('clean');
  expect(readBotSessionRun(home, auditorRun.runId)?.status).toBe('active');
});
