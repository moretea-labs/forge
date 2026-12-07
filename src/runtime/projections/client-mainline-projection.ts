import type { AutopilotRunStatus } from '../autopilot/types';
import type { BoundedDeliveryStatusView } from '../release/delivery-identity-chain';

export type PrimaryClientSurface = 'bot' | 'activity' | 'project' | 'inbox';
export type ClientSurface = PrimaryClientSurface | 'settings';

export const PRIMARY_CLIENT_SURFACES: readonly PrimaryClientSurface[] = [
  'bot',
  'activity',
  'project',
  'inbox',
];

export interface BotDelegationInput {
  taskId: string;
  goal: string;
  projectId?: string;
  requirementId?: string;
  runId?: string;
  status?: 'queued' | 'running' | 'paused' | 'blocked' | 'completed' | 'failed';
  conciseSummary?: string;
  resultSummary?: string;
  temporaryModelOverride?: { providerId?: string; modelId: string };
  deliveryStatus?: BoundedDeliveryStatusView;
  onDemand?: {
    planSteps?: string[];
    agentTimeline?: string[];
    toolLogs?: string[];
  };
  includeOnDemandDetails?: boolean;
}

export interface BotDelegationProjection {
  isProjection: true;
  surface: 'bot';
  taskRef: {
    taskId: string;
    projectId?: string;
    requirementId?: string;
    runId?: string;
  };
  projectSelectionRequired: false;
  modelSelectionRequired: false;
  modelRouting: {
    mode: 'auto' | 'temporary_override';
    providerId?: string;
    modelId?: string;
  };
  defaultView: {
    goal: string;
    status: 'queued' | 'running' | 'paused' | 'blocked' | 'completed' | 'failed';
    conciseProgress: string;
    resultSummary?: string;
    deliveryStatus?: BoundedDeliveryStatusView;
  };
  onDemandDetails: {
    disclosed: boolean;
    planSteps?: string[];
    agentTimeline?: string[];
    toolLogs?: string[];
  };
}

export function projectBotDelegation(input: BotDelegationInput): BotDelegationProjection {
  const status = input.status ?? 'queued';
  const disclosed = input.includeOnDemandDetails === true;
  return {
    isProjection: true,
    surface: 'bot',
    taskRef: {
      taskId: input.taskId,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      ...(input.requirementId ? { requirementId: input.requirementId } : {}),
      ...(input.runId ? { runId: input.runId } : {}),
    },
    projectSelectionRequired: false,
    modelSelectionRequired: false,
    modelRouting: input.temporaryModelOverride
      ? {
          mode: 'temporary_override',
          ...(input.temporaryModelOverride.providerId
            ? { providerId: input.temporaryModelOverride.providerId }
            : {}),
          modelId: input.temporaryModelOverride.modelId,
        }
      : { mode: 'auto' },
    defaultView: {
      goal: input.goal,
      status,
      conciseProgress: input.conciseSummary ?? `Task ${status}`,
      ...(input.resultSummary ? { resultSummary: input.resultSummary } : {}),
      ...(input.deliveryStatus ? { deliveryStatus: input.deliveryStatus } : {}),
    },
    onDemandDetails: disclosed
      ? {
          disclosed: true,
          planSteps: input.onDemand?.planSteps ?? [],
          agentTimeline: input.onDemand?.agentTimeline ?? [],
          toolLogs: input.onDemand?.toolLogs ?? [],
        }
      : { disclosed: false },
  };
}

export interface CanonicalRequirementInput {
  requirementId: string;
  projectId: string;
  projectName: string;
  title: string;
  state: 'open' | 'closed';
  runId?: string;
  runStatus?: AutopilotRunStatus;
  summary?: string;
  deliveryStatus?: BoundedDeliveryStatusView;
  updatedAt: string;
}

export interface ActivityProjectionItem {
  isProjection: true;
  requirementId: string;
  projectId: string;
  projectName: string;
  title: string;
  requirementActive: boolean;
  isActuallyRunning: boolean;
  executionState: 'running' | 'paused' | 'blocked' | 'idle_open' | 'terminal';
  runId?: string;
  conciseSummary?: string;
  deliveryStatus?: BoundedDeliveryStatusView;
  updatedAt: string;
}

export interface ProjectProjectionItem {
  isProjection: true;
  projectId: string;
  projectName: string;
  activeRequirementCount: number;
  runningWorkCount: number;
  linkedRequirementIds: string[];
}

export function projectActivityAndProjects(
  records: readonly CanonicalRequirementInput[],
): {
  activity: ActivityProjectionItem[];
  projects: ProjectProjectionItem[];
} {
  const activity: ActivityProjectionItem[] = records.map((rec) => {
    const requirementActive = rec.state === 'open';
    const isActuallyRunning = rec.runStatus === 'running';
    let executionState: ActivityProjectionItem['executionState'] = 'terminal';
    if (isActuallyRunning) executionState = 'running';
    else if (rec.runStatus === 'paused') executionState = 'paused';
    else if (rec.runStatus === 'blocked') executionState = 'blocked';
    else if (requirementActive) executionState = 'idle_open';

    return {
      isProjection: true,
      requirementId: rec.requirementId,
      projectId: rec.projectId,
      projectName: rec.projectName,
      title: rec.title,
      requirementActive,
      isActuallyRunning,
      executionState,
      ...(rec.runId ? { runId: rec.runId } : {}),
      ...(rec.summary ? { conciseSummary: rec.summary } : {}),
      ...(rec.deliveryStatus ? { deliveryStatus: rec.deliveryStatus } : {}),
      updatedAt: rec.updatedAt,
    };
  });

  const byProject = new Map<string, ProjectProjectionItem>();
  for (const item of activity) {
    const prev = byProject.get(item.projectId) ?? {
      isProjection: true as const,
      projectId: item.projectId,
      projectName: item.projectName,
      activeRequirementCount: 0,
      runningWorkCount: 0,
      linkedRequirementIds: [],
    };
    if (item.requirementActive) prev.activeRequirementCount += 1;
    if (item.isActuallyRunning) prev.runningWorkCount += 1;
    prev.linkedRequirementIds.push(item.requirementId);
    byProject.set(item.projectId, prev);
  }

  return {
    activity,
    projects: [...byProject.values()],
  };
}

export type ClientEventKind =
  | 'delivery'
  | 'decision_required'
  | 'real_failure'
  | 'tool_log'
  | 'retry_trace';

export interface ClientInboxSourceEvent {
  eventId: string;
  dedupeKey: string;
  kind: ClientEventKind;
  title: string;
  summary: string;
  projectId?: string;
  requirementId?: string;
  createdAt: string;
}

export interface ClientInboxItem {
  isProjection: true;
  dedupeKey: string;
  kind: 'delivery' | 'decision_required' | 'real_failure';
  title: string;
  summary: string;
  occurrenceCount: number;
  projectId?: string;
  requirementId?: string;
  latestAt: string;
}

const INBOX_ELIGIBLE_KINDS = new Set<ClientEventKind>([
  'delivery',
  'decision_required',
  'real_failure',
]);

export function projectClientInbox(
  events: readonly ClientInboxSourceEvent[],
): ClientInboxItem[] {
  const deduped = new Map<string, ClientInboxItem>();
  for (const evt of events) {
    if (!INBOX_ELIGIBLE_KINDS.has(evt.kind)) continue;
    const kind = evt.kind as ClientInboxItem['kind'];
    const existing = deduped.get(evt.dedupeKey);
    if (!existing) {
      deduped.set(evt.dedupeKey, {
        isProjection: true,
        dedupeKey: evt.dedupeKey,
        kind,
        title: evt.title,
        summary: evt.summary,
        occurrenceCount: 1,
        ...(evt.projectId ? { projectId: evt.projectId } : {}),
        ...(evt.requirementId ? { requirementId: evt.requirementId } : {}),
        latestAt: evt.createdAt,
      });
    } else {
      existing.occurrenceCount += 1;
      if (evt.createdAt >= existing.latestAt) {
        existing.latestAt = evt.createdAt;
        existing.title = evt.title;
        existing.summary = evt.summary;
      }
    }
  }
  return [...deduped.values()].sort((a, b) => b.latestAt.localeCompare(a.latestAt));
}
