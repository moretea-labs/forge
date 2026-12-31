import {
  buildOrchestrationSnapshot,
  claimConductorUnit,
  findActiveConductorDispatchUnit,
  recordConductorOutcome,
  releaseConductorUnit,
  type BotConductorAdmittedUnit,
  type ConductorOutcomeVerdict,
} from '../bots';
import type { BotLaneDispatchDecision } from '../bots/lane-scheduler';
import type { DispatchLease, DispatchProject } from './executor-dispatch-lanes';

export interface DispatchConductorUnitOutcomeInput {
  status?: 'completed' | 'checkpoint';
  outcomeVerdict?: ConductorOutcomeVerdict;
  summary?: string;
  evidenceRefs?: string[];
  userVisibleValue?: boolean;
}

export interface DispatchConductorProjectSummary {
  projectId: string;
  projectName: string;
  repoId: string;
  orchestrationMode: 'model_owned_auto' | 'configured_stage';
  needsConductorDecision: boolean;
  activeDecisionId?: string;
  activeDecisionSummary?: string;
  units: Array<{
    unitId: string;
    playbookId: string;
    botId: string;
    lane: string;
    status: string;
    requirementId: string | null;
    claimedBy?: string;
  }>;
  pendingEscalations: number;
  deliveredCount: number;
  userVisibleValueCount: number;
}

function resolveRepoIdForLease(
  lease: Pick<DispatchLease, 'projectId'>,
  projects: readonly DispatchProject[],
  resolveCanonicalProjectId: (projectId: string) => string,
): string | undefined {
  const canonical = resolveCanonicalProjectId(lease.projectId);
  return projects.find((p) => p.id === canonical)?.repositoryId;
}

export function claimConductorUnitForLease(
  controllerHome: string | undefined,
  project: DispatchProject,
  decision: BotLaneDispatchDecision | null,
  claimedBy: string,
  nowMs: number,
): boolean {
  if (
    !controllerHome ||
    !project.repositoryId ||
    !decision ||
    decision.promptSource !== 'forge_conductor' ||
    !decision.conductorDecisionId ||
    !decision.conductorUnitId
  ) {
    return false;
  }
  try {
    claimConductorUnit(
      controllerHome,
      project.repositoryId,
      decision.conductorDecisionId,
      decision.conductorUnitId,
      claimedBy,
      new Date(nowMs),
    );
    return true;
  } catch {
    // Non-fatal: lease still carries conductorUnitId for peer de-duplication.
    return false;
  }
}

export function releaseConductorUnitForLease(
  controllerHome: string | undefined,
  projects: readonly DispatchProject[],
  resolveCanonicalProjectId: (projectId: string) => string,
  lease: DispatchLease,
  nowMs: number,
): void {
  if (!controllerHome || !lease.conductorDecisionId || !lease.conductorUnitId) return;
  const repoId = resolveRepoIdForLease(lease, projects, resolveCanonicalProjectId);
  if (!repoId) return;
  try {
    releaseConductorUnit(controllerHome, repoId, lease.conductorDecisionId, lease.conductorUnitId, new Date(nowMs));
  } catch {
    // Non-fatal: unit claim TTL handles stale cleanup if store is unavailable.
  }
}

export function completeConductorUnitForLease(
  controllerHome: string | undefined,
  projects: readonly DispatchProject[],
  resolveCanonicalProjectId: (projectId: string) => string,
  lease: DispatchLease,
  input: DispatchConductorUnitOutcomeInput,
  nowMs: number,
): { outcomeRecorded: boolean; hasRemainingUnits: boolean } {
  if (!controllerHome || !lease.conductorDecisionId || !lease.conductorUnitId) {
    return { outcomeRecorded: false, hasRemainingUnits: false };
  }
  const repoId = resolveRepoIdForLease(lease, projects, resolveCanonicalProjectId);
  if (!repoId) return { outcomeRecorded: false, hasRemainingUnits: false };
  const now = new Date(nowMs);
  if (input.outcomeVerdict && input.status !== 'checkpoint') {
    try {
      const recorded = recordConductorOutcome(controllerHome, {
        repoId,
        decisionId: lease.conductorDecisionId,
        unitId: lease.conductorUnitId,
        verdict: input.outcomeVerdict,
        summary: input.summary?.trim() || `Executor completed unit ${lease.conductorUnitId}.`,
        evidenceRefs: input.evidenceRefs,
        userVisibleValue: input.userVisibleValue,
        now,
      });
      const hasRemainingUnits = !recorded.decision.outcome;
      return { outcomeRecorded: true, hasRemainingUnits };
    } catch {
      releaseConductorUnitForLease(controllerHome, projects, resolveCanonicalProjectId, lease, nowMs);
      return { outcomeRecorded: false, hasRemainingUnits: false };
    }
  }
  releaseConductorUnitForLease(controllerHome, projects, resolveCanonicalProjectId, lease, nowMs);
  const stillActive = findActiveConductorDispatchUnit(controllerHome, repoId, { now });
  return { outcomeRecorded: false, hasRemainingUnits: Boolean(stillActive) };
}

export function hasRemainingConductorUnitsForRepo(
  controllerHome: string | undefined,
  repoId: string | undefined,
  nowMs: number,
): boolean {
  if (!controllerHome || !repoId) return false;
  try {
    return Boolean(findActiveConductorDispatchUnit(controllerHome, repoId, { now: new Date(nowMs) }));
  } catch {
    return false;
  }
}

export function syncFollowUpConductorClaimTransition(
  controllerHome: string | undefined,
  project: DispatchProject,
  prevDecisionId: string | undefined,
  prevUnitId: string | undefined,
  nextDecisionId: string | undefined,
  nextUnitId: string | undefined,
  claimedBy: string,
  nowMs: number,
): void {
  if (!controllerHome || !project.repositoryId) return;
  if (prevDecisionId === nextDecisionId && prevUnitId === nextUnitId) return;
  if (prevDecisionId && prevUnitId) {
    try {
      releaseConductorUnit(controllerHome, project.repositoryId, prevDecisionId, prevUnitId, new Date(nowMs));
    } catch {
      // Best-effort release before claiming replacement unit.
    }
  }
  if (nextDecisionId && nextUnitId) {
    try {
      claimConductorUnit(controllerHome, project.repositoryId, nextDecisionId, nextUnitId, claimedBy, new Date(nowMs));
    } catch {
      // Best-effort claim; lease still records conductorUnitId.
    }
  }
}

export function buildDispatcherConductorOverview(
  controllerHome: string | undefined,
  projects: readonly DispatchProject[],
  nowMs = Date.now(),
): DispatchConductorProjectSummary[] {
  if (!controllerHome) return [];
  const now = new Date(nowMs);
  const out: DispatchConductorProjectSummary[] = [];
  for (const project of projects) {
    if (!project.repositoryId) continue;
    try {
      const snap = buildOrchestrationSnapshot(controllerHome, project.repositoryId, { now });
      const activeUnits: BotConductorAdmittedUnit[] = snap.activeConductorPlan?.admittedUnits ?? [];
      const openWorkCount =
        snap.funnelSummary.inbox +
        snap.funnelSummary.ready +
        snap.funnelSummary.active +
        snap.funnelSummary.awaitingVerification;
      const needsDecision =
        snap.orchestrationMode === 'model_owned_auto' &&
        !snap.delegationEnvelope.expired &&
        snap.delegationEnvelope.mode !== 'supervised' &&
        !snap.activeConductorPlan &&
        openWorkCount > 0;
      out.push({
        projectId: project.id,
        projectName: project.name,
        repoId: project.repositoryId,
        orchestrationMode: snap.orchestrationMode,
        needsConductorDecision: needsDecision,
        ...(snap.activeConductorPlan
          ? {
              activeDecisionId: snap.activeConductorPlan.decisionId,
              activeDecisionSummary: snap.activeConductorPlan.summary,
            }
          : {}),
        units: activeUnits.map((u) => ({
          unitId: u.unitId,
          playbookId: u.playbookId,
          botId: u.botId,
          lane: u.lane,
          status: u.status ?? (u.outcome ? 'completed' : 'pending'),
          requirementId: u.requirementId,
          ...(u.claimedBy ? { claimedBy: u.claimedBy } : {}),
        })),
        pendingEscalations: snap.recentDecisions.reduce((sum, d) => sum + d.escalationCount, 0),
        deliveredCount: snap.outcomeMetrics.deliveredCount,
        userVisibleValueCount: snap.outcomeMetrics.userVisibleValueCount,
      });
    } catch {
      // Skip inaccessible repositories in overview snapshot.
    }
  }
  return out;
}
