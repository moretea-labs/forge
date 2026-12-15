import {
  readControlPlaneRecord,
  writeControlPlaneRecord,
  type ControlPlaneRecord,
} from '../control-plane/persistence/sqlite-store';
import type { ModelWireProtocol, ModelWorkType, RoutableModelCandidate } from '../../../packages/kernel/models/api';

const NAMESPACE = 'native_agent_run';

/** A trusted tool/admission owner rejected the invocation before any effect. */
export class NativeAgentActionDeniedError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'NativeAgentActionDeniedError';
  }
}

export type CredentialKind =
  | 'api_key'
  | 'endpoint_scoped_keychain'
  | 'session_token'
  | 'browser_cookie'
  | 'oauth_consumer'
  | 'codex_cli'
  | 'claude_cli'
  | 'joycode_session';

export interface ProviderCredentialRecord {
  credentialRef: string;
  endpoint: string;
  kind: CredentialKind;
  secretValue?: string;
}

export type CredentialResolution =
  | { status: 'ready'; endpoint: string; credentialRef: string }
  | { status: 'missing'; endpoint: string; reason: 'CREDENTIAL_NOT_FOUND' }
  | { status: 'unsupported'; endpoint: string; kind: CredentialKind; reason: 'UNSUPPORTED_CONSUMER_OR_SESSION_AUTH' };

export const DIRECT_TOOL_NAMES = ['read_file', 'edit_file', 'run_command', 'run_test'] as const;
export type DirectToolName = (typeof DIRECT_TOOL_NAMES)[number];

export type DirectToolDispatcher = {
  read_file: (args: { path: string }) => Promise<{ ok: boolean; content?: string; error?: string }>;
  edit_file: (args: { path: string; content: string }) => Promise<{ ok: boolean; sha256?: string; error?: string }>;
  run_command: (args: {
    command: string;
  }) => Promise<{ ok: boolean; exitCode: number; output?: string; error?: string }>;
  run_test: (args: {
    target: string;
  }) => Promise<{ ok: boolean; passed: number; failed: number; output?: string; error?: string }>;
};

export type NativeAgentEventType =
  | 'loop_started'
  | 'action_denied'
  | 'model_turn_requested'
  | 'tool_dispatched'
  | 'tool_completed'
  | 'tool_failed'
  | 'tool_deduplicated'
  | 'usage_attributed'
  | 'budget_exhausted'
  | 'quota_exhausted'
  | 'provider_switched'
  | 'cancelled'
  | 'transport_failed'
  | 'completion_rejected'
  | 'unknown_effect_detected'
  | 'unknown_effect_reconciled'
  | 'restarted_recovered'
  | 'completed';

export interface NativeToolResultRecord {
  receiptId?: string;
  stepIndex: number;
  toolName: DirectToolName;
  argsDigest: string;
  ok: boolean;
  outcome: 'succeeded' | 'failed' | 'unknown_effect';
  summary: string;
  content?: string;
  sha256?: string;
  exitCode?: number;
  output?: string;
  passed?: number;
  failed?: number;
  error?: string;
  recordedAt: string;
}

export interface CompletedToolReceipt {
  receiptId: string;
  toolName: DirectToolName;
  argsDigest: string;
  completedAt: string;
  providerId: string;
  modelId: string;
  result?: NativeToolResultRecord;
}

export interface PendingToolDispatch {
  receiptId: string;
  toolName: DirectToolName;
  argsDigest: string;
  stepIndex: number;
  dispatchedAt: string;
}

export interface NativeAgentBudgetState {
  maxSteps: number;
  maxTokens?: number;
  spentSteps: number;
  spentTokens: number;
}

export interface NativeAgentEvent {
  seq: number;
  type: NativeAgentEventType;
  providerId: string;
  modelId: string;
  protocol: ModelWireProtocol;
  toolName?: DirectToolName;
  detail?: string;
  at: string;
}

export interface ProviderUsageAttribution {
  providerId: string;
  modelId: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  turns: number;
}

export interface PendingUnknownExternalEffect {
  toolName: DirectToolName;
  receiptId?: string;
  argsDigest?: string;
  error: string;
  detectedAt: string;
}

export type UnknownEffectResolution = 'confirmed_applied' | 'confirmed_not_applied';

export interface NativeAgentRunState {
  schemaVersion: 1;
  runId: string;
  taskId: string;
  repoId: string;
  objective?: string;
  workType: ModelWorkType;
  contextRefs: string[];
  status: 'running' | 'paused' | 'cancelled' | 'completed' | 'failed';
  activeProviderId: string;
  activeModelId: string;
  activeProtocol: ModelWireProtocol;
  hasUnknownExternalEffects: boolean;
  pendingUnknownEffect?: PendingUnknownExternalEffect;
  pendingToolDispatch?: PendingToolDispatch;
  completedTools: DirectToolName[];
  completedReceipts: CompletedToolReceipt[];
  toolResults: NativeToolResultRecord[];
  budgets: NativeAgentBudgetState;
  events: NativeAgentEvent[];
  usageByProviderModel: Record<string, ProviderUsageAttribution>;
  evidenceRefs: string[];
  updatedAt: string;
}

export interface NativeProviderTurnResponse {
  kind: 'tool_call' | 'complete' | 'quota_exhausted';
  toolCall?: { name: DirectToolName; args: Record<string, unknown>; idempotencyKey?: string };
  usage?: { promptTokens: number; completionTokens: number; totalTokens: number };
  summary?: string;
  evidenceRef?: string;
}

export type NativeProviderTransport = (input: {
  provider: RoutableModelCandidate;
  credentialRef: string;
  stepIndex: number;
  runId: string;
  taskId: string;
  objective?: string;
  contextRefs: string[];
  completedTools: DirectToolName[];
  toolResults: NativeToolResultRecord[];
  lastToolResult?: NativeToolResultRecord;
  budgets: NativeAgentBudgetState;
  signal: AbortSignal;
}) => Promise<NativeProviderTurnResponse>;

export interface LoopRuntimeContext {
  controllerHome: string;
  workType: ModelWorkType;
  credentials: readonly ProviderCredentialRecord[];
  directTools: DirectToolDispatcher;
  localCodexTransport?: NativeProviderTransport;
  mutableCandidates: RoutableModelCandidate[];
  state: NativeAgentRunState;
  provider: RoutableModelCandidate;
  revision: number | null;
}

export function recordNativeAgentActionDenied(ctx: LoopRuntimeContext, error: NativeAgentActionDeniedError): void {
  ctx.state.pendingToolDispatch = undefined;
  ctx.state.status = 'paused';
  ctx.state.updatedAt = new Date().toISOString();
  appendEvent(ctx.state, 'action_denied', ctx.provider, { detail: error.reason });
  ctx.revision = saveNativeAgentRun(ctx.controllerHome, ctx.state, ctx.revision, 'native_agent_action_denied').revision;
}

export function readNativeAgentRun(
  controllerHome: string,
  repoId: string,
  runId: string,
): ControlPlaneRecord<NativeAgentRunState> | undefined {
  return readControlPlaneRecord<NativeAgentRunState>(controllerHome, NAMESPACE, repoId, runId);
}

export function reconcileUnknownExternalEffects(input: {
  controllerHome: string;
  repoId: string;
  runId: string;
  resolution: UnknownEffectResolution;
  detail?: string;
  evidenceRef?: string;
}): ControlPlaneRecord<NativeAgentRunState> {
  const existing = readNativeAgentRun(input.controllerHome, input.repoId, input.runId);
  if (!existing) {
    throw new Error(`NATIVE_AGENT_RUN_NOT_FOUND:${input.runId}`);
  }
  const state = structuredClone(existing.value);
  if (!state.hasUnknownExternalEffects) {
    return existing;
  }
  const pending = state.pendingUnknownEffect;
  const pendingTool = pending?.toolName;
  if (input.resolution === 'confirmed_applied' && pendingTool) {
    state.completedTools.push(pendingTool);
    if (pending?.receiptId && pending?.argsDigest) {
      state.completedReceipts.push({
        receiptId: pending.receiptId,
        toolName: pendingTool,
        argsDigest: pending.argsDigest,
        completedAt: new Date().toISOString(),
        providerId: state.activeProviderId,
        modelId: state.activeModelId,
      });
    }
  }
  state.hasUnknownExternalEffects = false;
  state.pendingUnknownEffect = undefined;
  if (input.evidenceRef) {
    state.evidenceRefs.push(input.evidenceRef);
  }
  state.events.push({
    seq: state.events.length + 1,
    type: 'unknown_effect_reconciled',
    providerId: state.activeProviderId,
    modelId: state.activeModelId,
    protocol: state.activeProtocol,
    ...(pendingTool ? { toolName: pendingTool } : {}),
    detail: input.detail ? `${input.resolution}:${input.detail}` : input.resolution,
    at: new Date().toISOString(),
  });
  state.updatedAt = new Date().toISOString();
  return saveNativeAgentRun(input.controllerHome, state, existing.revision, 'native_agent_unknown_effect_reconciled');
}

export function saveNativeAgentRun(
  controllerHome: string,
  state: NativeAgentRunState,
  expectedRevision: number | null,
  action: string,
): ControlPlaneRecord<NativeAgentRunState> {
  return writeControlPlaneRecord(controllerHome, {
    namespace: NAMESPACE,
    scope: state.repoId,
    key: state.runId,
    schemaVersion: 1,
    value: state,
    action,
    expectedRevision,
  });
}

export function appendEvent(
  state: NativeAgentRunState,
  type: NativeAgentEventType,
  provider: Pick<RoutableModelCandidate, 'providerId' | 'modelId' | 'protocol'>,
  extra?: { toolName?: DirectToolName; detail?: string },
): void {
  state.events.push({
    seq: state.events.length + 1,
    type,
    providerId: provider.providerId,
    modelId: provider.modelId,
    protocol: provider.protocol,
    ...(extra?.toolName ? { toolName: extra.toolName } : {}),
    ...(extra?.detail ? { detail: extra.detail } : {}),
    at: new Date().toISOString(),
  });
}
