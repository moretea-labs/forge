import type {
  DeliveryEvidenceCounts,
  DeliveryResolutionOutcome,
  DeliveryTargetMode,
  ProgressAuthorityKind,
} from './delivery-target-resolver';
import {
  listScopedAutopilotRuns,
  scopeTargetRevision,
  type AutopilotScopeKind,
  type DeliveryIdentityProvenance,
  type ScopedAutopilotRun,
} from './multi-scope';
import { listAutopilotRuns } from './store';
import type { AutopilotRun, AutopilotRunStatus } from './types';

export interface AutopilotRunSummary {
  runId: string;
  status: AutopilotRunStatus;
  requirementRevision: number;
  requiresReapproval: boolean;
  currentPlanId?: string;
  lastSummary?: string;
  stopReason?: string;
  processReconciliationPending: boolean;
  evidenceRefs: string[];
  evidenceTruncatedCount: number;
  usage: { totalTokens: number; turns: number; toolCalls: number };
  createdAt: string;
  updatedAt: string;
}

/** A bounded read-only projection; authorization secrets and execution policy stay with their owners. */
export function summarizeAutopilotRun(
  run: AutopilotRun,
  currentRequirementRevision: number,
  currentRequirementSpecRevision?: number,
): AutopilotRunSummary {
  const allEvidenceRefs = Array.isArray(run.evidenceRefs) ? run.evidenceRefs : [];
  const evidenceRefs = allEvidenceRefs.slice(-20).map((reference) => String(reference).slice(0, 512));
  const requiresReapproval =
    run.requirementSpecRevision !== undefined && currentRequirementSpecRevision !== undefined
      ? run.requirementSpecRevision !== currentRequirementSpecRevision
      : run.requirementRevision !== currentRequirementRevision;
  return {
    runId: run.runId,
    status: run.status,
    requirementRevision: run.requirementRevision,
    requiresReapproval,
    ...(run.currentPlanId?.trim() ? { currentPlanId: run.currentPlanId.trim() } : {}),
    ...(run.lastSummary?.trim() ? { lastSummary: run.lastSummary.trim().slice(0, 500) } : {}),
    ...(run.stopReason?.trim() ? { stopReason: run.stopReason.trim().slice(0, 500) } : {}),
    processReconciliationPending: Boolean(run.pendingProcessId?.trim() || run.pendingCommandRequestId?.trim()),
    evidenceRefs,
    evidenceTruncatedCount: Math.max(0, allEvidenceRefs.length - evidenceRefs.length),
    usage: {
      totalTokens: Math.max(0, Number(run.usage.totalTokens) || 0),
      turns: Math.max(0, Number(run.usage.turns) || 0),
      toolCalls: Math.max(0, Number(run.usage.toolCalls) || 0),
    },
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  };
}

export function listAutopilotRunSummaries(
  controllerHome: string,
  requirements: readonly { requirementId: string; repoId?: string; revision: number; specRevision?: number }[],
): Map<string, AutopilotRunSummary | null> {
  const runsByRepository = new Map<string, Map<string, AutopilotRun>>();
  const summaries = new Map<string, AutopilotRunSummary | null>();
  for (const requirement of requirements) {
    const repoId = requirement.repoId?.trim();
    if (!repoId) {
      summaries.set(requirement.requirementId, null);
      continue;
    }
    let runs = runsByRepository.get(repoId);
    if (!runs) {
      const records = listAutopilotRuns(controllerHome, repoId, 1_000);
      if (records.length >= 1_000) throw new Error('AUTOPILOT_RUN_LOOKUP_LIMIT');
      runs = new Map(records
        .filter(({ value }) => value.repoId === repoId)
        .map(({ value }) => [value.requirementId, value]));
      runsByRepository.set(repoId, runs);
    }
    const run = runs.get(requirement.requirementId);
    summaries.set(
      requirement.requirementId,
      run ? summarizeAutopilotRun(run, requirement.revision, requirement.specRevision) : null,
    );
  }
  return summaries;
}

export interface ScopedDeliveryProgressProjection {
  targetId?: string;
  mode?: DeliveryTargetMode;
  outcome: DeliveryResolutionOutcome;
  authorityKind?: ProgressAuthorityKind;
  authorityAnchorRef?: string;
  nextItemId?: string;
  activeDeliveryItemId?: string;
  counts: DeliveryEvidenceCounts;
  deferredCount: number;
  unverifiedAcceptanceIds: string[];
  shouldStop: boolean;
}

export interface ScopedAutopilotRunSummary {
  runId: string;
  scopeKind: AutopilotScopeKind;
  scopeKey: string;
  status: AutopilotRunStatus;
  targetRevision: number;
  requiresReapproval: boolean;
  currentPlanId?: string;
  lastSummary?: string;
  stopReason?: string;
  processReconciliationPending: boolean;
  deliveryIdentity?: DeliveryIdentityProvenance;
  deliveryProgress?: ScopedDeliveryProgressProjection;
  evidenceRefs: string[];
  evidenceTruncatedCount: number;
  usage: { totalTokens: number; turns: number; toolCalls: number };
  createdAt: string;
  updatedAt: string;
}

/** Bounded read-only projection for multi-scope autopilot runs with evidence-only delivery counts. */
export function summarizeScopedAutopilotRun(
  run: ScopedAutopilotRun,
  currentTargetRevision?: number,
): ScopedAutopilotRunSummary {
  const allEvidenceRefs = Array.isArray(run.evidenceRefs) ? run.evidenceRefs : [];
  const evidenceRefs = allEvidenceRefs.slice(-20).map((reference) => String(reference).slice(0, 512));
  const targetRevision = scopeTargetRevision(run.scope);
  const resolution = run.deliveryResolution;
  const deliveryProgress: ScopedDeliveryProgressProjection | undefined = resolution
    ? {
        ...(resolution.targetId ? { targetId: resolution.targetId } : {}),
        ...(resolution.mode ? { mode: resolution.mode } : {}),
        outcome: resolution.outcome,
        ...(resolution.authority ? { authorityKind: resolution.authority.authorityKind } : {}),
        ...(resolution.authority?.anchorRef ? { authorityAnchorRef: resolution.authority.anchorRef } : {}),
        ...(resolution.nextItem ? { nextItemId: resolution.nextItem.id } : {}),
        ...(run.activeDeliveryItemId?.trim() ? { activeDeliveryItemId: run.activeDeliveryItemId.trim() } : {}),
        counts: { ...resolution.counts },
        deferredCount: resolution.deferredItems.length,
        unverifiedAcceptanceIds: [...resolution.unverifiedAcceptanceIds],
        shouldStop: resolution.shouldStop,
      }
    : undefined;

  return {
    runId: run.runId,
    scopeKind: run.scope.kind,
    scopeKey: run.scopeKey,
    status: run.status,
    targetRevision,
    requiresReapproval: currentTargetRevision !== undefined && targetRevision !== currentTargetRevision,
    ...(run.currentPlanId?.trim() ? { currentPlanId: run.currentPlanId.trim() } : {}),
    ...(run.lastSummary?.trim() ? { lastSummary: run.lastSummary.trim().slice(0, 500) } : {}),
    ...(run.stopReason?.trim() ? { stopReason: run.stopReason.trim().slice(0, 500) } : {}),
    processReconciliationPending: Boolean(run.pendingProcessId?.trim() || run.pendingCommandRequestId?.trim()),
    ...(run.deliveryIdentity ? { deliveryIdentity: { ...run.deliveryIdentity } } : {}),
    ...(deliveryProgress ? { deliveryProgress } : {}),
    evidenceRefs,
    evidenceTruncatedCount: Math.max(0, allEvidenceRefs.length - evidenceRefs.length),
    usage: {
      totalTokens: Math.max(0, Number(run.usage.totalTokens) || 0),
      turns: Math.max(0, Number(run.usage.turns) || 0),
      toolCalls: Math.max(0, Number(run.usage.toolCalls) || 0),
    },
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  };
}

export function listScopedAutopilotRunSummaries(
  controllerHome: string,
  repoId: string,
  limit = 200,
): ScopedAutopilotRunSummary[] {
  const records = listScopedAutopilotRuns(controllerHome, repoId, limit);
  return records.map(({ value }) => summarizeScopedAutopilotRun(value));
}
