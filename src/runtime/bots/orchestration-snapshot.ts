import { listRequirements } from '../control-plane/persistence/requirement-store';
import {
  resolveNextBotLaneDispatch,
  sampleHostResourceSnapshot,
  type BotDispatchLane,
  type BotResourceProfile,
  type HostResourceSnapshot,
} from './lane-scheduler';
import { getBotRepoPolicy, listBotSessionRuns } from './store';
import { effectiveRequirementOrigin, effectiveRequirementTriageStage } from './stage';
import type { BotProjectStage, BotReleaseFacts } from './types';

export interface BotOrchestrationRunView {
  runId: string;
  botId: string;
  activePhaseId: string | null;
  activeRequirementId: string | null;
  updatedAt: string;
  staleReason?: 'requirement_closed' | 'requirement_awaiting_verification' | 'requirement_missing';
}

export interface BotOrchestrationRequirementView {
  requirementId: string;
  title: string;
  state: string;
  priority: string;
  origin: 'user' | 'bot_discovery' | 'acceptance_blocker';
  triageStage: 'inbox' | 'ready';
  verificationState?: string;
}

export interface BotOrchestrationSnapshot {
  repoId: string;
  orchestrationMode: 'model_owned_auto' | 'configured_stage';
  stage?: BotProjectStage;
  stageDirective?: string;
  defaultBotId?: string;
  releaseFacts?: BotReleaseFacts;
  policyStaleHints?: string[];
  hostPressure: HostResourceSnapshot;
  activeRuns: BotOrchestrationRunView[];
  topOpenRequirements?: BotOrchestrationRequirementView[];
  recommendedNext: {
    lane: BotDispatchLane;
    resourceProfile: BotResourceProfile;
    botId: string;
    targetRequirementId: string | null;
    reason: string;
  } | null;
}

const POST_SUBMIT_RELEASE_STATUSES = new Set([
  'WAITING_FOR_REVIEW',
  'IN_REVIEW',
  'PENDING_DEVELOPER_RELEASE',
  'READY_FOR_SALE',
  'READY_FOR_DISTRIBUTION',
  'RELEASED',
  'SUBMITTED',
]);

function isClosedState(state: string): boolean {
  return state === 'done' || state === 'cancelled';
}

function computePolicyStaleHints(
  stage: BotProjectStage | undefined,
  releaseFacts: BotReleaseFacts | undefined,
): string[] {
  const hints: string[] = [];
  const normStatus = releaseFacts?.status?.trim().toUpperCase();
  if (
    (stage === 'release_converge' || stage === 'maintenance') &&
    normStatus &&
    POST_SUBMIT_RELEASE_STATUSES.has(normStatus)
  ) {
    const ver = [releaseFacts?.version, releaseFacts?.build ? `build ${releaseFacts.build}` : ''].filter(Boolean).join(' ');
    hints.push(
      `当前 stage=${stage}，但 releaseFacts 显示${ver ? ` ${ver}` : ''} 已处于 ${normStatus}；可由模型调用 bot.control(set_repo_policy) 切换至 build 并自动收口旧阶段 run。`,
    );
  }
  return hints;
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
    let staleReason: 'requirement_closed' | 'requirement_awaiting_verification' | 'requirement_missing' | undefined;
    if (run.activeRequirementId) {
      const bound = reqById.get(run.activeRequirementId);
      if (!bound) {
        staleReason = 'requirement_missing';
      } else if (isClosedState(bound.state)) {
        staleReason = 'requirement_closed';
      } else if (bound.verificationState === 'awaiting_verification') {
        staleReason = 'requirement_awaiting_verification';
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

  const originWeight = (origin: 'user' | 'bot_discovery' | 'acceptance_blocker'): number =>
    origin === 'acceptance_blocker' ? 3 : origin === 'user' ? 2 : 1;
  const prioWeight = (prio?: string): number =>
    prio === 'urgent' ? 4 : prio === 'high' ? 3 : prio === 'normal' ? 2 : prio === 'low' ? 1 : 2;
  const topOpenRequirements: BotOrchestrationRequirementView[] = [...reqById.values()]
    .filter((r) => r.repoId === cleanRepoId && !isClosedState(r.state))
    .sort((a, b) => {
      const oDiff = originWeight(effectiveRequirementOrigin(b)) - originWeight(effectiveRequirementOrigin(a));
      if (oDiff !== 0) return oDiff;
      const aActive = a.state === 'active' && a.verificationState !== 'awaiting_verification' ? 1 : 0;
      const bActive = b.state === 'active' && b.verificationState !== 'awaiting_verification' ? 1 : 0;
      if (bActive !== aActive) return bActive - aActive;
      const pDiff = prioWeight(b.priority) - prioWeight(a.priority);
      if (pDiff !== 0) return pDiff;
      return (b.updatedAt || '').localeCompare(a.updatedAt || '');
    })
    .slice(0, 5)
    .map((r) => ({
      requirementId: r.requirementId,
      title: r.title,
      state: r.state,
      priority: r.priority ?? 'normal',
      origin: effectiveRequirementOrigin(r),
      triageStage: effectiveRequirementTriageStage(r),
      ...(r.verificationState ? { verificationState: r.verificationState } : {}),
    }));

  const decision = resolveNextBotLaneDispatch(controllerHome, cleanRepoId, cleanRepoId, {
    now: options.now,
    hostPressure: options.hostPressure,
  });

  const policyStaleHints = computePolicyStaleHints(policy?.stage, policy?.releaseFacts);
  return {
    repoId: cleanRepoId,
    orchestrationMode: policy?.stage ? 'configured_stage' : 'model_owned_auto',
    ...(policy?.stage ? { stage: policy.stage } : {}),
    ...(policy?.stageDirective ? { stageDirective: policy.stageDirective } : {}),
    ...(policy?.defaultBotId ? { defaultBotId: policy.defaultBotId } : {}),
    ...(policy?.releaseFacts ? { releaseFacts: policy.releaseFacts } : {}),
    ...(policyStaleHints.length > 0 ? { policyStaleHints } : {}),
    hostPressure,
    activeRuns,
    ...(topOpenRequirements.length > 0 ? { topOpenRequirements } : {}),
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
