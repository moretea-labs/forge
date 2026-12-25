import {
  readNativeAgentRun,
  saveNativeAgentRun,
  appendEvent,
  NativeAgentActionDeniedError,
  recordNativeAgentActionDenied,
  type CredentialKind,
  type ProviderCredentialRecord,
  type CredentialResolution,
  type DirectToolDispatcher,
  type NativeAgentRunState,
  type NativeProviderTransport,
  type NativeProviderTurnResponse,
  type LoopRuntimeContext,
} from './native-agent-state';
import { handleToolCallTurn } from './native-agent-tools';
import { isLocalCodexCandidate, CODEX_LOCAL_BINDING } from '../agents/codex-native-transport';
export { readNativeAgentRun, reconcileUnknownExternalEffects } from './native-agent-state';
export type {
  CredentialKind,
  ProviderCredentialRecord,
  CredentialResolution,
  DirectToolName,
  DirectToolDispatcher,
  NativeAgentEventType,
  NativeToolResultRecord,
  CompletedToolReceipt,
  PendingToolDispatch,
  NativeAgentBudgetState,
  NativeAgentEvent,
  ProviderUsageAttribution,
  PendingUnknownExternalEffect,
  UnknownEffectResolution,
  NativeAgentRunState,
  NativeProviderTurnResponse,
  NativeProviderTransport,
} from './native-agent-state';

import { randomUUID } from 'crypto';
import type { ControlPlaneRecord } from '../control-plane/persistence/sqlite-store';
import {
  canSwitchModelSafely,
  routeModelCandidate,
  type ModelWorkType,
  type RoutableModelCandidate,
} from '../../../packages/kernel/models/api';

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
    const host = url.hostname.toLowerCase();
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !host ||
      host.startsWith('.') ||
      host.endsWith('.') ||
      host.split('.').some((label) => !label)
    ) {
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

export function deriveModelWorkTypeFromTask(input: {
  workType?: ModelWorkType;
  objective?: string;
  taskId?: string;
}): ModelWorkType {
  if (input.workType) return input.workType;
  const text = `${input.objective ?? ''} ${input.taskId ?? ''}`.toLowerCase();
  if (/\b(review|audit|inspect)\b|审查|评审/.test(text)) return 'review';
  if (/\b(plan|planning|architect|design|roadmap)\b|规划|设计|方案/.test(text)) return 'planning';
  if (/\b(research|investigate|analyze|survey)\b|调研|分析/.test(text)) return 'research';
  if (/\b(triage|classify|incident|alert)\b|分诊|分类/.test(text)) return 'triage';
  if (/\b(summarize|translate|simple|quick)\b|摘要|翻译/.test(text)) return 'simple';
  return 'coding';
}

function attributeUsage(
  state: NativeAgentRunState,
  provider: RoutableModelCandidate,
  usage?: { promptTokens: number; completionTokens: number; totalTokens: number },
): void {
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
    promptTokens: prev.promptTokens + (usage?.promptTokens ?? 0),
    completionTokens: prev.completionTokens + (usage?.completionTokens ?? 0),
    totalTokens: prev.totalTokens + (usage?.totalTokens ?? 0),
    turns: prev.turns + 1,
  };
  if (usage) {
    state.budgets.spentTokens += usage.totalTokens;
    appendEvent(state, 'usage_attributed', provider, { detail: `tokens=${usage.totalTokens}` });
  }
}

function saveCancelledRun(ctx: LoopRuntimeContext): ControlPlaneRecord<NativeAgentRunState> {
  ctx.state.status = 'cancelled';
  appendEvent(ctx.state, 'cancelled', ctx.provider);
  ctx.state.updatedAt = new Date().toISOString();
  return saveNativeAgentRun(ctx.controllerHome, ctx.state, ctx.revision, 'native_agent_cancelled');
}

function resolveNativeTransportCredential(
  provider: RoutableModelCandidate,
  records: readonly ProviderCredentialRecord[],
  localCodexTransport?: NativeProviderTransport,
): CredentialResolution {
  if (isLocalCodexCandidate(provider) && localCodexTransport) {
    // The official app-server verifies ChatGPT sign-in at inference time.
    return { status: 'ready', endpoint: provider.endpoint, credentialRef: CODEX_LOCAL_BINDING };
  }
  return resolveProviderCredentialBinding({
    endpoint: provider.endpoint,
    credentialRef: provider.credentialBindingRef ?? '',
    records,
  });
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
  const nextRoute = routeModelCandidate({ workType: ctx.workType, candidates: ctx.mutableCandidates });
  const nextProvider = nextRoute.selected;
  const nextCred = resolveNativeTransportCredential(nextProvider, ctx.credentials, ctx.localCodexTransport);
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

function initializeRunState(input: {
  existing: ControlPlaneRecord<NativeAgentRunState> | undefined;
  runId: string;
  taskId: string;
  repoId: string;
  objective?: string;
  workType: ModelWorkType;
  contextRefs: string[];
  maxSteps: number;
  explicitMaxSteps?: number;
  maxTokens?: number;
  provider: RoutableModelCandidate;
}): NativeAgentRunState {
  if (input.existing) {
    const cloned = structuredClone(input.existing.value);
    cloned.workType = cloned.workType ?? input.workType;
    cloned.contextRefs = cloned.contextRefs ?? [...input.contextRefs];
    cloned.completedReceipts = cloned.completedReceipts ?? [];
    cloned.toolResults = cloned.toolResults ?? [];
    cloned.budgets = cloned.budgets ?? {
      maxSteps: input.maxSteps,
      ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
      spentSteps: cloned.completedTools.length,
      spentTokens: Object.values(cloned.usageByProviderModel).reduce((acc, u) => acc + u.totalTokens, 0),
    };
    if (input.explicitMaxSteps !== undefined) {
      cloned.budgets.maxSteps = input.explicitMaxSteps;
    }
    if (input.maxTokens !== undefined) cloned.budgets.maxTokens = input.maxTokens;
    return cloned;
  }
  return {
    schemaVersion: 1,
    runId: input.runId,
    taskId: input.taskId,
    repoId: input.repoId,
    ...(input.objective ? { objective: input.objective } : {}),
    workType: input.workType,
    contextRefs: [...input.contextRefs],
    status: 'running',
    activeProviderId: input.provider.providerId,
    activeModelId: input.provider.modelId,
    activeProtocol: input.provider.protocol,
    hasUnknownExternalEffects: false,
    completedTools: [],
    completedReceipts: [],
    toolResults: [],
    budgets: {
      maxSteps: input.maxSteps,
      ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
      spentSteps: 0,
      spentTokens: 0,
    },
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
  objective?: string;
  workType?: ModelWorkType;
  contextRefs?: string[];
  candidates: RoutableModelCandidate[];
  credentials: readonly ProviderCredentialRecord[];
  directTools: DirectToolDispatcher;
  transport: NativeProviderTransport;
  localCodexTransport?: NativeProviderTransport;
  signal?: AbortSignal;
  maxSteps?: number;
  maxTokens?: number;
}): Promise<ControlPlaneRecord<NativeAgentRunState>> {
  const signal = input.signal ?? new AbortController().signal;
  const runId = input.runId ?? `native_run_${randomUUID().replaceAll('-', '')}`;
  const existing = readNativeAgentRun(input.controllerHome, input.repoId, runId);
  if (existing) {
    const saved = existing.value;
    if (saved.runId !== runId || saved.repoId !== input.repoId || saved.taskId !== input.taskId) {
      throw new Error('NATIVE_AGENT_RUN_IDENTITY_MISMATCH');
    }
    // Read an already completed execution without requiring a provider or
    // invoking a second model round. A new objective needs a new Run.
    if (saved.status === 'completed' && !saved.pendingToolDispatch && !saved.hasUnknownExternalEffects) {
      return existing;
    }
    // Recovery belongs to the original Run, even when every provider is
    // offline. Never route or check credentials before preserving unknown effects.
    if (saved.pendingToolDispatch || saved.hasUnknownExternalEffects) {
      if (!saved.pendingToolDispatch && saved.status === 'paused') return existing;
      const state = structuredClone(saved);
      const interrupted = state.pendingToolDispatch;
      if (interrupted) {
        const now = new Date().toISOString();
        state.pendingToolDispatch = undefined;
        state.hasUnknownExternalEffects = true;
        state.pendingUnknownEffect = {
          toolName: interrupted.toolName,
          receiptId: interrupted.receiptId,
          argsDigest: interrupted.argsDigest,
          error: 'INTERRUPTED_DURING_TOOL_DISPATCH',
          detectedAt: now,
        };
        appendEvent(
          state,
          'unknown_effect_detected',
          {
            providerId: saved.activeProviderId,
            modelId: saved.activeModelId,
            protocol: saved.activeProtocol,
          },
          {
            toolName: interrupted.toolName,
            detail: 'INTERRUPTED_DURING_TOOL_DISPATCH:receipt=' + interrupted.receiptId,
          },
        );
      }
      state.status = 'paused';
      state.updatedAt = new Date().toISOString();
      return saveNativeAgentRun(
        input.controllerHome,
        state,
        existing.revision,
        'native_agent_interrupted_dispatch_paused',
      );
    }
  }
  const maxSteps = input.maxSteps ?? 16;
  const workType =
    existing?.value.workType ??
    deriveModelWorkTypeFromTask({
      workType: input.workType,
      objective: input.objective,
      taskId: input.taskId,
    });

  const mutableCandidates = input.candidates.map((c) => ({ ...c }));
  // Preserve the active provider when it remains eligible. A newly ranked
  // default alone is not a reason to switch an existing execution.
  const previousCandidate =
    existing &&
    mutableCandidates.find(
      (c) =>
        c.providerId === existing.value.activeProviderId &&
        c.modelId === existing.value.activeModelId &&
        c.protocol === existing.value.activeProtocol &&
        c.availability === 'ready' &&
        c.quotaState !== 'exhausted',
    );
  const provider = previousCandidate || routeModelCandidate({ workType, candidates: mutableCandidates }).selected;
  const cred = resolveNativeTransportCredential(provider, input.credentials, input.localCodexTransport);
  if (cred.status !== 'ready') throw new Error(cred.reason);

  const state = initializeRunState({
    existing,
    runId,
    taskId: input.taskId,
    repoId: input.repoId,
    objective: input.objective,
    workType,
    contextRefs: input.contextRefs ?? [],
    maxSteps,
    explicitMaxSteps: input.maxSteps,
    maxTokens: input.maxTokens,
    provider,
  });
  const ctx: LoopRuntimeContext = {
    controllerHome: input.controllerHome,
    workType,
    credentials: input.credentials,
    directTools: input.directTools,
    localCodexTransport: input.localCodexTransport,
    mutableCandidates,
    state,
    provider,
    revision: existing?.revision ?? null,
  };

  if (existing) {
    if (
      state.activeProviderId !== provider.providerId ||
      state.activeModelId !== provider.modelId ||
      state.activeProtocol !== provider.protocol
    ) {
      appendEvent(state, 'provider_switched', provider, { detail: 'explicit_resume_eligible_candidates' });
    }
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

  const remainingSteps = Math.max(0, state.budgets.maxSteps - state.budgets.spentSteps);
  if (remainingSteps === 0) {
    state.status = 'paused';
    appendEvent(state, 'budget_exhausted', ctx.provider, {
      detail: `steps=${state.budgets.spentSteps}/${state.budgets.maxSteps}`,
    });
    state.updatedAt = new Date().toISOString();
    return saveNativeAgentRun(input.controllerHome, state, ctx.revision, 'native_agent_step_budget_exhausted');
  }

  for (let step = 0; step < remainingSteps; step += 1) {
    if (signal.aborted) return saveCancelledRun(ctx);

    appendEvent(state, 'model_turn_requested', ctx.provider);
    const lastToolResult = state.toolResults[state.toolResults.length - 1];
    let turn: NativeProviderTurnResponse;
    try {
      const transport = isLocalCodexCandidate(ctx.provider) ? ctx.localCodexTransport : input.transport;
      if (!transport) throw new Error('CODEX_NATIVE_TRANSPORT_NOT_CONFIGURED');
      turn = await transport({
        provider: ctx.provider,
        credentialRef: ctx.provider.credentialBindingRef ?? '',
        stepIndex: step,
        runId: state.runId,
        taskId: state.taskId,
        ...(state.objective ? { objective: state.objective } : {}),
        contextRefs: [...state.contextRefs],
        completedTools: [...state.completedTools],
        toolResults: [...state.toolResults],
        ...(lastToolResult ? { lastToolResult } : {}),
        budgets: { ...state.budgets },
        signal,
      });
    } catch (err) {
      if (err instanceof NativeAgentActionDeniedError) {
        recordNativeAgentActionDenied(ctx, err);
        throw err;
      }
      if (signal.aborted) return saveCancelledRun(ctx);
      const message = err instanceof Error ? err.message : String(err);
      state.status = 'failed';
      appendEvent(state, 'transport_failed', ctx.provider, { detail: message });
      state.updatedAt = new Date().toISOString();
      return saveNativeAgentRun(input.controllerHome, state, ctx.revision, 'native_agent_transport_failed');
    }
    if (signal.aborted) return saveCancelledRun(ctx);

    attributeUsage(state, ctx.provider, turn.usage);
    if (state.budgets.maxTokens !== undefined && state.budgets.spentTokens >= state.budgets.maxTokens) {
      state.status = 'paused';
      appendEvent(state, 'budget_exhausted', ctx.provider, {
        detail: `spent=${state.budgets.spentTokens}/${state.budgets.maxTokens}`,
      });
      state.updatedAt = new Date().toISOString();
      return saveNativeAgentRun(input.controllerHome, state, ctx.revision, 'native_agent_budget_exhausted');
    }

    if (turn.kind === 'quota_exhausted') {
      const paused = handleQuotaExhaustedTurn(ctx);
      if (paused) return paused;
      continue;
    }
    if (turn.kind === 'tool_call' && turn.toolCall) {
      const paused = await handleToolCallTurn(ctx, turn.toolCall, step);
      if (paused) return paused;
      continue;
    }
    if (turn.kind === 'complete') {
      const latestResult = state.toolResults[state.toolResults.length - 1];
      if (latestResult && latestResult.outcome === 'failed' && !turn.evidenceRef) {
        appendEvent(state, 'completion_rejected', ctx.provider, {
          detail: `last_tool_failed:${latestResult.toolName}`,
        });
        continue;
      }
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
