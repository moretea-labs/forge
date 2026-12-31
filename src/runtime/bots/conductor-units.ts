import { DEFAULT_CONDUCTOR_FRESHNESS_MS } from '../shared/delegation-guard';
import type { BotPlaybookEffectClass, BotPlaybookWorkMode } from './playbooks';
import type { BotDispatchLane, BotResourceProfile, HostResourceSnapshot } from './types';

export const CONDUCTOR_SCHEMA_VERSION = 1;
export const DEFAULT_UNIT_CLAIM_TTL_MS = 15 * 60 * 1000;

export type ConductorOutcomeVerdict = 'delivered' | 'progressed' | 'no_effect' | 'regressed' | 'blocked';
export type ConductorUnitStatus = 'pending' | 'claimed' | 'completed' | 'failed';

export interface BotConductorWorkUnitInput {
  unitId?: string;
  playbookId: string;
  botId?: string;
  requirementId?: string | null;
  rationale: string;
  claims?: string[];
  expectedEvidence?: string[];
  priority?: 'urgent' | 'high' | 'normal' | 'low';
}

export interface BotConductorDeferredItem {
  playbookId?: string;
  requirementId?: string;
  reason: string;
  until?: string;
}

export interface BotConductorOutcome {
  recordedAt: string;
  verdict: ConductorOutcomeVerdict;
  summary: string;
  evidenceRefs?: string[];
  userVisibleValue?: boolean;
}

export interface BotConductorAdmittedUnit {
  unitId: string;
  playbookId: string;
  workMode: BotPlaybookWorkMode;
  effectClass: BotPlaybookEffectClass;
  resourceProfile: BotResourceProfile;
  lane: BotDispatchLane;
  botId: string;
  requirementId: string | null;
  rationale: string;
  claims: string[];
  expectedEvidence: string[];
  priority: 'urgent' | 'high' | 'normal' | 'low';
  executionPrompt: string;
  status?: ConductorUnitStatus;
  claimedBy?: string;
  claimedAt?: string;
  outcome?: BotConductorOutcome;
}

export interface BotConductorRejectedUnit {
  unitId: string;
  playbookId: string;
  requirementId: string | null;
  code: string;
  reason: string;
  requiresUserApproval: boolean;
  escalationScope?: string;
}

export interface BotConductorEscalation {
  unitId: string;
  playbookId: string;
  code: string;
  reason: string;
  escalationScope: string;
  requiresUserApproval: true;
}

export interface BotConductorDecisionRecord {
  schemaVersion: 1;
  decisionId: string;
  repoId: string;
  decidedAt: string;
  decidedBy: string;
  orchestrationMode: 'model_owned_auto' | 'configured_stage';
  summary: string;
  reviewOutcome?: string;
  units: BotConductorWorkUnitInput[];
  deferred?: BotConductorDeferredItem[];
  admittedUnits: BotConductorAdmittedUnit[];
  rejectedUnits: BotConductorRejectedUnit[];
  escalations: BotConductorEscalation[];
  outcome?: BotConductorOutcome;
}

export interface BotConductorOutcomeMetrics {
  totalDecisions: number;
  evaluatedCount: number;
  deliveredCount: number;
  progressedCount: number;
  noEffectCount: number;
  regressedCount: number;
  blockedCount: number;
  userVisibleValueCount: number;
  consecutiveNoEffect: number;
  escalationCount: number;
}

const VERDICT_SEVERITY_RANK: Record<ConductorOutcomeVerdict, number> = {
  delivered: 0,
  progressed: 1,
  no_effect: 2,
  blocked: 3,
  regressed: 4,
};

export function isUnitTerminal(unit: BotConductorAdmittedUnit): boolean {
  return unit.status === 'completed' || unit.status === 'failed' || Boolean(unit.outcome);
}

export function isUnitActivelyClaimed(unit: BotConductorAdmittedUnit, nowMs: number, claimTtlMs: number): boolean {
  if (unit.status !== 'claimed' || !unit.claimedAt) return false;
  const claimedMs = Date.parse(unit.claimedAt);
  if (!Number.isFinite(claimedMs)) return false;
  return nowMs - claimedMs < claimTtlMs && nowMs - claimedMs >= -60_000;
}

export function aggregateUnitOutcomes(units: BotConductorAdmittedUnit[], recordedAt: string): BotConductorOutcome {
  let worstVerdict: ConductorOutcomeVerdict = 'delivered';
  const summaries: string[] = [];
  const evidenceRefs: string[] = [];
  const seenEvidence = new Set<string>();
  let anyUserVisibleValue = false;
  let sawUserVisibleValue = false;

  for (const unit of units) {
    const outcome = unit.outcome;
    if (!outcome) continue;
    if (VERDICT_SEVERITY_RANK[outcome.verdict] > VERDICT_SEVERITY_RANK[worstVerdict]) {
      worstVerdict = outcome.verdict;
    }
    summaries.push(`[${unit.unitId}:${outcome.verdict}] ${outcome.summary}`);
    for (const ref of outcome.evidenceRefs ?? []) {
      if (!seenEvidence.has(ref)) {
        seenEvidence.add(ref);
        evidenceRefs.push(ref);
      }
    }
    if (typeof outcome.userVisibleValue === 'boolean') {
      sawUserVisibleValue = true;
      if (outcome.userVisibleValue) anyUserVisibleValue = true;
    }
  }

  return {
    recordedAt,
    verdict: worstVerdict,
    summary: summaries.join(' | ').slice(0, 1000) || 'All admitted units finished.',
    ...(evidenceRefs.length > 0 ? { evidenceRefs: evidenceRefs.slice(0, 32) } : {}),
    ...(sawUserVisibleValue ? { userVisibleValue: anyUserVisibleValue } : {}),
  };
}

export function selectActiveConductorDispatchUnit(
  recent: BotConductorDecisionRecord[],
  options: {
    peerLanes?: BotDispatchLane[];
    activeUnitIds?: string[];
    claimTtlMs?: number;
    hostPressure?: HostResourceSnapshot;
    now?: Date;
    freshnessMs?: number;
  } = {},
): { decision: BotConductorDecisionRecord; unit: BotConductorAdmittedUnit } | null {
  if (recent.length === 0) return null;
  const nowMs = (options.now ?? new Date()).getTime();
  const freshnessMs = options.freshnessMs ?? DEFAULT_CONDUCTOR_FRESHNESS_MS;
  const claimTtlMs = options.claimTtlMs ?? DEFAULT_UNIT_CLAIM_TTL_MS;
  const activeUnits = new Set((options.activeUnitIds ?? []).map((id) => id.trim()).filter(Boolean));
  const peerLaneCounts = new Map<BotDispatchLane, number>();
  for (const lane of options.peerLanes ?? []) {
    peerLaneCounts.set(lane, (peerLaneCounts.get(lane) ?? 0) + 1);
  }

  for (const decision of recent) {
    if (decision.outcome) continue;
    const decidedMs = Date.parse(decision.decidedAt);
    if (!Number.isFinite(decidedMs) || nowMs - decidedMs > freshnessMs || nowMs - decidedMs < -60_000) {
      continue;
    }
    for (const unit of decision.admittedUnits) {
      if (isUnitTerminal(unit)) continue;
      if (activeUnits.has(unit.unitId)) continue;
      if (isUnitActivelyClaimed(unit, nowMs, claimTtlMs)) continue;
      if (options.hostPressure?.heavyLocalBusy && unit.resourceProfile === 'heavy_local') continue;
      if (options.hostPressure?.writePressureHigh && unit.effectClass === 'workspace_write') continue;
      const remainingOnLane = decision.admittedUnits.filter((u) => u.lane === unit.lane && !isUnitTerminal(u)).length;
      const peerCountOnLane = peerLaneCounts.get(unit.lane) ?? 0;
      if (peerCountOnLane >= remainingOnLane) continue;
      return { decision, unit };
    }
  }
  return null;
}
