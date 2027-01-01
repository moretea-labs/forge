import { listRequirements } from '../control-plane/persistence/requirement-store';
import {
  computeConductorOutcomeMetrics,
  findActiveConductorDispatchUnit,
  listConductorDecisions,
  type BotConductorAdmittedUnit,
  type BotConductorOutcomeMetrics,
  type ConductorOutcomeVerdict,
} from './conductor';
import {
  evaluateEnvelopeAdmission,
  resolveEffectiveDelegationEnvelope,
  type ResolvedDelegationEnvelope,
} from './delegation-envelope';
import {
  compareRequirementsByUrgency,
  resolveNextBotLaneDispatch,
  sampleHostResourceSnapshot,
  type BotDispatchLane,
  type BotResourceProfile,
  type HostResourceSnapshot,
} from './lane-scheduler';
import { listPlaybooks, type BotPlaybookEffectClass, type BotPlaybookWorkMode } from './playbooks';
import {
  DEFAULT_IDLE_UNBOUND_RUN_TTL_MS,
  directiveReferencesOnlyClosedReqs,
  effectiveRequirementOrigin,
  effectiveRequirementTriageStage,
  isPostSubmitReleaseStatus,
} from './stage';
import { getBotRepoPolicy, listBotSessionRuns } from './store';
import type { BotProjectStage, BotReleaseFacts } from './types';
import {
  collectDeliveryRealityFacts,
  collectGrowthRealityFacts,
  evaluateWorkflowSelfReview,
  type BotDeliveryRealityFacts,
  type BotGrowthRealityFacts,
  type BotWorkflowSelfReviewSignal,
} from './world-state-facts';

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

export interface BotOrchestrationPlaybookView {
  id: string;
  title: string;
  workMode: BotPlaybookWorkMode;
  effectClass: BotPlaybookEffectClass;
  resourceProfile: BotResourceProfile;
  suitableWhen: string[];
  permitted: boolean;
  blockedReason?: string;
  requiresUserApproval?: boolean;
}

export interface BotOrchestrationDecisionSummary {
  decisionId: string;
  decidedAt: string;
  decidedBy: string;
  summary: string;
  reviewOutcome?: string;
  admittedUnits: Array<{
    unitId: string;
    playbookId: string;
    botId: string;
    requirementId: string | null;
    lane: BotDispatchLane;
    status?: string;
    claimedBy?: string;
    outcome?: {
      verdict: ConductorOutcomeVerdict;
      summary: string;
      recordedAt: string;
    };
  }>;
  escalations?: Array<{
    unitId: string;
    playbookId: string;
    code: string;
    reason: string;
    escalationScope: string;
    requiresUserApproval: boolean;
  }>;
  rejectedCount: number;
  escalationCount: number;
  outcome?: {
    verdict: ConductorOutcomeVerdict;
    summary: string;
    userVisibleValue?: boolean;
    recordedAt: string;
  };
}

export interface BotOrchestrationFunnelSummary {
  inbox: number;
  userInbox: number;
  ready: number;
  active: number;
  awaitingVerification: number;
  acceptanceBlockers: number;
  done: number;
}

export interface BotOrchestrationSuggestion {
  source: 'conductor' | 'deterministic_fallback';
  lane: BotDispatchLane;
  resourceProfile: BotResourceProfile;
  botId: string;
  targetRequirementId: string | null;
  reason: string;
  playbookId?: string;
  conductorDecisionId?: string;
  conductorUnitId?: string;
}

export interface BotOrchestrationSnapshot {
  repoId: string;
  orchestrationMode: 'model_owned_auto' | 'configured_stage';
  stage?: BotProjectStage;
  stageDirective?: string;
  defaultBotId?: string;
  releaseFacts?: BotReleaseFacts;
  deliveryFacts?: BotDeliveryRealityFacts;
  growthReality?: BotGrowthRealityFacts;
  workflowSelfReview?: BotWorkflowSelfReviewSignal;
  policyStaleHints?: string[];
  autonomyReminders?: string[];
  delegationEnvelope: ResolvedDelegationEnvelope;
  availablePlaybooks: BotOrchestrationPlaybookView[];
  funnelSummary: BotOrchestrationFunnelSummary;
  hostPressure: HostResourceSnapshot;
  activeRuns: BotOrchestrationRunView[];
  topOpenRequirements?: BotOrchestrationRequirementView[];
  activeConductorPlan?: {
    decisionId: string;
    decidedAt: string;
    summary: string;
    admittedUnits: BotConductorAdmittedUnit[];
  };
  recentDecisions: BotOrchestrationDecisionSummary[];
  outcomeMetrics: BotConductorOutcomeMetrics;
  fallbackSuggestion: BotOrchestrationSuggestion | null;
  recommendedNext: {
    lane: BotDispatchLane;
    resourceProfile: BotResourceProfile;
    botId: string;
    targetRequirementId: string | null;
    reason: string;
    source?: 'conductor' | 'deterministic_fallback';
    playbookId?: string;
    conductorDecisionId?: string;
    conductorUnitId?: string;
  } | null;
}

function isClosedState(state: string): boolean {
  return state === 'done' || state === 'cancelled';
}

function computePolicyStaleHints(
  stage: BotProjectStage | undefined,
  releaseFacts: BotReleaseFacts | undefined,
  directiveStale: boolean,
  envelope: ResolvedDelegationEnvelope,
): string[] {
  const hints: string[] = [];
  const normStatus = releaseFacts?.status?.trim().toUpperCase();
  if ((stage === 'release_converge' || stage === 'maintenance') && isPostSubmitReleaseStatus(normStatus)) {
    const ver = [releaseFacts?.version, releaseFacts?.build ? `build ${releaseFacts.build}` : '']
      .filter(Boolean)
      .join(' ');
    hints.push(
      `当前 stage=${stage}，但 releaseFacts 显示${ver ? ` ${ver}` : ''} 已处于 ${normStatus}；可由模型调用 bot.control(set_repo_policy) 切换至 build 或清空 stage 进入 model_owned_auto 并自动收口旧阶段 run。`,
    );
  }
  if (directiveStale) {
    hints.push('原 stageDirective 引用的需求均已关单，已从快照过滤，避免过期文字误导决策。');
  }
  if (envelope.expired) {
    hints.push(`Delegation Envelope expired at ${envelope.expiresAt}; degraded to readonly until renewed.`);
  }
  return hints;
}

/**
 * Returns an objective, model-facing World State snapshot for a repository:
 * Delegation Envelope, pluggable Playbook catalog, requirement funnel, active/stale runs,
 * Conductor decision history + outcome metrics, host resource pressure, and advisory fallback.
 */
export function buildOrchestrationSnapshot(
  controllerHome: string,
  repoId: string,
  options: { now?: Date; hostPressure?: Partial<HostResourceSnapshot>; repoRoot?: string } = {},
): BotOrchestrationSnapshot {
  const cleanRepoId = repoId.trim();
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  const policy = getBotRepoPolicy(controllerHome, cleanRepoId);
  const delegationEnvelope = resolveEffectiveDelegationEnvelope(policy, now);
  const hostPressure = sampleHostResourceSnapshot(options.hostPressure);
  const activeRunsRaw = listBotSessionRuns(controllerHome, { repoId: cleanRepoId, status: 'active', limit: 50 });
  const reqById = new Map(
    listRequirements({ controllerHome }, 5000)
      .map((r) => r.value)
      .filter((r) => !r.archivedAt)
      .map((r) => [r.requirementId, r]),
  );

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

  const repoReqs = [...reqById.values()].filter((r) => r.repoId === cleanRepoId);
  const openReqs = repoReqs.filter((r) => !isClosedState(r.state));
  const funnelSummary: BotOrchestrationFunnelSummary = {
    inbox: openReqs.filter((r) => r.state === 'planned' && effectiveRequirementTriageStage(r) === 'inbox').length,
    userInbox: openReqs.filter(
      (r) =>
        r.state === 'planned' &&
        effectiveRequirementTriageStage(r) === 'inbox' &&
        effectiveRequirementOrigin(r) === 'user',
    ).length,
    ready: openReqs.filter((r) => r.state === 'planned' && effectiveRequirementTriageStage(r) === 'ready').length,
    active: openReqs.filter((r) => r.state === 'active' && r.verificationState !== 'awaiting_verification').length,
    awaitingVerification: openReqs.filter((r) => r.verificationState === 'awaiting_verification').length,
    acceptanceBlockers: openReqs.filter((r) => effectiveRequirementOrigin(r) === 'acceptance_blocker').length,
    done: repoReqs.filter((r) => r.state === 'done').length,
  };

  const topOpenRequirements: BotOrchestrationRequirementView[] = openReqs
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

  const availablePlaybooks: BotOrchestrationPlaybookView[] = listPlaybooks(controllerHome, options.repoRoot).map(
    (pb) => {
      const check = evaluateEnvelopeAdmission(delegationEnvelope, pb, { plannedParallelCount: 1 });
      return {
        id: pb.id,
        title: pb.title,
        workMode: pb.workMode,
        effectClass: pb.effectClass,
        resourceProfile: pb.resourceProfile,
        suitableWhen: pb.suitableWhen,
        permitted: check.allowed,
        ...(check.allowed ? {} : { blockedReason: check.reason, requiresUserApproval: check.requiresUserApproval }),
      };
    },
  );

  const allDecisions = listConductorDecisions(controllerHome, cleanRepoId, 50);
  const outcomeMetrics = computeConductorOutcomeMetrics(allDecisions);
  const recentDecisions: BotOrchestrationDecisionSummary[] = allDecisions.slice(0, 5).map((d) => ({
    decisionId: d.decisionId,
    decidedAt: d.decidedAt,
    decidedBy: d.decidedBy,
    summary: d.summary,
    ...(d.reviewOutcome ? { reviewOutcome: d.reviewOutcome } : {}),
    admittedUnits: d.admittedUnits.map((u) => ({
      unitId: u.unitId,
      playbookId: u.playbookId,
      botId: u.botId,
      requirementId: u.requirementId,
      lane: u.lane,
      ...(u.status ? { status: u.status } : {}),
      ...(u.claimedBy ? { claimedBy: u.claimedBy } : {}),
      ...(u.outcome
        ? {
            outcome: {
              verdict: u.outcome.verdict,
              summary: u.outcome.summary,
              recordedAt: u.outcome.recordedAt,
            },
          }
        : {}),
    })),
    ...(d.escalations.length > 0
      ? {
          escalations: d.escalations.map((e) => ({
            unitId: e.unitId,
            playbookId: e.playbookId,
            code: e.code,
            reason: e.reason,
            escalationScope: e.escalationScope,
            requiresUserApproval: e.requiresUserApproval,
          })),
        }
      : {}),
    rejectedCount: d.rejectedUnits.length,
    escalationCount: d.escalations.length,
    ...(d.outcome
      ? {
          outcome: {
            verdict: d.outcome.verdict,
            summary: d.outcome.summary,
            ...(typeof d.outcome.userVisibleValue === 'boolean'
              ? { userVisibleValue: d.outcome.userVisibleValue }
              : {}),
            recordedAt: d.outcome.recordedAt,
          },
        }
      : {}),
  }));

  const activeConductor = findActiveConductorDispatchUnit(controllerHome, cleanRepoId, {
    hostPressure,
    now,
  });

  const decision = resolveNextBotLaneDispatch(controllerHome, cleanRepoId, cleanRepoId, {
    now,
    hostPressure: options.hostPressure,
  });

  const fallbackSuggestion: BotOrchestrationSuggestion | null = decision
    ? {
        source: decision.promptSource === 'forge_conductor' ? 'conductor' : 'deterministic_fallback',
        lane: decision.lane,
        resourceProfile: decision.resourceProfile,
        botId: decision.botId,
        targetRequirementId: decision.targetRequirementId ?? null,
        reason: decision.reason,
        ...(decision.playbookId ? { playbookId: decision.playbookId } : {}),
        ...(decision.conductorDecisionId ? { conductorDecisionId: decision.conductorDecisionId } : {}),
        ...(decision.conductorUnitId ? { conductorUnitId: decision.conductorUnitId } : {}),
      }
    : null;

  const directiveStale = directiveReferencesOnlyClosedReqs(policy?.stageDirective, reqById);
  const policyStaleHints = computePolicyStaleHints(
    policy?.stage,
    policy?.releaseFacts,
    directiveStale,
    delegationEnvelope,
  );
  const deliveryFacts = collectDeliveryRealityFacts(controllerHome, cleanRepoId, {
    repoRoot: options.repoRoot,
    now,
  });
  const growthReality = collectGrowthRealityFacts(controllerHome, { now });
  const includeGrowthAudit =
    delegationEnvelope.growthPolicy?.allowExternalPublish === true ||
    activeRuns.some((r) => r.botId === 'growth-operator');
  const workflowSelfReview = evaluateWorkflowSelfReview({
    deliveryFacts,
    growthReality,
    recentDecisions: allDecisions,
    includeGrowthAudit,
  });
  return {
    repoId: cleanRepoId,
    orchestrationMode: policy?.stage ? 'configured_stage' : 'model_owned_auto',
    ...(policy?.stage ? { stage: policy.stage } : {}),
    ...(policy?.stageDirective && !directiveStale ? { stageDirective: policy.stageDirective } : {}),
    ...(policy?.defaultBotId ? { defaultBotId: policy.defaultBotId } : {}),
    ...(policy?.releaseFacts ? { releaseFacts: policy.releaseFacts } : {}),
    ...(deliveryFacts ? { deliveryFacts } : {}),
    ...(growthReality ? { growthReality } : {}),
    ...(workflowSelfReview.due ? { workflowSelfReview } : {}),
    ...(policyStaleHints.length > 0 ? { policyStaleHints } : {}),
    ...(delegationEnvelope.mode === 'full_delegation'
      ? {
          autonomyReminders: [
            'Model owns all commercial portfolio decisions (priority, promotion, dev, patch release) without asking user approval.',
            'Periodically audit your own workflow against real external outcomes (deliveryFacts, growthReality, workflowSelfReview): avoid drifting into easy low-impact tasks or hoarding raw JSON logs; actively switch phases (e.g., implement -> release, grow.learn -> grow.act) and evolve your own playbooks, causal models, or executable scoring scripts.',
            'If a Forge capability is missing or creates friction, file/route a Forge requirement (repo_123b7cf58b6b17b5cbe46a56) to strengthen Forge.',
            'Zero-approval Forge self-upgrade is available on demand via scripts/forge-auto-upgrade.mjs (--status / --apply) using ReleaseSession; decide when to upgrade based on live context (no cron).',
          ],
        }
      : {}),
    delegationEnvelope,
    availablePlaybooks,
    funnelSummary,
    hostPressure,
    activeRuns,
    ...(topOpenRequirements.length > 0 ? { topOpenRequirements } : {}),
    ...(activeConductor
      ? {
          activeConductorPlan: {
            decisionId: activeConductor.decision.decisionId,
            decidedAt: activeConductor.decision.decidedAt,
            summary: activeConductor.decision.summary,
            admittedUnits: activeConductor.decision.admittedUnits,
          },
        }
      : {}),
    recentDecisions,
    outcomeMetrics,
    fallbackSuggestion,
    recommendedNext: fallbackSuggestion
      ? {
          lane: fallbackSuggestion.lane,
          resourceProfile: fallbackSuggestion.resourceProfile,
          botId: fallbackSuggestion.botId,
          targetRequirementId: fallbackSuggestion.targetRequirementId,
          reason: fallbackSuggestion.reason,
          source: fallbackSuggestion.source,
          ...(fallbackSuggestion.playbookId ? { playbookId: fallbackSuggestion.playbookId } : {}),
          ...(fallbackSuggestion.conductorDecisionId
            ? { conductorDecisionId: fallbackSuggestion.conductorDecisionId }
            : {}),
          ...(fallbackSuggestion.conductorUnitId ? { conductorUnitId: fallbackSuggestion.conductorUnitId } : {}),
        }
      : null,
  };
}
