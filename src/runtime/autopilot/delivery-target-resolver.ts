/**
 * Deterministic Finite Delivery Target & Frozen-Release Selector (#723, #743).
 *
 * Enforces:
 * - Per-project progress authority resolution before deriving delivery context
 * - Strict frozen-release scope boundary (deferring newer equal/higher-priority out-of-scope issues)
 * - Genuine blocking defect prioritization over general acceptance items
 * - Evidence-backed acceptance only (no invented percentages, no fake acceptance without evidenceRefs)
 * - Duplicate-dispatch suppression when an active run already owns the eligible work
 * - Deterministic next-action resolution across thread/model switches and restarts
 */

export type ProgressAuthorityKind =
  | 'forge_requirement_and_markdown_ledger'
  | 'github_issues_and_matrix'
  | 'forge_requirement_only';

export interface ProjectProgressAuthority {
  projectId: string;
  authorityKind: ProgressAuthorityKind;
  anchorRef: string;
  ledgerPaths?: string[];
  issueRefs?: string[];
}

export type DeliveryItemStage =
  | 'development'
  | 'preview'
  | 'interaction_acceptance'
  | 'release_evidence';

export type DeliveryItemStatus = 'remaining' | 'blocked' | 'unknown' | 'accepted';
export type DeliveryItemPriority = 'P0' | 'P1' | 'P2';
export type DeliveryTargetMode = 'frozen_release' | 'direct_requirement' | 'parallel_target';

export interface DeliveryChecklistItem {
  id: string;
  title: string;
  priority: DeliveryItemPriority;
  inScope: boolean;
  isBlockingDefect: boolean;
  stage: DeliveryItemStage;
  status: DeliveryItemStatus;
  evidenceRefs?: string[];
  createdAt?: string;
  blockedReason?: string;
  activeOwnerRunId?: string;
}

export interface FiniteDeliveryTarget {
  targetId: string;
  title: string;
  mode: DeliveryTargetMode;
  frozen: boolean;
  authority: ProjectProgressAuthority;
  items: DeliveryChecklistItem[];
}

export interface DeliveryEvidenceCounts {
  remaining: number;
  blocked: number;
  unknown: number;
  accepted: number;
  deferredOutOfScope: number;
}

export interface DeferredDeliveryItem {
  id: string;
  title: string;
  reason: 'frozen_release_out_of_scope' | 'out_of_scope';
}

export type DeliveryResolutionOutcome =
  | 'no_target'
  | 'dispatch_next'
  | 'already_running'
  | 'blocked'
  | 'completed';

export interface FiniteDeliveryResolution {
  outcome: DeliveryResolutionOutcome;
  targetId?: string;
  mode?: DeliveryTargetMode;
  authority?: ProjectProgressAuthority;
  nextItem: DeliveryChecklistItem | null;
  parallelEligibleItems?: DeliveryChecklistItem[];
  deferredItems: DeferredDeliveryItem[];
  blockedItems: DeliveryChecklistItem[];
  unverifiedAcceptanceIds: string[];
  activeRunIds: string[];
  counts: DeliveryEvidenceCounts;
  shouldStop: boolean;
  reason: string;
}

const PRIORITY_RANK: Record<DeliveryItemPriority, number> = {
  P0: 0,
  P1: 1,
  P2: 2,
};

function effectiveStatus(item: DeliveryChecklistItem): {
  status: DeliveryItemStatus;
  unverifiedClaim: boolean;
} {
  if (item.status === 'accepted') {
    const validEvidence = (item.evidenceRefs ?? []).filter((ref) => typeof ref === 'string' && ref.trim().length > 0);
    if (validEvidence.length === 0) {
      return { status: 'unknown', unverifiedClaim: true };
    }
  }
  return { status: item.status, unverifiedClaim: false };
}

function compareEligibleItems(a: DeliveryChecklistItem, b: DeliveryChecklistItem): number {
  if (a.isBlockingDefect !== b.isBlockingDefect) {
    return a.isBlockingDefect ? -1 : 1;
  }
  const pDiff = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
  if (pDiff !== 0) return pDiff;
  return a.id.localeCompare(b.id);
}

export function resolveFiniteDeliveryNextAction(
  target: FiniteDeliveryTarget | null | undefined,
  options?: { maxParallelTargets?: number },
): FiniteDeliveryResolution {
  if (!target || !target.targetId.trim()) {
    return {
      outcome: 'no_target',
      nextItem: null,
      deferredItems: [],
      blockedItems: [],
      unverifiedAcceptanceIds: [],
      activeRunIds: [],
      counts: { remaining: 0, blocked: 0, unknown: 0, accepted: 0, deferredOutOfScope: 0 },
      shouldStop: true,
      reason: 'No active finite delivery target resolved.',
    };
  }

  const deferredItems: DeferredDeliveryItem[] = [];
  const blockedItems: DeliveryChecklistItem[] = [];
  const unverifiedAcceptanceIds: string[] = [];
  const activeRunIdSet = new Set<string>();
  const eligibleIdle: DeliveryChecklistItem[] = [];

  const counts: DeliveryEvidenceCounts = {
    remaining: 0,
    blocked: 0,
    unknown: 0,
    accepted: 0,
    deferredOutOfScope: 0,
  };

  for (const item of target.items) {
    if (!item.inScope) {
      counts.deferredOutOfScope += 1;
      deferredItems.push({
        id: item.id,
        title: item.title,
        reason: target.frozen ? 'frozen_release_out_of_scope' : 'out_of_scope',
      });
      continue;
    }

    const { status, unverifiedClaim } = effectiveStatus(item);
    if (unverifiedClaim) {
      unverifiedAcceptanceIds.push(item.id);
    }

    if (status === 'accepted') {
      counts.accepted += 1;
      continue;
    }
    if (status === 'blocked') {
      counts.blocked += 1;
      blockedItems.push(item);
      continue;
    }
    if (status === 'unknown') {
      counts.unknown += 1;
    } else {
      counts.remaining += 1;
    }

    if (item.activeOwnerRunId?.trim()) {
      activeRunIdSet.add(item.activeOwnerRunId.trim());
    } else {
      eligibleIdle.push({ ...item, status });
    }
  }

  const activeRunIds = [...activeRunIdSet].sort();
  eligibleIdle.sort(compareEligibleItems);

  if (eligibleIdle.length > 0) {
    const nextItem = eligibleIdle[0];
    const maxParallel =
      target.mode === 'parallel_target' ? Math.max(1, options?.maxParallelTargets ?? eligibleIdle.length) : 1;
    const parallelEligibleItems = target.mode === 'parallel_target' ? eligibleIdle.slice(0, maxParallel) : undefined;
    return {
      outcome: 'dispatch_next',
      targetId: target.targetId,
      mode: target.mode,
      authority: target.authority,
      nextItem,
      ...(parallelEligibleItems ? { parallelEligibleItems } : {}),
      deferredItems,
      blockedItems,
      unverifiedAcceptanceIds,
      activeRunIds,
      counts,
      shouldStop: false,
      reason: nextItem.isBlockingDefect
        ? `Selected blocking defect "${nextItem.id}" within ${target.targetId}.`
        : `Selected next eligible in-scope item "${nextItem.id}" within ${target.targetId}.`,
    };
  }

  if (activeRunIds.length > 0) {
    return {
      outcome: 'already_running',
      targetId: target.targetId,
      mode: target.mode,
      authority: target.authority,
      nextItem: null,
      deferredItems,
      blockedItems,
      unverifiedAcceptanceIds,
      activeRunIds,
      counts,
      shouldStop: false,
      reason: `Eligible work in ${target.targetId} is already owned by active run(s): ${activeRunIds.join(', ')}.`,
    };
  }

  if (blockedItems.length > 0) {
    return {
      outcome: 'blocked',
      targetId: target.targetId,
      mode: target.mode,
      authority: target.authority,
      nextItem: null,
      deferredItems,
      blockedItems,
      unverifiedAcceptanceIds,
      activeRunIds,
      counts,
      shouldStop: true,
      reason: `No eligible unblocked items remain in ${target.targetId}; ${blockedItems.length} item(s) are blocked.`,
    };
  }

  return {
    outcome: 'completed',
    targetId: target.targetId,
    mode: target.mode,
    authority: target.authority,
    nextItem: null,
    deferredItems,
    blockedItems,
    unverifiedAcceptanceIds,
    activeRunIds,
    counts,
    shouldStop: true,
    reason: `All ${counts.accepted} in-scope item(s) in ${target.targetId} are evidenced as accepted.`,
  };
}
