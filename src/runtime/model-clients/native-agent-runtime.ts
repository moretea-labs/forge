import { randomUUID } from 'crypto';
import {
  readControlPlaneRecord,
  writeControlPlaneRecord,
  type ControlPlaneRecord,
} from '../control-plane/persistence/sqlite-store';
import {
  canSwitchModelSafely,
  routeModelCandidate,
  type ModelWireProtocol,
  type RoutableModelCandidate,
} from '../autopilot/model-routing';

const NAMESPACE = 'native_agent_run';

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

const UNSUPPORTED_AUTH_KINDS = new Set<CredentialKind>([
  'session_token',
  'browser_cookie',
  'oauth_consumer',
  'codex_cli',
  'claude_cli',
  'joycode_session',
]);

export function normalizeProviderEndpoint(endpoint: string): string | undefined {
  if (typeof endpoint !== 'string' || !endpoint.trim()) return undefined;
  try {
    const url = new URL(endpoint.trim());
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
      return undefined;
    }
    return url.toString().replace(/\/$/, '');
  } catch {
    return undefined;
  }
}

export function resolveProviderCredentialBinding(input: {
  endpoint: string;
  credentialRef: string;
  records: readonly ProviderCredentialRecord[];
}): CredentialResolution {
  const normalized = normalizeProviderEndpoint(input.endpoint);
  if (!normalized) {
    return { status: 'missing', endpoint: input.endpoint, reason: 'CREDENTIAL_NOT_FOUND' };
  }
  const match = input.records.find(
    (rec) => rec.credentialRef === input.credentialRef && normalizeProviderEndpoint(rec.endpoint) === normalized,
  );
  if (!match) {
    return { status: 'missing', endpoint: normalized, reason: 'CREDENTIAL_NOT_FOUND' };
  }
  if (UNSUPPORTED_AUTH_KINDS.has(match.kind)) {
    return {
      status: 'unsupported',
      endpoint: normalized,
      kind: match.kind,
      reason: 'UNSUPPORTED_CONSUMER_OR_SESSION_AUTH',
    };
  }
  if (!match.secretValue?.trim()) {
    return { status: 'missing', endpoint: normalized, reason: 'CREDENTIAL_NOT_FOUND' };
  }
  return { status: 'ready', endpoint: normalized, credentialRef: match.credentialRef };
}

export type DirectToolName = 'read_file' | 'edit_file' | 'run_command' | 'run_test';

export type DirectToolDispatcher = {
  read_file: (args: { path: string }) => Promise<{ ok: boolean; content?: string }>;
  edit_file: (args: { path: string; content: string }) => Promise<{ ok: boolean; sha256?: string }>;
  run_command: (args: { command: string }) => Promise<{ ok: boolean; exitCode: number; output?: string }>;
  run_test: (args: { target: string }) => Promise<{ ok: boolean; passed: number; failed: number }>;
};

export type NativeAgentEventType =
  | 'loop_started'
  | 'model_turn_requested'
  | 'tool_dispatched'
  | 'tool_completed'
  | 'usage_attributed'
  | 'quota_exhausted'
  | 'provider_switched'
  | 'cancelled'
  | 'unknown_effect_detected'
  | 'unknown_effect_reconciled'
  | 'restarted_recovered'
  | 'completed';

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
  error: string;
  detectedAt: string;
}

export type UnknownEffectResolution = 'confirmed_applied' | 'confirmed_not_applied';

export interface NativeAgentRunState {
  schemaVersion: 1;
  runId: string;
  taskId: string;
  repoId: string;
  status: 'running' | 'paused' | 'cancelled' | 'completed' | 'failed';
  activeProviderId: string;
  activeModelId: string;
  activeProtocol: ModelWireProtocol;
  hasUnknownExternalEffects: boolean;
  pendingUnknownEffect?: PendingUnknownExternalEffect;
  completedTools: DirectToolName[];
  events: NativeAgentEvent[];
  usageByProviderModel: Record<string, ProviderUsageAttribution>;
  evidenceRefs: string[];
  updatedAt: string;
}

export interface NativeProviderTurnResponse {
  kind: 'tool_call' | 'complete' | 'quota_exhausted';
  toolCall?: { name: DirectToolName; args: Record<string, unknown> };
  usage?: { promptTokens: number; completionTokens: number; totalTokens: number };
  summary?: string;
  evidenceRef?: string;
}

export type NativeProviderTransport = (input: {
  provider: RoutableModelCandidate;
  credentialRef: string;
  stepIndex: number;
  completedTools: DirectToolName[];
  signal: AbortSignal;
}) => Promise<NativeProviderTurnResponse>;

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
  const pendingTool = state.pendingUnknownEffect?.toolName;
  if (input.resolution === 'confirmed_applied' && pendingTool) {
    state.completedTools.push(pendingTool);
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

function saveNativeAgentRun(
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

function appendEvent(
  state: NativeAgentRunState,
  type: NativeAgentEventType,
  provider: RoutableModelCandidate,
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

function attributeUsage(
  state: NativeAgentRunState,
  provider: RoutableModelCandidate,
  usage?: { promptTokens: number; completionTokens: number; totalTokens: number },
): void {
  if (!usage) return;
  const key = `${provider.providerId}:${provider.modelId}`;
  const prev = state.usageByProviderModel[key] ?? {
    providerId: provider.providerId,
    modelId: provider.modelId,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    turns: 0,
  };
  state.usageByProviderModel[key] = {
    ...prev,
    promptTokens: prev.promptTokens + usage.promptTokens,
    completionTokens: prev.completionTokens + usage.completionTokens,
    totalTokens: prev.totalTokens + usage.totalTokens,
    turns: prev.turns + 1,
  };
  appendEvent(state, 'usage_attributed', provider, {
    detail: `tokens=${usage.totalTokens}`,
  });
}

interface LoopRuntimeContext {
  controllerHome: string;
  credentials: readonly ProviderCredentialRecord[];
  directTools: DirectToolDispatcher;
  mutableCandidates: RoutableModelCandidate[];
  state: NativeAgentRunState;
  provider: RoutableModelCandidate;
  revision: number | null;
}

function saveCancelledRun(ctx: LoopRuntimeContext): ControlPlaneRecord<NativeAgentRunState> {
  ctx.state.status = 'cancelled';
  appendEvent(ctx.state, 'cancelled', ctx.provider);
  ctx.state.updatedAt = new Date().toISOString();
  return saveNativeAgentRun(ctx.controllerHome, ctx.state, ctx.revision, 'native_agent_cancelled');
}

function handleQuotaExhaustedTurn(ctx: LoopRuntimeContext): ControlPlaneRecord<NativeAgentRunState> | null {
  appendEvent(ctx.state, 'quota_exhausted', ctx.provider);
  const switchCheck = canSwitchModelSafely({
    atExecutionBoundary: true,
    hasUnknownExternalEffects: ctx.state.hasUnknownExternalEffects,
  });
  if (!switchCheck.allowed) {
    ctx.state.status = 'paused';
    ctx.state.updatedAt = new Date().toISOString();
    return saveNativeAgentRun(ctx.controllerHome, ctx.state, ctx.revision, 'native_agent_paused');
  }
  const exhaustedTarget = ctx.mutableCandidates.find(
    (c) => c.providerId === ctx.provider.providerId && c.modelId === ctx.provider.modelId,
  );
  if (exhaustedTarget) exhaustedTarget.quotaState = 'exhausted';
  const nextRoute = routeModelCandidate({ workType: 'coding', candidates: ctx.mutableCandidates });
  const nextProvider = nextRoute.selected;
  const nextCred = resolveProviderCredentialBinding({
    endpoint: nextProvider.endpoint,
    credentialRef: nextProvider.credentialBindingRef ?? '',
    records: ctx.credentials,
  });
  if (nextCred.status !== 'ready') throw new Error(nextCred.reason);
  ctx.provider = nextProvider;
  ctx.state.activeProviderId = nextProvider.providerId;
  ctx.state.activeModelId = nextProvider.modelId;
  ctx.state.activeProtocol = nextProvider.protocol;
  appendEvent(ctx.state, 'provider_switched', nextProvider, { detail: 'automatic_quota_failover' });
  ctx.state.updatedAt = new Date().toISOString();
  const record = saveNativeAgentRun(ctx.controllerHome, ctx.state, ctx.revision, 'native_agent_provider_switched');
  ctx.revision = record.revision;
  return null;
}

async function handleToolCallTurn(
  ctx: LoopRuntimeContext,
  toolCall: { name: DirectToolName; args: Record<string, unknown> },
): Promise<ControlPlaneRecord<NativeAgentRunState> | null> {
  const { name, args } = toolCall;
  appendEvent(ctx.state, 'tool_dispatched', ctx.provider, { toolName: name });
  const handler = ctx.directTools[name] as (a: Record<string, unknown>) => Promise<unknown>;
  try {
    await handler(args);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    ctx.state.status = 'paused';
    ctx.state.hasUnknownExternalEffects = true;
    ctx.state.pendingUnknownEffect = {
      toolName: name,
      error: message,
      detectedAt: new Date().toISOString(),
    };
    appendEvent(ctx.state, 'unknown_effect_detected', ctx.provider, {
      toolName: name,
      detail: message,
    });
    ctx.state.updatedAt = new Date().toISOString();
    return saveNativeAgentRun(ctx.controllerHome, ctx.state, ctx.revision, 'native_agent_unknown_effect_paused');
  }
  ctx.state.completedTools.push(name);
  appendEvent(ctx.state, 'tool_completed', ctx.provider, { toolName: name });
  ctx.state.updatedAt = new Date().toISOString();
  const record = saveNativeAgentRun(ctx.controllerHome, ctx.state, ctx.revision, 'native_agent_tool_step');
  ctx.revision = record.revision;
  return null;
}

function initializeRunState(input: {
  existing: ControlPlaneRecord<NativeAgentRunState> | undefined;
  runId: string;
  taskId: string;
  repoId: string;
  provider: RoutableModelCandidate;
}): NativeAgentRunState {
  if (input.existing) {
    return structuredClone(input.existing.value);
  }
  return {
    schemaVersion: 1,
    runId: input.runId,
    taskId: input.taskId,
    repoId: input.repoId,
    status: 'running',
    activeProviderId: input.provider.providerId,
    activeModelId: input.provider.modelId,
    activeProtocol: input.provider.protocol,
    hasUnknownExternalEffects: false,
    completedTools: [],
    events: [],
    usageByProviderModel: {},
    evidenceRefs: [],
    updatedAt: new Date().toISOString(),
  };
}

export async function runNativeAgentLoop(input: {
  controllerHome: string;
  repoId: string;
  taskId: string;
  runId?: string;
  candidates: RoutableModelCandidate[];
  credentials: readonly ProviderCredentialRecord[];
  directTools: DirectToolDispatcher;
  transport: NativeProviderTransport;
  signal?: AbortSignal;
  maxSteps?: number;
}): Promise<ControlPlaneRecord<NativeAgentRunState>> {
  const signal = input.signal ?? new AbortController().signal;
  const runId = input.runId ?? `native_run_${randomUUID().replaceAll('-', '')}`;
  const existing = readNativeAgentRun(input.controllerHome, input.repoId, runId);

  const mutableCandidates = input.candidates.map((c) => ({ ...c }));
  const provider = routeModelCandidate({ workType: 'coding', candidates: mutableCandidates }).selected;
  const cred = resolveProviderCredentialBinding({
    endpoint: provider.endpoint,
    credentialRef: provider.credentialBindingRef ?? '',
    records: input.credentials,
  });
  if (cred.status !== 'ready') throw new Error(cred.reason);

  const state = initializeRunState({ existing, runId, taskId: input.taskId, repoId: input.repoId, provider });
  const ctx: LoopRuntimeContext = {
    controllerHome: input.controllerHome,
    credentials: input.credentials,
    directTools: input.directTools,
    mutableCandidates,
    state,
    provider,
    revision: existing?.revision ?? null,
  };

  if (existing && state.hasUnknownExternalEffects) {
    state.status = 'paused';
    state.updatedAt = new Date().toISOString();
    return saveNativeAgentRun(input.controllerHome, state, ctx.revision, 'native_agent_blocked_unknown_effect');
  }

  if (existing) {
    state.status = 'running';
    state.activeProviderId = provider.providerId;
    state.activeModelId = provider.modelId;
    state.activeProtocol = provider.protocol;
    appendEvent(state, 'restarted_recovered', provider, {
      detail: `resumed_from_completed_tools=${state.completedTools.length}`,
    });
  } else {
    appendEvent(state, 'loop_started', provider);
  }
  ctx.revision = saveNativeAgentRun(input.controllerHome, state, ctx.revision, 'native_agent_started').revision;

  const maxSteps = input.maxSteps ?? 16;
  for (let step = 0; step < maxSteps; step += 1) {
    if (signal.aborted) return saveCancelledRun(ctx);

    appendEvent(state, 'model_turn_requested', ctx.provider);
    const turn = await input.transport({
      provider: ctx.provider,
      credentialRef: ctx.provider.credentialBindingRef ?? '',
      stepIndex: step,
      completedTools: [...state.completedTools],
      signal,
    });
    if (signal.aborted) return saveCancelledRun(ctx);

    attributeUsage(state, ctx.provider, turn.usage);

    if (turn.kind === 'quota_exhausted') {
      const paused = handleQuotaExhaustedTurn(ctx);
      if (paused) return paused;
      continue;
    }
    if (turn.kind === 'tool_call' && turn.toolCall) {
      const paused = await handleToolCallTurn(ctx, turn.toolCall);
      if (paused) return paused;
      continue;
    }
    if (turn.kind === 'complete') {
      state.status = 'completed';
      if (turn.evidenceRef) state.evidenceRefs.push(turn.evidenceRef);
      appendEvent(state, 'completed', ctx.provider, { detail: turn.summary });
      state.updatedAt = new Date().toISOString();
      return saveNativeAgentRun(input.controllerHome, state, ctx.revision, 'native_agent_completed');
    }
  }

  state.status = 'paused';
  state.updatedAt = new Date().toISOString();
  return saveNativeAgentRun(input.controllerHome, state, ctx.revision, 'native_agent_max_steps_paused');
}
