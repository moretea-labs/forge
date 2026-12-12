import {
  DISCLOSURE_LEVEL_ORDER,
  assertMobileReadyClientPayload,
  type DetaillessBotDelegationReceipt,
  type DetaillessDiagnosticsDisclosure,
  type DetaillessInboxCategory,
  type DetaillessInboxItem,
  type DetaillessNavigationRef,
  type DetaillessPlanDisclosure,
  type DetaillessProjectProjection,
  type DetaillessTaskExecutionState,
  type DetaillessTaskProjection,
  type DetaillessTimelineEntry,
  type DisclosureLevel,
} from '../../../../packages/protocols/client';
import {
  routeModelCandidate,
  type ModelRoutingHardConstraints,
  type ModelRoutingRequest,
  type ModelSelectionDirective,
  type ModelWorkType,
  type RoutableModelCandidate,
} from '../../autopilot/model-routing';
import type { FiniteDeliveryResolution } from '../../autopilot/delivery-target-resolver';
import type { AutopilotRunSummary } from '../../autopilot/read-model';

export interface CanonicalRequirementProjectionInput {
  requirementId: string;
  projectId?: string;
  projectDisplayName?: string;
  title: string;
  goal?: string;
  /** Canonical Requirement status (e.g. 'open', 'in_progress', 'blocked', 'done', 'closed'). */
  status: string;
  progressSummary?: string;
  remainingWorkCount?: number;
  acceptedEvidenceCount?: number;
  blockingDependencyIds?: string[];
  deliveryResolution?: FiniteDeliveryResolution;
  evidenceRefs?: string[];
  authorizationScope?: string;
  activeRun?: Pick<
    AutopilotRunSummary,
    'runId' | 'status' | 'currentPlanId' | 'lastSummary' | 'stopReason' | 'evidenceRefs' | 'usage' | 'updatedAt'
  > | null;
  activeProcessId?: string;
  pendingDecisionTitle?: string;
  routeProviderId?: string;
  routeModelId?: string;
  routePrecedence?: string;
  timeline?: DetaillessTimelineEntry[];
  logRefs?: string[];
  updatedAt: string;
}

export interface RawClientSignalEvent {
  eventId: string;
  /**
   * Raw signal kind from runtime/plugins/handoff.
   * Only 'delivery', 'decision', and 'failure' are eligible for Inbox.
   * Normal 'tool_log', 'retry', and 'progress' signals are filtered out.
   */
  kind: 'delivery' | 'decision' | 'failure' | 'tool_log' | 'retry' | 'progress';
  dedupeKey?: string;
  taskRef: string;
  projectId?: string;
  requirementId?: string;
  activeRunId?: string;
  title: string;
  summary: string;
  actionRequired?: string;
  transientRetry?: boolean;
  timestamp: string;
}

export interface BotDelegationInput {
  goal: string;
  projectId?: string;
  requirementId?: string;
  workType?: ModelWorkType;
  candidates: readonly RoutableModelCandidate[];
  hardConstraints?: ModelRoutingHardConstraints;
  explicitOneOffChoice?: ModelSelectionDirective;
  taskPreference?: ModelSelectionDirective;
  projectPreference?: ModelSelectionDirective;
  workTypePreference?: Partial<Record<ModelWorkType, ModelSelectionDirective>>;
  globalPreference?: ModelSelectionDirective;
  autoOptimizeFor?: ModelRoutingRequest['autoOptimizeFor'];
  nowIso?: string;
}

function disclosureRank(level: DisclosureLevel): number {
  return DISCLOSURE_LEVEL_ORDER.indexOf(level);
}

function isRequirementOpen(status: string): boolean {
  const normalized = status.trim().toLowerCase();
  return !['done', 'completed', 'closed', 'cancelled', 'archived'].includes(normalized);
}

function isRunActuallyRunning(run: CanonicalRequirementProjectionInput['activeRun']): boolean {
  if (!run) return false;
  const status = String(run.status).trim().toLowerCase();
  return status === 'running' || status === 'active' || status === 'executing';
}

function deriveExecutionState(input: CanonicalRequirementProjectionInput): {
  requirementActive: boolean;
  actuallyRunning: boolean;
  executionState: DetaillessTaskExecutionState;
} {
  const normalizedStatus = input.status.trim().toLowerCase();
  const requirementActive = isRequirementOpen(input.status);
  const runStatus = input.activeRun ? String(input.activeRun.status).trim().toLowerCase() : '';
  const actuallyRunning = isRunActuallyRunning(input.activeRun);
  const hasEvidence =
    (input.acceptedEvidenceCount ?? 0) > 0 ||
    (input.evidenceRefs?.length ?? 0) > 0 ||
    (input.activeRun?.evidenceRefs?.length ?? 0) > 0;

  if (normalizedStatus === 'cancelled' || normalizedStatus === 'canceled' || runStatus === 'cancelled' || runStatus === 'canceled') {
    return { requirementActive: false, actuallyRunning: false, executionState: 'cancelled' };
  }
  if (actuallyRunning) {
    return { requirementActive, actuallyRunning: true, executionState: 'running' };
  }
  if (input.pendingDecisionTitle?.trim() || runStatus === 'waiting_approval' || normalizedStatus === 'waiting_decision') {
    return { requirementActive, actuallyRunning: false, executionState: 'waiting_decision' };
  }
  if (runStatus === 'paused' || normalizedStatus === 'paused') {
    return { requirementActive, actuallyRunning: false, executionState: 'paused' };
  }
  if (runStatus === 'queued' || normalizedStatus === 'queued') {
    return { requirementActive, actuallyRunning: false, executionState: 'queued' };
  }
  if (runStatus === 'failed' || runStatus === 'error' || normalizedStatus === 'failed') {
    return { requirementActive, actuallyRunning: false, executionState: 'failed' };
  }
  const resolutionBlocked = input.deliveryResolution?.outcome === 'blocked';
  if (
    normalizedStatus === 'blocked' ||
    resolutionBlocked ||
    (input.blockingDependencyIds && input.blockingDependencyIds.length > 0)
  ) {
    return { requirementActive, actuallyRunning: false, executionState: 'blocked' };
  }
  if (normalizedStatus === 'unknown' || normalizedStatus === 'stale' || runStatus === 'unknown') {
    return { requirementActive, actuallyRunning: false, executionState: 'unknown' };
  }
  if (input.deliveryResolution && input.deliveryResolution.outcome !== 'completed') {
    return { requirementActive: true, actuallyRunning: false, executionState: 'idle_requirement' };
  }
  if (normalizedStatus === 'done' || normalizedStatus === 'completed') {
    return { requirementActive: false, actuallyRunning: false, executionState: 'completed' };
  }
  if (runStatus === 'completed') {
    if (hasEvidence) {
      return { requirementActive, actuallyRunning: false, executionState: 'completed' };
    }
    return { requirementActive, actuallyRunning: false, executionState: 'waiting_decision' };
  }
  if (!requirementActive) {
    return { requirementActive: false, actuallyRunning: false, executionState: hasEvidence ? 'completed' : 'unknown' };
  }
  // Open Requirement with no active execution: explicitly distinct from running work.
  return { requirementActive: true, actuallyRunning: false, executionState: 'idle_requirement' };
}

function deriveCurrentStage(
  state: DetaillessTaskExecutionState,
  input: CanonicalRequirementProjectionInput,
): string {
  if (input.activeRun?.lastSummary?.trim()) return input.activeRun.lastSummary.trim();
  if (input.progressSummary?.trim()) return input.progressSummary.trim();
  switch (state) {
    case 'queued':
      return 'Queued for execution';
    case 'running':
      return 'Executing authorized work';
    case 'paused':
      return 'Paused by user or checkpoint';
    case 'waiting_decision':
      return 'Waiting for user decision or acceptance';
    case 'blocked':
      return 'Blocked on dependency or prerequisite';
    case 'failed':
      return input.activeRun?.stopReason?.trim() || 'Execution failed';
    case 'completed':
      return 'Result delivered';
    case 'cancelled':
      return 'Cancelled without delivery';
    case 'unknown':
      return 'State unknown or missing delivery evidence';
    case 'idle_requirement':
      return 'Active requirement (not currently running)';
  }
}

export function projectDetaillessTask(
  input: CanonicalRequirementProjectionInput,
  disclosureLevel: DisclosureLevel = 'L1_summary',
): DetaillessTaskProjection {
  const taskRef = `req:${input.requirementId}`;
  const { requirementActive, actuallyRunning, executionState } = deriveExecutionState(input);
  const rank = disclosureRank(disclosureLevel);

  const evidenceSet = new Set<string>([
    ...(input.evidenceRefs ?? []),
    ...(input.activeRun?.evidenceRefs ?? []),
  ]);
  const artifactRefs = [...evidenceSet].slice(0, 20);
  const derivedAcceptedCount = input.acceptedEvidenceCount ?? input.deliveryResolution?.counts.accepted ?? 0;
  const evidenceCount = Math.max(derivedAcceptedCount, artifactRefs.length);

  const navigationRef: DetaillessNavigationRef = {
    taskRef,
    ...(input.projectId ? { projectId: input.projectId } : {}),
    requirementId: input.requirementId,
    ...(input.activeRun?.runId ? { activeRunId: input.activeRun.runId } : {}),
  };

  const headline =
    executionState === 'completed'
      ? input.activeRun?.lastSummary?.trim() || input.progressSummary?.trim() || input.title
      : deriveCurrentStage(executionState, input);

  const projection: DetaillessTaskProjection = {
    schemaVersion: 1,
    taskRef,
    title: input.title,
    navigationRef,
    requirementActive,
    actuallyRunning,
    executionState,
    ...(input.authorizationScope ? { authorizationScope: input.authorizationScope } : {}),
    disclosureLevel,
    l0Result: {
      headline,
      delivered: executionState === 'completed',
      evidenceCount,
      artifactRefs,
    },
    updatedAt:
      input.activeRun?.updatedAt && input.activeRun.updatedAt > input.updatedAt
        ? input.activeRun.updatedAt
        : input.updatedAt,
  };

  if (rank >= disclosureRank('L1_summary')) {
    const blocker =
      executionState === 'blocked'
        ? input.activeRun?.stopReason?.trim() ||
          (input.blockingDependencyIds?.length
            ? `Blocked by ${input.blockingDependencyIds.join(', ')}`
            : 'Blocked')
        : executionState === 'failed'
          ? input.activeRun?.stopReason?.trim() || 'Execution failed'
          : undefined;
    projection.l1Summary = {
      goal: input.goal?.trim() || input.title,
      currentStage: deriveCurrentStage(executionState, input),
      ...(blocker ? { blocker } : {}),
      ...(input.pendingDecisionTitle?.trim() ? { nextDecision: input.pendingDecisionTitle.trim() } : {}),
    };
  }

  if (rank >= disclosureRank('L2_plan')) {
    const l2Plan: DetaillessPlanDisclosure = {
      ...(input.activeRun?.currentPlanId ? { planId: input.activeRun.currentPlanId } : {}),
      ...(input.progressSummary?.trim() ? { acceptanceSummary: input.progressSummary.trim() } : {}),
      remainingWorkCount: Math.max(
        0,
        input.remainingWorkCount ??
          (input.deliveryResolution
            ? input.deliveryResolution.counts.remaining + input.deliveryResolution.counts.unknown
            : 0),
      ),
      blockingDependencyIds: [
        ...(input.blockingDependencyIds ?? input.deliveryResolution?.blockedItems.map((item) => item.id) ?? []),
      ],
    };
    projection.l2Plan = l2Plan;
  }

  if (rank >= disclosureRank('L3_timeline')) {
    projection.l3Timeline = [...(input.timeline ?? [])];
  }

  if (rank >= disclosureRank('L4_diagnostics')) {
    const l4Diagnostics: DetaillessDiagnosticsDisclosure = {
      ...(input.activeRun?.runId ? { runId: input.activeRun.runId } : {}),
      ...(input.activeProcessId ? { processId: input.activeProcessId } : {}),
      ...(input.routeProviderId ? { routeProviderId: input.routeProviderId } : {}),
      ...(input.routeModelId ? { routeModelId: input.routeModelId } : {}),
      ...(input.routePrecedence ? { routePrecedence: input.routePrecedence } : {}),
      toolCalls: input.activeRun?.usage.toolCalls ?? 0,
      turns: input.activeRun?.usage.turns ?? 0,
      logRefs: [...(input.logRefs ?? [])],
    };
    projection.l4Diagnostics = l4Diagnostics;
  }

  assertMobileReadyClientPayload(projection);
  return projection;
}

const ACTIVITY_STATE_PRIORITY: Record<DetaillessTaskExecutionState, number> = {
  running: 0,
  waiting_decision: 1,
  queued: 2,
  paused: 3,
  failed: 4,
  blocked: 5,
  unknown: 6,
  idle_requirement: 7,
  completed: 8,
  cancelled: 9,
};

export function projectActivityAndProjects(
  inputs: readonly CanonicalRequirementProjectionInput[],
  disclosureLevel: DisclosureLevel = 'L1_summary',
): {
  activity: DetaillessTaskProjection[];
  projects: DetaillessProjectProjection[];
} {
  const tasks = inputs.map((item) => projectDetaillessTask(item, disclosureLevel));
  const activity = [...tasks].sort((a, b) => {
    const rankDiff = ACTIVITY_STATE_PRIORITY[a.executionState] - ACTIVITY_STATE_PRIORITY[b.executionState];
    if (rankDiff !== 0) return rankDiff;
    return b.updatedAt.localeCompare(a.updatedAt);
  });

  const projectMap = new Map<
    string,
    {
      displayName: string;
      tasks: DetaillessTaskProjection[];
    }
  >();

  for (let i = 0; i < inputs.length; i += 1) {
    const raw = inputs[i]!;
    const task = tasks[i]!;
    if (!raw.projectId) continue;
    let bucket = projectMap.get(raw.projectId);
    if (!bucket) {
      bucket = { displayName: raw.projectDisplayName?.trim() || raw.projectId, tasks: [] };
      projectMap.set(raw.projectId, bucket);
    }
    bucket.tasks.push(task);
  }

  const projects: DetaillessProjectProjection[] = [];
  for (const [projectId, bucket] of projectMap.entries()) {
    let activeRequirementCount = 0;
    let actuallyRunningCount = 0;
    let waitingDecisionCount = 0;
    let blockedCount = 0;
    let completedCount = 0;
    let latestUpdatedAt = '';
    for (const task of bucket.tasks) {
      if (task.requirementActive) activeRequirementCount += 1;
      if (task.actuallyRunning) actuallyRunningCount += 1;
      if (task.executionState === 'waiting_decision') waitingDecisionCount += 1;
      if (task.executionState === 'blocked') blockedCount += 1;
      if (task.executionState === 'completed') completedCount += 1;
      if (task.updatedAt > latestUpdatedAt) latestUpdatedAt = task.updatedAt;
    }
    projects.push({
      schemaVersion: 1,
      projectId,
      displayName: bucket.displayName,
      activeRequirementCount,
      actuallyRunningCount,
      waitingDecisionCount,
      blockedCount,
      completedCount,
      taskRefs: bucket.tasks.map((t) => t.taskRef),
      updatedAt: latestUpdatedAt,
    });
  }

  projects.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return { activity, projects };
}

function isInboxEligibleKind(kind: RawClientSignalEvent['kind']): kind is DetaillessInboxCategory {
  return kind === 'delivery' || kind === 'decision' || kind === 'failure';
}

/**
 * Project raw runtime/event signals into Detailless Inbox items (#649 item 4).
 * Only delivery, decision, and real failure become Inbox items; normal tool logs,
 * routine retries, and progress noise are dropped, and duplicate keys collapse cleanly.
 */
export function projectDetaillessInbox(events: readonly RawClientSignalEvent[]): DetaillessInboxItem[] {
  const byDedupeKey = new Map<string, DetaillessInboxItem>();

  for (const event of events) {
    if (!isInboxEligibleKind(event.kind)) continue;
    if (event.kind === 'failure' && event.transientRetry === true) continue;

    const dedupeKey = event.dedupeKey?.trim() || `${event.kind}:${event.taskRef}:${event.title.trim()}`;
    const existing = byDedupeKey.get(dedupeKey);
    if (existing) {
      existing.occurrenceCount += 1;
      if (event.timestamp >= existing.updatedAt) {
        existing.updatedAt = event.timestamp;
        existing.summary = event.summary;
        if (event.actionRequired) existing.actionRequired = event.actionRequired;
      }
      if (event.timestamp < existing.firstSeenAt) {
        existing.firstSeenAt = event.timestamp;
      }
      continue;
    }

    const item: DetaillessInboxItem = {
      schemaVersion: 1,
      inboxId: event.eventId,
      dedupeKey,
      category: event.kind,
      title: event.title.trim(),
      summary: event.summary.trim(),
      navigationRef: {
        taskRef: event.taskRef,
        ...(event.projectId ? { projectId: event.projectId } : {}),
        ...(event.requirementId ? { requirementId: event.requirementId } : {}),
        ...(event.activeRunId ? { activeRunId: event.activeRunId } : {}),
      },
      ...(event.actionRequired?.trim() ? { actionRequired: event.actionRequired.trim() } : {}),
      occurrenceCount: 1,
      firstSeenAt: event.timestamp,
      updatedAt: event.timestamp,
    };
    byDedupeKey.set(dedupeKey, item);
  }

  const items = [...byDedupeKey.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  assertMobileReadyClientPayload(items);
  return items;
}

/**
 * Create a Bot delegation receipt without forcing project or model selection (#649 item 2).
 * Uses canonical intelligent model routing (#743) and returns a persistent task reference
 * that survives client/thread closure.
 */
export function createBotDelegationPlan(input: BotDelegationInput): DetaillessBotDelegationReceipt {
  const goal = input.goal.trim();
  if (!goal) {
    throw new Error('BOT_DELEGATION_GOAL_REQUIRED');
  }

  const workType: ModelWorkType = input.workType ?? 'simple';
  const decision = routeModelCandidate({
    workType,
    candidates: input.candidates,
    hardConstraints: input.hardConstraints,
    explicitOneOffChoice: input.explicitOneOffChoice,
    taskPreference: input.taskPreference,
    projectPreference: input.projectPreference,
    workTypePreference: input.workTypePreference,
    globalPreference: input.globalPreference,
    autoOptimizeFor: input.autoOptimizeFor,
  });

  const nowIso = input.nowIso ?? new Date().toISOString();
  const taskRef = input.requirementId?.trim()
    ? `req:${input.requirementId.trim()}`
    : `task:${nowIso.replace(/[^0-9]/g, '').slice(0, 14)}`;

  const receipt: DetaillessBotDelegationReceipt = {
    schemaVersion: 1,
    taskRef,
    goal,
    ...(input.projectId?.trim() ? { projectId: input.projectId.trim() } : {}),
    projectAssignedByUser: Boolean(input.projectId?.trim()),
    selectedProviderId: decision.selected.providerId,
    selectedModelId: decision.selected.modelId,
    routePrecedence: decision.precedenceLevel,
    selectionMode: decision.selectionMode,
    survivesClientDisconnect: true,
    l1Summary: {
      goal,
      currentStage: 'Accepted by Bot and routed for execution',
    },
    createdAt: nowIso,
  };

  assertMobileReadyClientPayload(receipt);
  return receipt;
}
