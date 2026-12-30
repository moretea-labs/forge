import { listRequirements } from '../control-plane/persistence/requirement-store';
import {
  resolveNextBotLaneDispatch,
  sampleHostResourceSnapshot,
  type BotDispatchLane,
  type BotResourceProfile,
  type HostResourceSnapshot,
} from './lane-scheduler';
import { getBotRepoPolicy, listBotSessionRuns } from './store';
import type { BotProjectStage } from './types';

export interface BotOrchestrationRunView {
  runId: string;
  botId: string;
  activePhaseId: string | null;
  activeRequirementId: string | null;
  updatedAt: string;
  staleReason?: 'requirement_closed' | 'requirement_awaiting_verification';
}

export interface BotOrchestrationSnapshot {
  repoId: string;
  stage?: BotProjectStage;
  stageDirective?: string;
  defaultBotId?: string;
  hostPressure: HostResourceSnapshot;
  activeRuns: BotOrchestrationRunView[];
  recommendedNext: {
    lane: BotDispatchLane;
    resourceProfile: BotResourceProfile;
    botId: string;
    targetRequirementId: string | null;
    reason: string;
  } | null;
}

function isClosedState(state: string): boolean {
  return state === 'done' || state === 'cancelled';
}

/**
 * Returns an objective, model-facing orchestration snapshot for a repository:
 * active/stale runs, user stage directive, host resource pressure, and the default advisory next lane.
 */
export function buildOrchestrationSnapshot(
  controllerHome: string,
  repoId: string,
  options: { now?: Date; hostPressure?: Partial<HostResourceSnapshot> } = {},
): BotOrchestrationSnapshot {
  const cleanRepoId = repoId.trim();
  const policy = getBotRepoPolicy(controllerHome, cleanRepoId);
  const hostPressure = sampleHostResourceSnapshot(options.hostPressure);
  const activeRunsRaw = listBotSessionRuns(controllerHome, { repoId: cleanRepoId, status: 'active', limit: 50 });
  const reqById = new Map(
    listRequirements({ controllerHome }, 5000)
      .map((r) => r.value)
      .filter((r) => !r.archivedAt)
      .map((r) => [r.requirementId, r]),
  );

  const activeRuns: BotOrchestrationRunView[] = activeRunsRaw.map((run) => {
    let staleReason: 'requirement_closed' | 'requirement_awaiting_verification' | undefined;
    if (run.activeRequirementId) {
      const bound = reqById.get(run.activeRequirementId);
      if (bound) {
        if (isClosedState(bound.state)) staleReason = 'requirement_closed';
        else if (bound.verificationState === 'awaiting_verification') staleReason = 'requirement_awaiting_verification';
      }
    }
    return {
      runId: run.runId,
      botId: run.botId,
      activePhaseId: run.activePhaseId,
      activeRequirementId: run.activeRequirementId ?? null,
      updatedAt: run.updatedAt,
      ...(staleReason ? { staleReason } : {}),
    };
  });

  const decision = resolveNextBotLaneDispatch(controllerHome, cleanRepoId, cleanRepoId, {
    now: options.now,
    hostPressure: options.hostPressure,
  });

  return {
    repoId: cleanRepoId,
    ...(policy?.stage ? { stage: policy.stage } : {}),
    ...(policy?.stageDirective ? { stageDirective: policy.stageDirective } : {}),
    ...(policy?.defaultBotId ? { defaultBotId: policy.defaultBotId } : {}),
    hostPressure,
    activeRuns,
    recommendedNext: decision
      ? {
          lane: decision.lane,
          resourceProfile: decision.resourceProfile,
          botId: decision.botId,
          targetRequirementId: decision.targetRequirementId ?? null,
          reason: decision.reason,
        }
      : null,
  };
}
