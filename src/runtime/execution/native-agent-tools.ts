import { createHash } from 'crypto';
import type { ControlPlaneRecord } from '../control-plane/persistence/sqlite-store';
import {
  appendEvent,
  saveNativeAgentRun,
  NativeAgentActionDeniedError,
  recordNativeAgentActionDenied,
  DIRECT_TOOL_NAMES,
  type DirectToolName,
  type NativeToolResultRecord,
  type NativeAgentRunState,
  type LoopRuntimeContext,
} from './native-agent-state';

const MAX_TOOL_RESULT_TEXT_BYTES = 4096;
const MAX_STORED_TOOL_RESULTS = 32;

function truncateBoundText(value: unknown, maxBytes = MAX_TOOL_RESULT_TEXT_BYTES): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;
  const sliced = Buffer.from(value, 'utf8').subarray(0, maxBytes).toString('utf8');
  return `${sliced}...[truncated]`;
}

function stableArgsDigest(args: Record<string, unknown>): string {
  const keys = Object.keys(args).sort();
  const normalized: Record<string, unknown> = {};
  for (const k of keys) normalized[k] = args[k];
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

function pushBoundedToolResult(state: NativeAgentRunState, record: NativeToolResultRecord): void {
  state.toolResults.push(record);
  if (state.toolResults.length > MAX_STORED_TOOL_RESULTS) {
    state.toolResults.splice(0, state.toolResults.length - MAX_STORED_TOOL_RESULTS);
  }
}

function buildToolResultRecord(
  toolName: DirectToolName,
  argsDigest: string,
  receiptId: string,
  stepIndex: number,
  rawResult: unknown,
): NativeToolResultRecord {
  const now = new Date().toISOString();
  const res = (rawResult && typeof rawResult === 'object' ? rawResult : {}) as Record<string, unknown>;
  const error = truncateBoundText(res.error);
  const content = truncateBoundText(res.content);
  const output = truncateBoundText(res.output);
  const sha256 = typeof res.sha256 === 'string' ? res.sha256 : undefined;
  const exitCode = typeof res.exitCode === 'number' ? res.exitCode : undefined;
  const passed = typeof res.passed === 'number' ? res.passed : undefined;
  const failed = typeof res.failed === 'number' ? res.failed : undefined;

  let succeeded = res.ok === true;
  if (toolName === 'run_command') {
    succeeded = res.ok === true && (exitCode === undefined || exitCode === 0);
  } else if (toolName === 'run_test') {
    succeeded = res.ok === true && (failed === undefined || failed === 0);
  }

  let summary = `${toolName} ${succeeded ? 'succeeded' : 'failed'}`;
  if (toolName === 'run_command' && exitCode !== undefined) {
    summary = `run_command exitCode=${exitCode}`;
  } else if (toolName === 'run_test' && passed !== undefined && failed !== undefined) {
    summary = `run_test passed=${passed} failed=${failed}`;
  } else if (error) {
    summary = `${toolName} failed: ${error}`;
  }

  return {
    receiptId,
    stepIndex,
    toolName,
    argsDigest,
    ok: succeeded,
    outcome: succeeded ? 'succeeded' : 'failed',
    summary,
    ...(content !== undefined ? { content } : {}),
    ...(sha256 !== undefined ? { sha256 } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(output !== undefined ? { output } : {}),
    ...(passed !== undefined ? { passed } : {}),
    ...(failed !== undefined ? { failed } : {}),
    ...(error !== undefined ? { error } : {}),
    recordedAt: now,
  };
}

export async function handleToolCallTurn(
  ctx: LoopRuntimeContext,
  toolCall: { name: DirectToolName; args: Record<string, unknown>; idempotencyKey?: string },
  stepIndex: number,
): Promise<ControlPlaneRecord<NativeAgentRunState> | null> {
  const { name, args } = toolCall;
  if (
    !DIRECT_TOOL_NAMES.includes(name) ||
    !Object.hasOwn(ctx.directTools, name) ||
    typeof ctx.directTools[name] !== 'function'
  ) {
    const denied = new NativeAgentActionDeniedError('NATIVE_AGENT_TOOL_NOT_ALLOWED');
    recordNativeAgentActionDenied(ctx, denied);
    throw denied;
  }
  const argsDigest = stableArgsDigest(args);
  const explicitKey = toolCall.idempotencyKey?.trim();
  const isReadonlyOrVerify = name === 'read_file' || name === 'run_test';
  const mutationEpoch = ctx.state.completedReceipts.filter((r) => r.toolName === 'edit_file').length;
  const receiptId = explicitKey
    ? explicitKey
    : name === 'run_command'
      ? createHash('sha256').update(`${name}:${argsDigest}:epoch:${mutationEpoch}`).digest('hex').slice(0, 24)
      : name === 'edit_file'
        ? createHash('sha256').update(`${name}:${argsDigest}`).digest('hex').slice(0, 24)
        : createHash('sha256')
            .update(`${name}:${argsDigest}:step:${ctx.state.budgets.spentSteps}`)
            .digest('hex')
            .slice(0, 24);

  const existingReceipt = ctx.state.completedReceipts.find((r) => r.receiptId === receiptId);
  if (existingReceipt) {
    if (explicitKey && existingReceipt.argsDigest !== argsDigest) {
      const now = new Date().toISOString();
      const mismatchResult: NativeToolResultRecord = {
        receiptId,
        stepIndex,
        toolName: name,
        argsDigest,
        ok: false,
        outcome: 'failed',
        summary: `${name} failed: IDEMPOTENCY_KEY_ARGS_MISMATCH`,
        error: `IDEMPOTENCY_KEY_ARGS_MISMATCH: key ${receiptId} already bound to different args`,
        recordedAt: now,
      };
      pushBoundedToolResult(ctx.state, mismatchResult);
      ctx.state.budgets.spentSteps += 1;
      appendEvent(ctx.state, 'tool_failed', ctx.provider, {
        toolName: name,
        detail: `receipt=${receiptId}:IDEMPOTENCY_KEY_ARGS_MISMATCH`,
      });
      ctx.state.updatedAt = now;
      const record = saveNativeAgentRun(ctx.controllerHome, ctx.state, ctx.revision, 'native_agent_tool_failed');
      ctx.revision = record.revision;
      return null;
    }

    if (!isReadonlyOrVerify || explicitKey) {
      const now = new Date().toISOString();
      appendEvent(ctx.state, 'tool_deduplicated', ctx.provider, {
        toolName: name,
        detail: `receipt=${receiptId}`,
      });
      if (existingReceipt.result) {
        pushBoundedToolResult(ctx.state, {
          ...existingReceipt.result,
          stepIndex,
          recordedAt: now,
        });
      }
      ctx.state.updatedAt = now;
      const record = saveNativeAgentRun(ctx.controllerHome, ctx.state, ctx.revision, 'native_agent_tool_deduplicated');
      ctx.revision = record.revision;
      return null;
    }
  }

  const dispatchNow = new Date().toISOString();
  appendEvent(ctx.state, 'tool_dispatched', ctx.provider, {
    toolName: name,
    detail: `receipt=${receiptId}`,
  });

  if (!isReadonlyOrVerify) {
    ctx.state.pendingToolDispatch = {
      receiptId,
      toolName: name,
      argsDigest,
      stepIndex,
      dispatchedAt: dispatchNow,
    };
    ctx.state.updatedAt = dispatchNow;
    const dispatchRecord = saveNativeAgentRun(
      ctx.controllerHome,
      ctx.state,
      ctx.revision,
      'native_agent_tool_dispatched',
    );
    ctx.revision = dispatchRecord.revision;
  }

  const handler = ctx.directTools[name] as (a: Record<string, unknown>) => Promise<unknown>;
  let rawResult: unknown;
  try {
    rawResult = await handler(args);
  } catch (err) {
    ctx.state.pendingToolDispatch = undefined;
    if (err instanceof NativeAgentActionDeniedError) {
      recordNativeAgentActionDenied(ctx, err);
      throw err;
    }
    const message = err instanceof Error ? err.message : String(err);
    const now = new Date().toISOString();
    // Error wording cannot prove that a mutating tool had no effect.
    if (name === 'read_file') {
      const failedRecord: NativeToolResultRecord = {
        receiptId,
        stepIndex,
        toolName: name,
        argsDigest,
        ok: false,
        outcome: 'failed',
        summary: `${name} failed: ${message}`,
        error: truncateBoundText(message) ?? message,
        recordedAt: now,
      };
      pushBoundedToolResult(ctx.state, failedRecord);
      ctx.state.budgets.spentSteps += 1;
      appendEvent(ctx.state, 'tool_failed', ctx.provider, {
        toolName: name,
        detail: message,
      });
      ctx.state.updatedAt = now;
      const record = saveNativeAgentRun(ctx.controllerHome, ctx.state, ctx.revision, 'native_agent_tool_failed');
      ctx.revision = record.revision;
      return null;
    }

    ctx.state.status = 'paused';
    ctx.state.hasUnknownExternalEffects = true;
    ctx.state.pendingUnknownEffect = {
      toolName: name,
      receiptId,
      argsDigest,
      error: message,
      detectedAt: now,
    };
    pushBoundedToolResult(ctx.state, {
      receiptId,
      stepIndex,
      toolName: name,
      argsDigest,
      ok: false,
      outcome: 'unknown_effect',
      summary: `${name} unknown_effect: ${message}`,
      error: truncateBoundText(message) ?? message,
      recordedAt: now,
    });
    appendEvent(ctx.state, 'unknown_effect_detected', ctx.provider, {
      toolName: name,
      detail: message,
    });
    ctx.state.updatedAt = now;
    return saveNativeAgentRun(ctx.controllerHome, ctx.state, ctx.revision, 'native_agent_unknown_effect_paused');
  }

  ctx.state.pendingToolDispatch = undefined;
  const now = new Date().toISOString();
  const toolResult = buildToolResultRecord(name, argsDigest, receiptId, stepIndex, rawResult);
  pushBoundedToolResult(ctx.state, toolResult);
  ctx.state.budgets.spentSteps += 1;

  if (toolResult.ok) {
    ctx.state.completedTools.push(name);
    ctx.state.completedReceipts.push({
      receiptId,
      toolName: name,
      argsDigest,
      completedAt: now,
      providerId: ctx.provider.providerId,
      modelId: ctx.provider.modelId,
      result: toolResult,
    });
    appendEvent(ctx.state, 'tool_completed', ctx.provider, {
      toolName: name,
      detail: toolResult.summary,
    });
    ctx.state.updatedAt = now;
    const record = saveNativeAgentRun(ctx.controllerHome, ctx.state, ctx.revision, 'native_agent_tool_step');
    ctx.revision = record.revision;
    return null;
  }

  appendEvent(ctx.state, 'tool_failed', ctx.provider, {
    toolName: name,
    detail: toolResult.summary,
  });
  ctx.state.updatedAt = now;
  const record = saveNativeAgentRun(ctx.controllerHome, ctx.state, ctx.revision, 'native_agent_tool_failed');
  ctx.revision = record.revision;
  return null;
}
