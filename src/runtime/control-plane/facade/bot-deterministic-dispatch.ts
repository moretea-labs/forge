import {
  assertMobileReadyClientPayload,
  type DetaillessBotDelegationReceipt,
} from '../../../../packages/protocols/client';
import {
  resolveFiniteDeliveryNextAction,
  type FiniteDeliveryResolution,
  type FiniteDeliveryTarget,
  type ProjectProgressAuthority,
} from '../../autopilot/delivery-target-resolver';
import {
  reconcileFiniteDeliveryTarget,
  type ReconcileFiniteDeliveryTargetInput,
} from '../../autopilot/progress-authority-reconciler';
import type {
  ModelRoutingHardConstraints,
  ModelRoutingRequest,
  ModelSelectionDirective,
  ModelWorkType,
  RoutableModelCandidate,
} from '../../autopilot/model-routing';
import type { ScopedAutopilotRunSummary } from '../../autopilot/read-model';
import {
  resolveIntentFirstContext,
  resolveIntentFirstContextWithPks,
  type EntityRepositoryHintInput,
  type IntentFirstContextResolution,
  type IntentFirstContextWithPksResolution,
} from '../../context/intent-context-resolver';
import type { PksCapabilityAdapter } from '../../plugins/pks-adapter';
import { createBotDelegationPlan } from './detailless-client-projection';

export interface ProjectDeliveryRegistryEntry {
  projectId: string;
  displayName: string;
  aliases?: string[];
  authority: ProjectProgressAuthority;
  activeTarget?: FiniteDeliveryTarget | null;
  reconcileTarget?: ReconcileFiniteDeliveryTargetInput;
  activeRunSummary?: ScopedAutopilotRunSummary | null;
}

export type BotDeterministicIntentKind =
  | 'status_query'
  | 'result_query'
  | 'control_pause'
  | 'control_resume'
  | 'control_cancel'
  | 'control_accept'
  | 'control_return'
  | 'continue_delivery'
  | 'delegate_work';

export interface DeterministicOverheadMetrics {
  pathKind: 'deterministic_zero_model' | 'model_routed_delegation';
  modelCallsUsed: number;
  modelCallsAvoided: number;
  toolCallsUsed: number;
  estimatedPromptTokens: number;
}

export interface BotDeterministicCommandInput {
  utterance: string;
  selectedProjectId?: string;
  projects: readonly ProjectDeliveryRegistryEntry[];
  candidates?: readonly RoutableModelCandidate[];
  workType?: ModelWorkType;
  hardConstraints?: ModelRoutingHardConstraints;
  explicitOneOffChoice?: ModelSelectionDirective;
  taskPreference?: ModelSelectionDirective;
  projectPreference?: ModelSelectionDirective;
  workTypePreference?: Partial<Record<ModelWorkType, ModelSelectionDirective>>;
  globalPreference?: ModelSelectionDirective;
  autoOptimizeFor?: ModelRoutingRequest['autoOptimizeFor'];
  controllerHome?: string;
  authorizedRepositories?: readonly EntityRepositoryHintInput[];
  nowIso?: string;
}

export interface BotDeterministicCommandResult {
  schemaVersion: 1;
  intent: BotDeterministicIntentKind;
  resolvedProjectId?: string;
  resolvedProjectName?: string;
  projectAssignedByUser: boolean;
  ambiguousProjectIds?: string[];
  authority?: ProjectProgressAuthority;
  deliveryResolution?: FiniteDeliveryResolution;
  controlAction?: {
    action: 'pause' | 'resume' | 'cancel' | 'accept' | 'return';
    targetRunId?: string;
    targetRevision?: number;
    requiresExactRevisionApproval: boolean;
  };
  delegationReceipt?: DetaillessBotDelegationReceipt;
  intentContext?: IntentFirstContextResolution | IntentFirstContextWithPksResolution;
  summary: string;
  overhead: DeterministicOverheadMetrics;
}

const CONTROL_PATTERNS: ReadonlyArray<{
  intent: BotDeterministicIntentKind;
  action: 'pause' | 'resume' | 'cancel' | 'accept' | 'return';
  requiresApproval: boolean;
  pattern: RegExp;
}> = [
  {
    intent: 'control_pause',
    action: 'pause',
    requiresApproval: false,
    pattern: /(?:^|\s)(?:pause|暂停)(?:$|\s|[，。,.!?])/i,
  },
  {
    intent: 'control_cancel',
    action: 'cancel',
    requiresApproval: true,
    pattern: /(?:^|\s)(?:cancel|abort|取消|终止)(?:$|\s|[，。,.!?])/i,
  },
  {
    intent: 'control_accept',
    action: 'accept',
    requiresApproval: true,
    pattern: /(?:^|\s)(?:accept|approve|验收|通过)(?:$|\s|[，。,.!?])/i,
  },
  {
    intent: 'control_return',
    action: 'return',
    requiresApproval: true,
    pattern: /(?:^|\s)(?:return|reject|退回|打回)(?:$|\s|[，。,.!?])/i,
  },
  {
    intent: 'control_resume',
    action: 'resume',
    requiresApproval: false,
    pattern: /(?:^|\s)(?:resume|恢复)(?:$|\s|[，。,.!?])/i,
  },
];

const STATUS_PATTERN = /(?:status|progress|进度|状态|进展|how\s+is|what'?s\s+next|下一步)/i;
const RESULT_PATTERN = /(?:result|summary|结果|交付物|产出)/i;
const CONTINUE_PATTERN = /(?:^|\s)(?:continue|继续|推进)(?:$|\s|[，。,.!?])/i;

function classifyIntent(utterance: string): {
  intent: BotDeterministicIntentKind;
  control?: { action: 'pause' | 'resume' | 'cancel' | 'accept' | 'return'; requiresApproval: boolean };
} {
  for (const rule of CONTROL_PATTERNS) {
    if (rule.pattern.test(utterance)) {
      return {
        intent: rule.intent,
        control: { action: rule.action, requiresApproval: rule.requiresApproval },
      };
    }
  }
  if (STATUS_PATTERN.test(utterance)) return { intent: 'status_query' };
  if (RESULT_PATTERN.test(utterance)) return { intent: 'result_query' };
  if (CONTINUE_PATTERN.test(utterance)) return { intent: 'continue_delivery' };
  return { intent: 'delegate_work' };
}

function resolveProjectFromUtterance(
  utterance: string,
  selectedProjectId: string | undefined,
  projects: readonly ProjectDeliveryRegistryEntry[],
): {
  entry?: ProjectDeliveryRegistryEntry;
  ambiguousProjectIds?: string[];
  assignedByUser: boolean;
} {
  if (selectedProjectId?.trim()) {
    const exact = projects.find((p) => p.projectId === selectedProjectId.trim());
    return { entry: exact, assignedByUser: true };
  }

  const lower = utterance.toLowerCase();
  const matched: { entry: ProjectDeliveryRegistryEntry; score: number }[] = [];
  for (const entry of projects) {
    const terms = [entry.projectId, entry.displayName, ...(entry.aliases ?? [])]
      .map((t) => t.trim().toLowerCase())
      .filter((t) => t.length > 0);
    let bestLen = 0;
    for (const term of terms) {
      if (lower.includes(term) && term.length > bestLen) {
        bestLen = term.length;
      }
    }
    if (bestLen > 0) {
      matched.push({ entry, score: bestLen });
    }
  }

  if (matched.length === 0) {
    return { assignedByUser: false };
  }
  matched.sort((a, b) => b.score - a.score || a.entry.projectId.localeCompare(b.entry.projectId));
  const topScore = matched[0]!.score;
  const topMatches = matched.filter((m) => m.score === topScore);
  if (topMatches.length > 1) {
    return {
      ambiguousProjectIds: topMatches.map((m) => m.entry.projectId),
      assignedByUser: false,
    };
  }
  return { entry: topMatches[0]!.entry, assignedByUser: false };
}

function hydrateTargetWithRunSummary(
  target: FiniteDeliveryTarget | null | undefined,
  runSummary: ScopedAutopilotRunSummary | null | undefined,
): FiniteDeliveryTarget | null | undefined {
  if (!target || !runSummary) return target;
  if (!['running', 'paused'].includes(runSummary.status)) return target;
  const activeItemId = runSummary.deliveryProgress?.activeDeliveryItemId;
  if (!activeItemId) return target;
  return {
    ...target,
    items: target.items.map((item) =>
      item.id === activeItemId && !item.activeOwnerRunId?.trim()
        ? { ...item, activeOwnerRunId: runSummary.runId }
        : item,
    ),
  };
}

/**
 * Deterministic Bot command resolver (#743 items 1 & 6, #723 item 8).
 * - Resolves projects and their per-project progress authority from natural language
 *   even when no project is pre-selected (e.g. "Continue Leafspan").
 * - Short-circuits status, result, notification, control, and already-running/blocked/completed
 *   delivery paths with zero model calls and explicit token/tool overhead telemetry.
 * - Routes model delegation only when actionable new work must be executed.
 */
export function resolveBotCommandDeterministically(input: BotDeterministicCommandInput): BotDeterministicCommandResult {
  const utterance = input.utterance.trim();
  if (!utterance) {
    throw new Error('BOT_COMMAND_UTTERANCE_REQUIRED');
  }

  const { intent, control } = classifyIntent(utterance);
  const { entry, ambiguousProjectIds, assignedByUser } = resolveProjectFromUtterance(
    utterance,
    input.selectedProjectId,
    input.projects,
  );

  if (ambiguousProjectIds && ambiguousProjectIds.length > 1) {
    const result: BotDeterministicCommandResult = {
      schemaVersion: 1,
      intent,
      projectAssignedByUser: false,
      ambiguousProjectIds,
      summary: `Multiple projects match request: ${ambiguousProjectIds.join(', ')}.`,
      overhead: {
        pathKind: 'deterministic_zero_model',
        modelCallsUsed: 0,
        modelCallsAvoided: 1,
        toolCallsUsed: 0,
        estimatedPromptTokens: 0,
      },
    };
    assertMobileReadyClientPayload(result);
    return result;
  }

  const hydratedTarget = hydrateTargetWithRunSummary(entry?.activeTarget, entry?.activeRunSummary);
  const deliveryResolution = entry ? resolveFiniteDeliveryNextAction(hydratedTarget) : undefined;

  // Deterministic control path (zero model calls)
  if (control) {
    const result: BotDeterministicCommandResult = {
      schemaVersion: 1,
      intent,
      ...(entry ? { resolvedProjectId: entry.projectId, resolvedProjectName: entry.displayName } : {}),
      projectAssignedByUser: assignedByUser,
      ...(entry ? { authority: entry.authority } : {}),
      ...(deliveryResolution ? { deliveryResolution } : {}),
      controlAction: {
        action: control.action,
        ...(entry?.activeRunSummary?.runId ? { targetRunId: entry.activeRunSummary.runId } : {}),
        ...(entry?.activeRunSummary ? { targetRevision: entry.activeRunSummary.targetRevision } : {}),
        requiresExactRevisionApproval: control.requiresApproval,
      },
      summary: entry
        ? `Prepared deterministic ${control.action} control for ${entry.displayName}.`
        : `Prepared deterministic ${control.action} control.`,
      overhead: {
        pathKind: 'deterministic_zero_model',
        modelCallsUsed: 0,
        modelCallsAvoided: 1,
        toolCallsUsed: 0,
        estimatedPromptTokens: 0,
      },
    };
    assertMobileReadyClientPayload(result);
    return result;
  }

  // Deterministic status / result query path (zero model calls)
  if (intent === 'status_query' || intent === 'result_query') {
    const counts = deliveryResolution?.counts;
    const summary =
      entry && deliveryResolution && counts
        ? `${entry.displayName} (${deliveryResolution.targetId ?? 'no_target'}): outcome=${deliveryResolution.outcome}, remaining=${counts.remaining}, blocked=${counts.blocked}, unknown=${counts.unknown}, accepted=${counts.accepted}.`
        : entry
          ? `${entry.displayName}: no active delivery target.`
          : 'No matching project resolved for status query.';
    const result: BotDeterministicCommandResult = {
      schemaVersion: 1,
      intent,
      ...(entry ? { resolvedProjectId: entry.projectId, resolvedProjectName: entry.displayName } : {}),
      projectAssignedByUser: assignedByUser,
      ...(entry ? { authority: entry.authority } : {}),
      ...(deliveryResolution ? { deliveryResolution } : {}),
      summary,
      overhead: {
        pathKind: 'deterministic_zero_model',
        modelCallsUsed: 0,
        modelCallsAvoided: 1,
        toolCallsUsed: 0,
        estimatedPromptTokens: 0,
      },
    };
    assertMobileReadyClientPayload(result);
    return result;
  }

  // Deterministic continue_delivery path: resolve finite delivery target first;
  // avoid model calls when already_running, blocked, completed, or no_target.
  if (intent === 'continue_delivery') {
    if (!entry || !deliveryResolution || deliveryResolution.outcome !== 'dispatch_next') {
      const result: BotDeterministicCommandResult = {
        schemaVersion: 1,
        intent,
        ...(entry ? { resolvedProjectId: entry.projectId, resolvedProjectName: entry.displayName } : {}),
        projectAssignedByUser: assignedByUser,
        ...(entry ? { authority: entry.authority } : {}),
        ...(deliveryResolution ? { deliveryResolution } : {}),
        summary: deliveryResolution
          ? deliveryResolution.reason
          : 'No matching project or finite delivery target resolved.',
        overhead: {
          pathKind: 'deterministic_zero_model',
          modelCallsUsed: 0,
          modelCallsAvoided: 1,
          toolCallsUsed: 0,
          estimatedPromptTokens: 0,
        },
      };
      assertMobileReadyClientPayload(result);
      return result;
    }

    const nextItem = deliveryResolution.nextItem!;
    const delegationReceipt =
      input.candidates && input.candidates.length > 0
        ? createBotDelegationPlan({
            goal: `${entry.displayName}: ${nextItem.id} — ${nextItem.title}`,
            projectId: entry.projectId,
            workType: input.workType ?? (nextItem.stage === 'development' ? 'coding' : 'simple'),
            candidates: input.candidates,
            hardConstraints: input.hardConstraints,
            explicitOneOffChoice: input.explicitOneOffChoice,
            taskPreference: input.taskPreference,
            projectPreference: input.projectPreference,
            workTypePreference: input.workTypePreference,
            globalPreference: input.globalPreference,
            autoOptimizeFor: input.autoOptimizeFor,
            nowIso: input.nowIso,
          })
        : undefined;

    const result: BotDeterministicCommandResult = {
      schemaVersion: 1,
      intent,
      resolvedProjectId: entry.projectId,
      resolvedProjectName: entry.displayName,
      projectAssignedByUser: assignedByUser,
      authority: entry.authority,
      deliveryResolution,
      ...(delegationReceipt ? { delegationReceipt } : {}),
      summary: deliveryResolution.reason,
      overhead: delegationReceipt
        ? {
            pathKind: 'model_routed_delegation',
            modelCallsUsed: 1,
            modelCallsAvoided: 0,
            toolCallsUsed: 1,
            estimatedPromptTokens: Math.ceil(utterance.length / 4) + 120,
          }
        : {
            pathKind: 'deterministic_zero_model',
            modelCallsUsed: 0,
            modelCallsAvoided: 1,
            toolCallsUsed: 0,
            estimatedPromptTokens: 0,
          },
    };
    assertMobileReadyClientPayload(result);
    return result;
  }

  // General delegation path
  const delegationReceipt =
    input.candidates && input.candidates.length > 0
      ? createBotDelegationPlan({
          goal: utterance,
          projectId: entry?.projectId,
          workType: input.workType ?? 'simple',
          candidates: input.candidates,
          hardConstraints: input.hardConstraints,
          explicitOneOffChoice: input.explicitOneOffChoice,
          taskPreference: input.taskPreference,
          projectPreference: input.projectPreference,
          workTypePreference: input.workTypePreference,
          globalPreference: input.globalPreference,
          autoOptimizeFor: input.autoOptimizeFor,
          nowIso: input.nowIso,
        })
      : undefined;

  const result: BotDeterministicCommandResult = {
    schemaVersion: 1,
    intent,
    ...(entry ? { resolvedProjectId: entry.projectId, resolvedProjectName: entry.displayName } : {}),
    projectAssignedByUser: assignedByUser,
    ...(entry ? { authority: entry.authority } : {}),
    ...(deliveryResolution ? { deliveryResolution } : {}),
    ...(delegationReceipt ? { delegationReceipt } : {}),
    summary: entry ? `Delegated work for ${entry.displayName}.` : 'Delegated projectless work.',
    overhead: {
      pathKind: delegationReceipt ? 'model_routed_delegation' : 'deterministic_zero_model',
      modelCallsUsed: delegationReceipt ? 1 : 0,
      modelCallsAvoided: delegationReceipt ? 0 : 1,
      toolCallsUsed: delegationReceipt ? 1 : 0,
      estimatedPromptTokens: delegationReceipt ? Math.ceil(utterance.length / 4) + 120 : 0,
    },
  };
  assertMobileReadyClientPayload(result);
  return result;
}

/**
 * Reconciles per-project progress authorities (Markdown ledgers, GitHub issue trees,
 * Forge Requirements) into FiniteDeliveryTargets before executing zero-model Bot dispatch (#723 + #743).
 */
export function reconcileAndDispatchBotCommand(input: BotDeterministicCommandInput): BotDeterministicCommandResult {
  const reconciledProjects: ProjectDeliveryRegistryEntry[] = input.projects.map((entry) => {
    if (!entry.reconcileTarget) {
      return entry;
    }
    const target = reconcileFiniteDeliveryTarget(entry.reconcileTarget);
    return {
      ...entry,
      authority: target.authority,
      activeTarget: target,
    };
  });
  const intentContext = input.controllerHome
    ? resolveIntentFirstContext({
        controllerHome: input.controllerHome,
        query: input.utterance,
        authorizedRepositories: input.authorizedRepositories,
      })
    : undefined;
  const dispatchResult = resolveBotCommandDeterministically({
    ...input,
    projects: reconciledProjects,
  });
  if (!intentContext) {
    return dispatchResult;
  }
  const enriched: BotDeterministicCommandResult = {
    ...dispatchResult,
    intentContext,
  };
  assertMobileReadyClientPayload(enriched);
  return enriched;
}

export interface BotDeterministicCommandWithPksInput extends BotDeterministicCommandInput {
  pksAdapter?: PksCapabilityAdapter;
  pksProjectTag?: string;
  pksSourcePrefix?: string;
  pksMaxChunks?: number;
}

/**
 * Reconciles per-project progress authorities and resolves intent-first context with optional advisory PKS
 * bounded knowledge before executing zero-model Bot dispatch (#723 + #743 + #750 + #744 item 10).
 */
export async function reconcileAndDispatchBotCommandWithPks(
  input: BotDeterministicCommandWithPksInput,
): Promise<BotDeterministicCommandResult> {
  const reconciledProjects: ProjectDeliveryRegistryEntry[] = input.projects.map((entry) => {
    if (!entry.reconcileTarget) {
      return entry;
    }
    const target = reconcileFiniteDeliveryTarget(entry.reconcileTarget);
    return {
      ...entry,
      authority: target.authority,
      activeTarget: target,
    };
  });
  const intentContext = input.controllerHome
    ? await resolveIntentFirstContextWithPks({
        controllerHome: input.controllerHome,
        query: input.utterance,
        authorizedRepositories: input.authorizedRepositories,
        ...(input.pksAdapter ? { pksAdapter: input.pksAdapter } : {}),
        ...(input.pksProjectTag ? { pksProjectTag: input.pksProjectTag } : {}),
        ...(input.pksSourcePrefix ? { pksSourcePrefix: input.pksSourcePrefix } : {}),
        ...(input.pksMaxChunks !== undefined ? { pksMaxChunks: input.pksMaxChunks } : {}),
      })
    : undefined;
  const dispatchResult = resolveBotCommandDeterministically({
    ...input,
    projects: reconciledProjects,
  });
  if (!intentContext) {
    return dispatchResult;
  }
  const enriched: BotDeterministicCommandResult = {
    ...dispatchResult,
    intentContext,
  };
  assertMobileReadyClientPayload(enriched);
  return enriched;
}
