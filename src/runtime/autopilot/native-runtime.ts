import type { ControlPlaneRecord } from '../control-plane/persistence/sqlite-store';
import { NativeAgentActionDeniedError } from '../execution/native-agent-state';
import {
  readNativeAgentRun,
  runNativeAgentLoop,
  type DirectToolDispatcher,
  type NativeAgentRunState,
  type NativeProviderTransport,
  type ProviderCredentialRecord,
} from '../execution/native-agent-runtime';
import {
  recordModelOutcomeEvidence,
  type ModelCapabilityProfile,
  type ModelWorkType,
  type RoutableModelCandidate,
} from './model-routing';
import { createCodexNativeTransport, isLocalCodexCandidate } from '../agents/codex-native-transport';
import type { FiniteDeliveryTarget } from './delivery-target-resolver';
import type { AutopilotRunStatus } from './types';
import {
  activeScopedAutopilotGrant,
  readScopedAutopilotRun,
  updateScopedAutopilotRun,
  validateScopedAutopilotAction,
  resolveScopedAutopilotDelivery,
  type ScopedAutopilotRun,
} from './multi-scope';

function summarizeNativeUsage(state?: NativeAgentRunState): {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  turns: number;
  toolCalls: number;
} {
  if (!state) {
    return { promptTokens: 0, completionTokens: 0, totalTokens: 0, turns: 0, toolCalls: 0 };
  }
  let promptTokens = 0;
  let completionTokens = 0;
  let totalTokens = 0;
  let turns = 0;
  for (const entry of Object.values(state.usageByProviderModel)) {
    promptTokens += entry.promptTokens;
    completionTokens += entry.completionTokens;
    totalTokens += entry.totalTokens;
    turns += entry.turns;
  }
  return {
    promptTokens,
    completionTokens,
    totalTokens,
    turns,
    toolCalls: state.budgets.spentSteps,
  };
}

function extractScopedActionGuardInput(toolCall: { name: string; args: Record<string, unknown> }): {
  toolName: string;
  commandText?: string;
  targetPlanId?: string;
  targetRequirementId?: string;
  expandScope?: boolean;
  risk?: 'readonly' | 'workspace_write' | 'remote_write' | 'destructive';
} {
  const args = toolCall.args;
  const riskValue = args.risk;
  const risk =
    riskValue === 'readonly' ||
    riskValue === 'workspace_write' ||
    riskValue === 'remote_write' ||
    riskValue === 'destructive'
      ? riskValue
      : undefined;
  return {
    toolName: toolCall.name,
    ...(typeof args.command === 'string' ? { commandText: args.command } : {}),
    ...(typeof args.targetPlanId === 'string' ? { targetPlanId: args.targetPlanId } : {}),
    ...(typeof args.targetRequirementId === 'string' ? { targetRequirementId: args.targetRequirementId } : {}),
    ...(args.expandScope === true ? { expandScope: true } : {}),
    ...(risk ? { risk } : {}),
  };
}

export async function executeScopedAutopilotWithNativeRuntime(input: {
  controllerHome: string;
  repoId: string;
  scopeKey: string;
  candidates: RoutableModelCandidate[];
  credentials: readonly ProviderCredentialRecord[];
  directTools: DirectToolDispatcher;
  transport: NativeProviderTransport;
  workType?: ModelWorkType;
  objective?: string;
  override?: { providerId: string; modelId: string; reason: string };
  signal?: AbortSignal;
  maxSteps?: number;
  updatedDeliveryTarget?: FiniteDeliveryTarget;
  maxParallelTargets?: number;
  capabilityProfile?: ModelCapabilityProfile;
}): Promise<{
  record: ControlPlaneRecord<ScopedAutopilotRun>;
  nativeRun?: ControlPlaneRecord<NativeAgentRunState>;
  updatedProfile?: ModelCapabilityProfile;
}> {
  const current = readScopedAutopilotRun(input.controllerHome, input.repoId, input.scopeKey);
  if (!current) throw new Error(`AUTOPILOT_RUN_NOT_FOUND: ${input.scopeKey}`);
  const run = current.value;
  if (run.status !== 'running') throw new Error(`AUTOPILOT_NOT_RUNNING: ${run.status}`);
  const assertInvocation = (latest: ScopedAutopilotRun): void => {
    if (latest.runId !== run.runId) throw new NativeAgentActionDeniedError('AUTOPILOT_RUN_SUPERSEDED');
    if (latest.grantId !== run.grantId) throw new NativeAgentActionDeniedError('AUTOPILOT_AUTHORIZATION_CHANGED');
  };

  const grant = activeScopedAutopilotGrant(input.controllerHome, run.scope);
  if (!grant || grant.grantId !== run.grantId) {
    const paused = updateScopedAutopilotRun(
      input.controllerHome,
      input.repoId,
      input.scopeKey,
      (latest) => ({ ...latest, status: 'paused', stopReason: 'authorization_expired_or_revoked' }),
      'scoped_autopilot_auth_stopped',
    );
    return { record: paused };
  }

  if (run.usage.turns >= run.policy.maxTurns) {
    const paused = updateScopedAutopilotRun(
      input.controllerHome,
      input.repoId,
      input.scopeKey,
      (latest) => ({ ...latest, status: 'paused', stopReason: 'max_turns_reached' }),
      'scoped_autopilot_budget_paused',
    );
    return { record: paused };
  }

  if (run.usage.totalTokens >= run.policy.maxTotalTokens) {
    const paused = updateScopedAutopilotRun(
      input.controllerHome,
      input.repoId,
      input.scopeKey,
      (latest) => ({ ...latest, status: 'paused', stopReason: 'max_total_tokens_reached' }),
      'scoped_autopilot_budget_paused',
    );
    return { record: paused };
  }

  if (run.usage.toolCalls >= run.policy.maxToolCalls) {
    const paused = updateScopedAutopilotRun(
      input.controllerHome,
      input.repoId,
      input.scopeKey,
      (latest) => ({ ...latest, status: 'paused', stopReason: 'max_tool_calls_reached' }),
      'scoped_autopilot_budget_paused',
    );
    return { record: paused };
  }

  let effectiveCandidates = input.candidates;
  if (input.override) {
    const matched = input.candidates.find(
      (c) => c.providerId === input.override?.providerId && c.modelId === input.override?.modelId,
    );
    if (!matched) {
      throw new Error(`AUTOPILOT_OVERRIDE_CANDIDATE_NOT_FOUND: ${input.override.providerId}/${input.override.modelId}`);
    }
    effectiveCandidates = [matched];
  }

  const nativeRunId = run.nativeRunId ?? `native_${run.runId}`;
  const beforeNative = readNativeAgentRun(input.controllerHome, input.repoId, nativeRunId)?.value;
  const beforeUsage = summarizeNativeUsage(beforeNative);

  const remainingTokens = Math.max(1, run.policy.maxTotalTokens - run.usage.totalTokens);
  const remainingTurns = Math.max(1, run.policy.maxTurns - run.usage.turns);
  const effectiveMaxSteps = input.maxSteps !== undefined ? Math.min(input.maxSteps, remainingTurns) : remainingTurns;

  const requireRunnableScope = (beforeInference = false): ScopedAutopilotRun => {
    const latest = readScopedAutopilotRun(input.controllerHome, input.repoId, input.scopeKey)?.value;
    if (latest) assertInvocation(latest);
    if (!latest || latest.status !== 'running') {
      throw new NativeAgentActionDeniedError(`AUTOPILOT_NOT_RUNNING:${latest?.status ?? 'missing'}`);
    }
    const activeGrant = activeScopedAutopilotGrant(input.controllerHome, latest.scope);
    if (!activeGrant || activeGrant.grantId !== latest.grantId) {
      throw new NativeAgentActionDeniedError('authorization_expired_or_revoked');
    }
    const currentUsage = summarizeNativeUsage(
      readNativeAgentRun(input.controllerHome, input.repoId, nativeRunId)?.value,
    );
    if (latest.usage.toolCalls + currentUsage.toolCalls - beforeUsage.toolCalls >= latest.policy.maxToolCalls) {
      throw new NativeAgentActionDeniedError('max_tool_calls_reached');
    }
    if (beforeInference && latest.usage.turns + currentUsage.turns - beforeUsage.turns >= latest.policy.maxTurns) {
      throw new NativeAgentActionDeniedError('max_turns_reached');
    }
    return latest;
  };

  const guardTool = (name: string, args: Record<string, unknown>): void => {
    const guard = validateScopedAutopilotAction(requireRunnableScope(), extractScopedActionGuardInput({ name, args }));
    if (!guard.allowed) {
      throw new NativeAgentActionDeniedError(guard.reason ?? 'AUTOPILOT_IMPLICIT_AUTHORIZATION_DENIED');
    }
  };

  const codexTransport = effectiveCandidates.some(isLocalCodexCandidate) ? createCodexNativeTransport() : undefined;
  const guardedCodexTransport: NativeProviderTransport | undefined = codexTransport
    ? async (args) => {
        requireRunnableScope(true);
        return codexTransport(args);
      }
    : undefined;
  const guardedTransport: NativeProviderTransport = async (args) => {
    requireRunnableScope(true);
    return input.transport(args);
  };

  const guardedTools: DirectToolDispatcher = {
    read_file: async (args) => {
      guardTool('read_file', args);
      return input.directTools.read_file(args);
    },
    edit_file: async (args) => {
      guardTool('edit_file', args);
      return input.directTools.edit_file(args);
    },
    run_command: async (args) => {
      guardTool('run_command', args);
      return input.directTools.run_command(args);
    },
    run_test: async (args) => {
      guardTool('run_test', args);
      return input.directTools.run_test(args);
    },
  };

  let nativeRun: ControlPlaneRecord<NativeAgentRunState>;
  try {
    nativeRun = await runNativeAgentLoop({
      controllerHome: input.controllerHome,
      repoId: input.repoId,
      taskId: run.scopeKey,
      runId: nativeRunId,
      ...(input.objective ? { objective: input.objective } : {}),
      ...(input.workType ? { workType: input.workType } : {}),
      contextRefs: [...run.advisoryBroadcastIds],
      candidates: effectiveCandidates,
      credentials: input.credentials,
      directTools: guardedTools,
      transport: guardedTransport,
      ...(guardedCodexTransport ? { localCodexTransport: guardedCodexTransport } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
      maxSteps: (beforeNative?.budgets.spentSteps ?? 0) + effectiveMaxSteps,
      maxTokens: beforeUsage.totalTokens + remainingTokens,
    });
  } catch (err) {
    if (err instanceof NativeAgentActionDeniedError) {
      const latestNative = readNativeAgentRun(input.controllerHome, input.repoId, nativeRunId);
      const afterBlockedUsage = summarizeNativeUsage(latestNative?.value);
      const blocked = updateScopedAutopilotRun(
        input.controllerHome,
        input.repoId,
        input.scopeKey,
        (latest) => {
          assertInvocation(latest);
          return {
            ...latest,
            nativeRunId,
            status:
              latest.status !== 'running'
                ? latest.status
                : ['authorization_expired_or_revoked', 'max_turns_reached', 'max_tool_calls_reached'].includes(
                      err.reason,
                    )
                  ? 'paused'
                  : 'blocked',
            stopReason: latest.status !== 'running' ? latest.stopReason : err.reason,
            usage: {
              promptTokens:
                latest.usage.promptTokens + Math.max(0, afterBlockedUsage.promptTokens - beforeUsage.promptTokens),
              completionTokens:
                latest.usage.completionTokens +
                Math.max(0, afterBlockedUsage.completionTokens - beforeUsage.completionTokens),
              totalTokens:
                latest.usage.totalTokens + Math.max(0, afterBlockedUsage.totalTokens - beforeUsage.totalTokens),
              turns: latest.usage.turns + Math.max(0, afterBlockedUsage.turns - beforeUsage.turns),
              toolCalls: latest.usage.toolCalls + Math.max(0, afterBlockedUsage.toolCalls - beforeUsage.toolCalls),
            },
          };
        },
        'scoped_autopilot_action_blocked',
      );
      return { record: blocked, ...(latestNative ? { nativeRun: latestNative } : {}) };
    }
    throw err;
  }

  const afterUsage = summarizeNativeUsage(nativeRun.value);
  const deltaPrompt = Math.max(0, afterUsage.promptTokens - beforeUsage.promptTokens);
  const deltaCompletion = Math.max(0, afterUsage.completionTokens - beforeUsage.completionTokens);
  const deltaTotal = Math.max(0, afterUsage.totalTokens - beforeUsage.totalTokens);
  const deltaTurns = Math.max(0, afterUsage.turns - beforeUsage.turns);
  const deltaToolCalls = Math.max(0, afterUsage.toolCalls - beforeUsage.toolCalls);

  const nextTotalTokens = run.usage.totalTokens + deltaTotal;
  const nextTurns = run.usage.turns + deltaTurns;
  const nextToolCalls = run.usage.toolCalls + deltaToolCalls;

  let nextStatus: AutopilotRunStatus = run.status;
  let stopReason = run.stopReason;
  let pendingCommandRequestId = run.pendingCommandRequestId;
  const lastEvent = nativeRun.value.events.at(-1);

  if (nativeRun.value.hasUnknownExternalEffects) {
    nextStatus = 'paused';
    pendingCommandRequestId = `native_unknown_effect:${nativeRunId}`;
    stopReason = `native_unknown_effect_pending:${nativeRun.value.pendingUnknownEffect?.toolName ?? 'unknown'}`;
  } else if (nativeRun.value.status === 'cancelled') {
    nextStatus = 'cancelled';
    stopReason = 'cancelled_by_signal';
  } else if (nativeRun.value.status === 'failed') {
    nextStatus = 'failed';
    stopReason = 'native_agent_failed';
  } else if (nextTotalTokens >= run.policy.maxTotalTokens || lastEvent?.type === 'budget_exhausted') {
    nextStatus = 'paused';
    stopReason = 'max_total_tokens_reached';
  } else if (nextToolCalls >= run.policy.maxToolCalls) {
    nextStatus = 'paused';
    stopReason = 'max_tool_calls_reached';
  } else if (nextTurns >= run.policy.maxTurns) {
    nextStatus = 'paused';
    stopReason = 'max_turns_reached';
  } else if (nativeRun.value.status === 'paused') {
    nextStatus = 'paused';
    stopReason = 'native_agent_paused';
  } else if (nativeRun.value.status === 'completed') {
    nextStatus = 'completed';
    stopReason = undefined;
  }

  let nextDeliveryResolution = run.deliveryResolution;
  let nextActiveDeliveryItemId = run.activeDeliveryItemId;
  if (input.updatedDeliveryTarget !== undefined) {
    nextDeliveryResolution = resolveScopedAutopilotDelivery({
      controllerHome: input.controllerHome,
      repoId: input.repoId,
      target: input.updatedDeliveryTarget,
      ignoreScopeKey: input.scopeKey,
      maxParallelTargets: input.maxParallelTargets,
    });
    nextActiveDeliveryItemId = nextDeliveryResolution.nextItem?.id;
    if (nextStatus === 'completed' && nextDeliveryResolution.outcome !== 'completed') {
      if (nextDeliveryResolution.unverifiedAcceptanceIds.length > 0) {
        nextStatus = 'running';
        stopReason = `delivery_acceptance_unverified:${nextDeliveryResolution.unverifiedAcceptanceIds.join(',')}`;
      } else if (nextDeliveryResolution.outcome === 'blocked') {
        nextStatus = 'blocked';
        stopReason = `delivery_blocked:${nextDeliveryResolution.blockedItems.map((item) => item.id).join(',')}`;
      } else {
        nextStatus = 'running';
        stopReason = `delivery_items_remaining:${nextDeliveryResolution.counts.remaining + nextDeliveryResolution.counts.unknown}`;
      }
    } else if (nextDeliveryResolution.outcome === 'completed') {
      nextActiveDeliveryItemId = undefined;
    }
  }

  const activeCandidate = input.candidates.find(
    (c) => c.providerId === nativeRun.value.activeProviderId && c.modelId === nativeRun.value.activeModelId,
  );
  const completedEvent = [...nativeRun.value.events].reverse().find((ev) => ev.type === 'completed');

  const record = updateScopedAutopilotRun(
    input.controllerHome,
    input.repoId,
    input.scopeKey,
    (latest) => {
      assertInvocation(latest);
      const mergedEvidence = [...latest.evidenceRefs];
      for (const ref of nativeRun.value.evidenceRefs) {
        if (!mergedEvidence.includes(ref)) mergedEvidence.push(ref);
      }
      const finalGrant = activeScopedAutopilotGrant(input.controllerHome, latest.scope);
      if (latest.status === 'running' && (!finalGrant || finalGrant.grantId !== run.grantId)) {
        nextStatus = 'paused';
        stopReason = 'authorization_expired_or_revoked';
      }
      return {
        ...latest,
        nativeRunId,
        status: latest.status === 'running' ? nextStatus : latest.status,
        stopReason: latest.status === 'running' ? stopReason : latest.stopReason,
        pendingCommandRequestId,
        activeDeliveryItemId: nextActiveDeliveryItemId,
        ...(nextDeliveryResolution ? { deliveryResolution: nextDeliveryResolution } : {}),
        ...(completedEvent?.detail ? { lastSummary: completedEvent.detail } : {}),
        policy: {
          ...latest.policy,
          model: nativeRun.value.activeModelId,
          protocol: nativeRun.value.activeProtocol === 'responses' ? 'responses' : 'chat_completions',
          ...(activeCandidate?.endpoint ? { endpoint: activeCandidate.endpoint } : {}),
        },
        evidenceRefs: mergedEvidence,
        usage: {
          promptTokens: latest.usage.promptTokens + deltaPrompt,
          completionTokens: latest.usage.completionTokens + deltaCompletion,
          totalTokens: nextTotalTokens,
          turns: nextTurns,
          toolCalls: nextToolCalls,
        },
      };
    },
    'scoped_autopilot_native_runtime_recorded',
  );

  const updatedProfile = input.capabilityProfile
    ? recordModelOutcomeEvidence(input.capabilityProfile, {
        dimension: 'reliability',
        score: nextStatus === 'blocked' || nextStatus === 'failed' ? 0.2 : 1,
      })
    : undefined;

  return { record, nativeRun, updatedProfile };
}
