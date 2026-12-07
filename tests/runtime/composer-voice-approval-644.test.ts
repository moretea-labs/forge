import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AutopilotScopeTarget } from '../../src/runtime/autopilot/multi-scope';
import {
  authorizeApprovedClientExecution,
  createComposerState,
  createVoiceInputState,
  executeScopedAutopilotTurn,
  reduceComposerState,
  resumeScopedAutopilot,
  transitionVoiceInput,
} from '../../src/runtime/projections/composer-voice-approval';

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-644-cva-'));
  dirs.push(dir);
  return dir;
}

describe('Composer / Voice / Precise Approval Semantics (#644)', () => {
  test('manages Composer busy/error/attachment/keyboard states without losing draft on error', () => {
    let state = createComposerState();
    expect(state.canSend).toBe(false);

    state = reduceComposerState(state, { type: 'set_text', text: 'Ship release check' }).state;
    state = reduceComposerState(state, {
      type: 'add_attachment',
      attachment: { id: 'att_1', name: 'spec.md', mimeType: 'text/markdown', sizeBytes: 128 },
    }).state;
    expect(state.canSend).toBe(true);

    const newline = reduceComposerState(state, { type: 'submit', hasShiftModifier: true });
    expect(newline.effect).toBe('newline');
    expect(newline.state.busy).toBe(false);

    const sent = reduceComposerState(newline.state, { type: 'submit' });
    expect(sent.effect).toBe('send');
    expect(sent.state.busy).toBe(true);
    expect(sent.state.canStop).toBe(true);

    const errored = reduceComposerState(sent.state, { type: 'set_error', error: 'Network timeout' }).state;
    expect(errored.busy).toBe(false);
    expect(errored.error).toBe('Network timeout');
    expect(errored.text).toContain('Ship release check');
    expect(errored.attachments).toHaveLength(1);
  });

  test('enforces Voice permission, multilingual editable draft only (never auto-sends or invokes tools), and cancel/interruption', () => {
    const denied = transitionVoiceInput(createVoiceInputState('not_determined', 'zh-CN'), {
      type: 'start',
      permission: 'denied',
    });
    expect(denied.status).toBe('permission_denied');
    expect(denied.autoSend).toBe(false);
    expect(denied.canInvokeToolsAutonomously).toBe(false);

    let voice = transitionVoiceInput(createVoiceInputState('granted', 'zh-CN'), { type: 'start' });
    voice = transitionVoiceInput(voice, { type: 'transcript_chunk', text: '检查测试状态' });
    voice = transitionVoiceInput(voice, { type: 'stop_to_draft' });
    expect(voice.status).toBe('draft_ready');
    expect(voice.editableTranscript).toBe('检查测试状态');
    expect(voice.autoSend).toBe(false);
    expect(voice.canInvokeToolsAutonomously).toBe(false);

    voice = transitionVoiceInput(voice, { type: 'edit_draft', text: '检查测试状态并输出报告' });
    expect(voice.editableTranscript).toBe('检查测试状态并输出报告');

    const interrupted = transitionVoiceInput(voice, { type: 'interrupt' });
    expect(interrupted.status).toBe('interrupted');

    const cancelled = transitionVoiceInput(interrupted, { type: 'cancel' });
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.editableTranscript).toBe('');
  });

  test('separates model ACCEPT from user approval, blocks stale revisions, and runs refine -> approve -> checkpoint -> complete', async () => {
    const home = tempHome();
    const target: AutopilotScopeTarget = {
      kind: 'plan',
      projectId: 'proj_644',
      repoId: 'repo_644',
      checkoutId: 'chk_644',
      planId: 'plan_644',
      requirementId: 'req_644',
      requirementRevision: 4,
      planRevision: 2,
    };

    // Model ACCEPT alone is never execution authorization
    expect(() =>
      authorizeApprovedClientExecution({
        controllerHome: home,
        target,
        expectedRequirementRevision: 4,
        expectedPlanRevision: 2,
        modelAcceptedPlan: true,
        userConfirmedExecution: false,
      }),
    ).toThrow(/USER_EXECUTION_APPROVAL_REQUIRED/);

    // Stale revision fails closed
    expect(() =>
      authorizeApprovedClientExecution({
        controllerHome: home,
        target,
        expectedRequirementRevision: 3,
        expectedPlanRevision: 2,
        modelAcceptedPlan: true,
        userConfirmedExecution: true,
      }),
    ).toThrow(/STALE_REVISION_APPROVAL_DENIED/);

    // Exact revision + user confirmation starts durable Autopilot execution
    const started = authorizeApprovedClientExecution({
      controllerHome: home,
      target,
      expectedRequirementRevision: 4,
      expectedPlanRevision: 2,
      modelAcceptedPlan: true,
      userConfirmedExecution: true,
      policy: { checkpointPlanIds: ['plan_644'] },
    });
    expect(started.value.status).toBe('running');

    const checkpointed = await executeScopedAutopilotTurn({
      controllerHome: home,
      repoId: target.repoId,
      scopeKey: started.value.scopeKey,
      modelRound: async () => ({
        usage: { totalTokens: 120 },
        decision: { action: 'continue', summary: 'Ready for checkpoint review', currentPlanId: 'plan_644' },
      }),
    });
    expect(checkpointed.record.value.status).toBe('paused');
    expect(checkpointed.record.value.stopReason).toBe('human_checkpoint:plan_644');

    resumeScopedAutopilot({
      controllerHome: home,
      repoId: target.repoId,
      scopeKey: started.value.scopeKey,
      approvedCheckpointRunId: started.value.runId,
      approvedCheckpointPlanId: 'plan_644',
    });

    const completed = await executeScopedAutopilotTurn({
      controllerHome: home,
      repoId: target.repoId,
      scopeKey: started.value.scopeKey,
      modelRound: async () => ({
        usage: { totalTokens: 80 },
        decision: { action: 'complete', summary: 'Delivered after approval', evidenceRefs: ['ev_644'] },
      }),
    });
    expect(completed.record.value.status).toBe('completed');
    expect(completed.record.value.evidenceRefs).toEqual(['ev_644']);
  });
});
