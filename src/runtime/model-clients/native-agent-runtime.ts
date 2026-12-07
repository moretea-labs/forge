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
    (rec) =>
      rec.credentialRef === input.credentialRef &&
      normalizeProviderEndpoint(rec.endpoint) === normalized,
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
  let route = routeModelCandidate({ workType: 'coding', candidates: mutableCandidates });
  let provider = route.selected;

  let cred = resolveProviderCredentialBinding({
    endpoint: provider.endpoint,
    credentialRef: provider.credentialBindingRef,
    records: input.credentials,
  });
  if (cred.status !== 'ready') {
    throw new Error(cred.status === 'unsupported' ? cred.reason : cred.reason);
  }

  let state: NativeAgentRunState = existing
    ? structuredClone(existing.value)
    : {
        schemaVersion: 1,
        runId,
        taskId: input.taskId,
        repoId: input.repoId,
        status: 'running',
        activeProviderId: provider.providerId,
        activeModelId: provider.modelId,
        activeProtocol: provider.protocol,
        hasUnknownExternalEffects: false,
        completedTools: [],
        events: [],
        usageByProviderModel: {},
        evidenceRefs: [],
        updatedAt: new Date().toISOString(),
      };

  let revision = existing?.revision ?? null;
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
  let record = saveNativeAgentRun(input.controllerHome, state, revision, 'native_agent_started');
  revision = record.revision;

  const maxSteps = input.maxSteps ?? 16;
  for (let step = 0; step < maxSteps; step += 1) {
    if (signal.aborted) {
      state.status = 'cancelled';
      appendEvent(state, 'cancelled', provider);
      state.updatedAt = new Date().toISOString();
      return saveNativeAgentRun(input.controllerHome, state, revision, 'native_agent_cancelled');
    }

    appendEvent(state, 'model_turn_requested', provider);
    const turn = await input.transport({
      provider,
      credentialRef: cred.credentialRef,
      stepIndex: step,
      completedTools: [...state.completedTools],
      signal,
    });

    if (signal.aborted) {
      state.status = 'cancelled';
      appendEvent(state, 'cancelled', provider);
      state.updatedAt = new Date().toISOString();
      return saveNativeAgentRun(input.controllerHome, state, revision, 'native_agent_cancelled');
    }

    attributeUsage(state, provider, turn.usage);

    if (turn.kind === 'quota_exhausted') {
      appendEvent(state, 'quota_exhausted', provider);
      const switchCheck = canSwitchModelSafely({
        atExecutionBoundary: true,
        hasUnknownExternalEffects: state.hasUnknownExternalEffects,
      });
      if (!switchCheck.allowed) {
        state.status = 'paused';
        state.updatedAt = new Date().toISOString();
        return saveNativeAgentRun(input.controllerHome, state, revision, 'native_agent_paused');
      }
      const exhaustedTarget = mutableCandidates.find(
        (c) => c.providerId === provider.providerId && c.modelId === provider.modelId,
      );
      if (exhaustedTarget) exhaustedTarget.quotaState = 'exhausted';
      route = routeModelCandidate({ workType: 'coding', candidates: mutableCandidates });
      provider = route.selected;
      cred = resolveProviderCredentialBinding({
        endpoint: provider.endpoint,
        credentialRef: provider.credentialBindingRef,
        records: input.credentials,
      });
      if (cred.status !== 'ready') throw new Error(cred.reason);
      state.activeProviderId = provider.providerId;
      state.activeModelId = provider.modelId;
      state.activeProtocol = provider.protocol;
      appendEvent(state, 'provider_switched', provider, { detail: 'automatic_quota_failover' });
      state.updatedAt = new Date().toISOString();
      record = saveNativeAgentRun(input.controllerHome, state, revision, 'native_agent_provider_switched');
      revision = record.revision;
      continue;
    }

    if (turn.kind === 'tool_call' && turn.toolCall) {
      const { name, args } = turn.toolCall;
      appendEvent(state, 'tool_dispatched', provider, { toolName: name });
      const handler = input.directTools[name] as (a: Record<string, unknown>) => Promise<unknown>;
      await handler(args);
      state.completedTools.push(name);
      appendEvent(state, 'tool_completed', provider, { toolName: name });
      state.updatedAt = new Date().toISOString();
      record = saveNativeAgentRun(input.controllerHome, state, revision, 'native_agent_tool_step');
      revision = record.revision;
      continue;
    }

    if (turn.kind === 'complete') {
      state.status = 'completed';
      if (turn.evidenceRef) state.evidenceRefs.push(turn.evidenceRef);
      appendEvent(state, 'completed', provider, { detail: turn.summary });
      state.updatedAt = new Date().toISOString();
      return saveNativeAgentRun(input.controllerHome, state, revision, 'native_agent_completed');
    }
  }

  state.status = 'paused';
  state.updatedAt = new Date().toISOString();
  return saveNativeAgentRun(input.controllerHome, state, revision, 'native_agent_max_steps_paused');
}
