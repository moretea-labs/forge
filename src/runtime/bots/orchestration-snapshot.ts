import { listRequirements } from '../control-plane/persistence/requirement-store';
import {
  compareRequirementsByUrgency,
  resolveNextBotLaneDispatch,
  sampleHostResourceSnapshot,
  type BotDispatchLane,
  type BotResourceProfile,
  type HostResourceSnapshot,
} from './lane-scheduler';
import { getBotRepoPolicy, listBotSessionRuns } from './store';
import {
  DEFAULT_IDLE_UNBOUND_RUN_TTL_MS,
  directiveReferencesOnlyClosedReqs,
  effectiveRequirementOrigin,
  effectiveRequirementTriageStage,
  isPostSubmitReleaseStatus,
} from './stage';
import type { BotProjectStage, BotReleaseFacts } from './types';

export interface BotOrchestrationRunView {
  runId: string;
  botId: string;
  activePhaseId: string | null;
  activeRequirementId: string | null;
  updatedAt: string;
  staleReason?: 'requirement_closed' | 'requirement_awaiting_verification' | 'requirement_missing' | 'idle_unbound';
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

function isClosedState(state: string): boolean {
  return state === 'done' || state === 'cancelled';
}

function computePolicyStaleHints(
  stage: BotProjectStage | undefined,
  releaseFacts: BotReleaseFacts | undefined,
  directiveStale: boolean,
): string[] {
  const hints: string[] = [];
  const normStatus = releaseFacts?.status?.trim().toUpperCase();
  if ((stage === 'release_converge' || stage === 'maintenance') && isPostSubmitReleaseStatus(normStatus)) {
    const ver = [releaseFacts?.version, releaseFacts?.build ? `build ${releaseFacts.build}` : ''].filter(Boolean).join(' ');
    hints.push(
      `当前 stage=${stage}，但 releaseFacts 显示${ver ? ` ${ver}` : ''} 已处于 ${normStatus}；可由模型调用 bot.control(set_repo_policy) 切换至 build 并自动收口旧阶段 run。`,
    );
  }
  if (directiveStale) {
    hints.push('原 stageDirective 引用的需求均已关单，已从快照过滤，避免过期文字误导决策。');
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

  const nowMs = (options.now ?? new Date()).getTime();
  const activeRuns: BotOrchestrationRunView[] = activeRunsRaw.map((run) => {
    let staleReason:
      | 'requirement_closed'
      | 'requirement_awaiting_verification'
      | 'requirement_missing'
      | 'idle_unbound'
      | undefined;
    if (run.activeRequirementId) {
      const bound = reqById.get(run.activeRequirementId);
      if (!bound) {
        staleReason = 'requirement_missing';
      } else if (isClosedState(bound.state)) {
        staleReason = 'requirement_closed';
      } else if (bound.verificationState === 'awaiting_verification') {
        staleReason = 'requirement_awaiting_verification';
      }
    } else {
      const updatedMs = Date.parse(run.updatedAt || run.createdAt || '');
      if (Number.isFinite(updatedMs) && nowMs - updatedMs >= DEFAULT_IDLE_UNBOUND_RUN_TTL_MS) {
        staleReason = 'idle_unbound';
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

  const topOpenRequirements: BotOrchestrationRequirementView[] = [...reqById.values()]
    .filter((r) => r.repoId === cleanRepoId && !isClosedState(r.state))
    .sort((a, b) => {
      const aActive = a.state === 'active' && a.verificationState !== 'awaiting_verification' ? 1 : 0;
      const bActive = b.state === 'active' && b.verificationState !== 'awaiting_verification' ? 1 : 0;
      if (bActive !== aActive) return bActive - aActive;
      return compareRequirementsByUrgency(a, b, reqById);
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

  const directiveStale = directiveReferencesOnlyClosedReqs(policy?.stageDirective, reqById);
  const policyStaleHints = computePolicyStaleHints(policy?.stage, policy?.releaseFacts, directiveStale);
  return {
    repoId: cleanRepoId,
    orchestrationMode: policy?.stage ? 'configured_stage' : 'model_owned_auto',
    ...(policy?.stage ? { stage: policy.stage } : {}),
    ...(policy?.stageDirective && !directiveStale ? { stageDirective: policy.stageDirective } : {}),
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
