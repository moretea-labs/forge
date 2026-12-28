import { RequirementAlreadyExistsError } from '../persistence/requirement-store';
import {
  bindRequirementCandidateAuditRef,
  bindRequirementRepositoryPlacement,
  createRequirement,
  listRequirements,
  normalizeRequirementDependencies,
  readRequirement,
  requirementSemanticView,
  type CreateRequirementInput,
  type Requirement,
  type RequirementStoreOptions,
} from '../persistence/requirement-store';
import { readPlanContractStore } from './plan-contract-store';
import type { PlanContract } from './types';
import { cognitionMemoryStore } from '../persistence/cognition-store';
import { memoryAddressKey, type MemoryUnit } from '../../../../packages/kernel/cognition/api/index';
import { readForgeInstanceIdentity } from '../../../../packages/kernel/identity/api/index';
import { listProjectPlacements } from '../workspace/workspace-store';

/** Read-only dependency readiness from canonical Requirement records. */
export function blockingRequirementIds(
  options: RequirementStoreOptions,
  dependencyIds: readonly string[],
  requirementsById?: Map<string, Requirement | undefined>,
): string[] {
  return dependencyIds.filter((dependencyId) => {
    let dependency: Requirement | undefined;
    if (requirementsById && requirementsById.has(dependencyId)) {
      dependency = requirementsById.get(dependencyId);
    } else {
      dependency = readRequirement(options, dependencyId)?.value;
      requirementsById?.set(dependencyId, dependency);
    }
    return !dependency || requirementSemanticView(dependency).status !== 'done';
  });
}

export type RequirementAdmissionDecision = 'created' | 'reuse_existing' | 'existing_conflict';

export interface RequirementAdmissionResult {
  decision: RequirementAdmissionDecision;
  requirement: Requirement;
  created: boolean;
}

function bounded(values: readonly string[] | undefined, limit: number, maxLength = 500): string[] {
  return (values ?? [])
    .map((value) => String(value).trim())
    .filter(Boolean)
    .slice(0, limit)
    .map((value) => value.slice(0, maxLength));
}

/**
 * Canonical Requirement bootstrap request. Persistence performs the same
 * defensive bounds before writing, but create/reuse/conflict admission lives
 * only here so MCP/CLI adapters cannot grow their own Requirement lifecycle.
 */
export function normalizeRequirementAdmissionInput(input: CreateRequirementInput): CreateRequirementInput {
  const requirementId = String(input.requirementId ?? '').trim();
  if (!requirementId || requirementId.includes('/') || requirementId.includes('\\'))
    throw new Error('REQUIREMENT_ID_INVALID');
  const normalized: CreateRequirementInput = {
    requirementId: requirementId.slice(0, 160),
    ...(String(input.repoId ?? '').trim() ? { repoId: String(input.repoId).trim().slice(0, 256) } : {}),
    ...(String(input.projectId ?? '').trim() ? { projectId: String(input.projectId).trim() } : {}),
    ...(input.priority ? { priority: input.priority } : {}),
    ...(input.origin ? { origin: input.origin } : {}),
    ...(input.triageStage ? { triageStage: input.triageStage } : {}),
    ...(String(input.journeyTag ?? '').trim() ? { journeyTag: String(input.journeyTag).trim().slice(0, 128) } : {}),
    ...(input.verificationState ? { verificationState: input.verificationState } : {}),
    ...(String(input.deferredUntil ?? '').trim() ? { deferredUntil: String(input.deferredUntil).trim() } : {}),
    ...(String(input.deferReason ?? '').trim() ? { deferReason: String(input.deferReason).trim().slice(0, 240) } : {}),
    ...(String(input.assignee ?? '').trim() ? { assignee: String(input.assignee).trim().slice(0, 160) } : {}),
    ...(input.status ? { status: input.status } : {}),
    ...(String(input.parentRequirementId ?? '').trim()
      ? { parentRequirementId: String(input.parentRequirementId).trim().slice(0, 160) }
      : {}),
    ...(input.isProjectRoot ? { isProjectRoot: true } : {}),
    title: String(input.title ?? '')
      .trim()
      .slice(0, 500),
    outcomeStatement: String(input.outcomeStatement ?? '')
      .trim()
      .slice(0, 2_000),
    acceptanceCriteria: bounded(input.acceptanceCriteria, 50),
    requiredDeliveryReferences: bounded(input.requiredDeliveryReferences, 50),
    legacyAliases: bounded(input.legacyAliases, 20, 160),
    dependsOnRequirementIds: normalizeRequirementDependencies(input.dependsOnRequirementIds),
    auditRefs: bounded(input.auditRefs, 50),
  };
  if (!normalized.title || !normalized.outcomeStatement) throw new Error('REQUIREMENT_CONTENT_REQUIRED');
  return normalized;
}

function sameBootstrapIdentity(existing: Requirement, requested: CreateRequirementInput): boolean {
  // Status, priority and assignee are mutable metadata: a repeated create reuses
  // the existing Requirement and never overwrites these fields.
  return (
    existing.requirementId === requested.requirementId &&
    existing.projectId === requested.projectId &&
    existing.title === requested.title &&
    existing.outcomeStatement === requested.outcomeStatement &&
    JSON.stringify(existing.acceptanceCriteria) === JSON.stringify(requested.acceptanceCriteria ?? []) &&
    JSON.stringify(existing.requiredDeliveryReferences) ===
      JSON.stringify(requested.requiredDeliveryReferences ?? []) &&
    JSON.stringify(existing.legacyAliases) === JSON.stringify(requested.legacyAliases ?? []) &&
    JSON.stringify(existing.dependsOnRequirementIds ?? []) ===
      JSON.stringify(requested.dependsOnRequirementIds ?? []) &&
    existing.parentRequirementId === requested.parentRequirementId &&
    (requested.isProjectRoot
      ? existing.rootRequirementId === existing.requirementId
      : requested.parentRequirementId
        ? Boolean(existing.rootRequirementId)
        : !existing.rootRequirementId)
  );
}

function existingDecision(
  options: RequirementStoreOptions,
  existing: Requirement,
  requested: CreateRequirementInput,
): RequirementAdmissionResult {
  if (!sameBootstrapIdentity(existing, requested)) {
    return { decision: 'existing_conflict', requirement: existing, created: false };
  }
  const requestedRepoId = requested.repoId?.trim();
  const requirement = requestedRepoId
    ? bindRequirementRepositoryPlacement(options, existing.requirementId, requestedRepoId)
    : existing;
  return { decision: 'reuse_existing', requirement, created: false };
}

/**
 * Sole bootstrap admission authority for Requirement identity. A create race is
 * closed by rereading the winner and applying the same identity comparison;
 * adapters therefore never need read/compare/create policy of their own.
 */
export function admitRequirement(
  options: RequirementStoreOptions,
  input: CreateRequirementInput,
): RequirementAdmissionResult {
  const requested = normalizeRequirementAdmissionInput(input);
  const existing = readRequirement(options, requested.requirementId)?.value;
  if (existing) return existingDecision(options, existing, requested);

  try {
    return { decision: 'created', requirement: createRequirement(options, requested), created: true };
  } catch (error) {
    if (!(error instanceof RequirementAlreadyExistsError)) throw error;
    const raced = readRequirement(options, requested.requirementId)?.value;
    if (!raced) throw error;
    return existingDecision(options, raced, requested);
  }
}

export interface ProjectRequirementLookupSnapshot {
  allRequirements?: ReturnType<typeof listRequirements>;
  allPlacements?: ReturnType<typeof listProjectPlacements>;
  plansByRepoId?: Map<string, readonly PlanContract[]>;
}

export const REQUIREMENT_LOOKUP_SCAN_LIMIT = 5_000;

export function listRequirementsForRepository(
  options: RequirementStoreOptions,
  repoIdInput?: string,
  limit = 500,
  plans?: readonly PlanContract[],
  allRequirements?: ReturnType<typeof listRequirements>,
) {
  const repoId = String(repoIdInput ?? '').trim();
  const all = allRequirements ?? listRequirements(options, REQUIREMENT_LOOKUP_SCAN_LIMIT);
  if (!repoId) return all.slice(0, limit);
  // Reuse the board's canonical Plan snapshot instead of rematerializing rows.
  const relatedRequirementIds = new Set(
    (plans ?? readPlanContractStore({ controllerHome: options.controllerHome, repoId }).contracts)
      .map((plan) => plan.requirementId?.trim())
      .filter((requirementId): requirementId is string => Boolean(requirementId)),
  );
  return all
    .filter(
      ({ value }) =>
        value.repoId === repoId ||
        // A legacy Plan edge may reveal an unplaced Requirement, but cannot
        // override explicit ownership by another repository or a standalone Project.
        (!value.repoId && !value.projectId && relatedRequirementIds.has(value.requirementId)),
    )
    .slice(0, limit);
}

/**
 * Canonical Project task membership combines direct standalone tasks with
 * repository tasks reachable through this ForgeInstance's Project placements.
 * Legacy Plan-linked Requirements remain visible, but explicit placement on a
 * different Project or repository is never misattributed.
 */
export function listRequirementsForProject(
  options: RequirementStoreOptions,
  projectIdInput: string,
  limit = REQUIREMENT_LOOKUP_SCAN_LIMIT,
  snapshot?: ProjectRequirementLookupSnapshot,
) {
  const projectId = String(projectIdInput ?? '').trim();
  if (!projectId) throw new Error('REQUIREMENT_PROJECT_REQUIRED');
  const all = snapshot?.allRequirements ?? listRequirements(options, REQUIREMENT_LOOKUP_SCAN_LIMIT);
  if (all.length >= REQUIREMENT_LOOKUP_SCAN_LIMIT) throw new Error('REQUIREMENT_PROJECT_TASK_LOOKUP_LIMIT');

  const byId = new Map(
    all
      .filter((record) => record.value.projectId === projectId)
      .map((record) => [record.value.requirementId, record] as const),
  );

  let allPlacements = snapshot?.allPlacements;
  if (allPlacements === undefined) {
    const instance = readForgeInstanceIdentity(options.controllerHome);
    if (instance) {
      allPlacements = listProjectPlacements(options.controllerHome, instance.instanceId);
    }
  }
  if (allPlacements) {
    if (allPlacements.length >= 1000) throw new Error('PROJECT_PLACEMENT_LOOKUP_LIMIT');
    for (const placement of allPlacements) {
      if (placement.value.projectId !== projectId) continue;
      const repoId = placement.value.repositoryId;
      let repoPlans = snapshot?.plansByRepoId?.get(repoId);
      if (repoPlans === undefined) {
        repoPlans = readPlanContractStore({ controllerHome: options.controllerHome, repoId }).contracts;
        snapshot?.plansByRepoId?.set(repoId, repoPlans);
      }
      for (const record of listRequirementsForRepository(
        options,
        repoId,
        REQUIREMENT_LOOKUP_SCAN_LIMIT,
        repoPlans,
        all,
      )) {
        if (record.value.projectId && record.value.projectId !== projectId) continue;
        if (record.value.repoId && record.value.repoId !== repoId) continue;
        byId.set(record.value.requirementId, record);
      }
    }
  }

  return [...byId.values()]
    .sort(
      (left, right) =>
        right.updatedAt.localeCompare(left.updatedAt) ||
        left.value.requirementId.localeCompare(right.value.requirementId),
    )
    .slice(0, Math.max(1, Math.min(Math.trunc(limit), REQUIREMENT_LOOKUP_SCAN_LIMIT)));
}

export type RequirementCandidatePromotionDecision = RequirementAdmissionDecision | 'candidate_already_promoted';

export interface RequirementCandidatePromotionResult {
  decision: RequirementCandidatePromotionDecision;
  requirement: Requirement;
  created: boolean;
  candidateAuditRef: string;
  candidateMemoryId: string;
  workspaceId: string;
}

function activeRequirementCandidate(memory: MemoryUnit, at: string): boolean {
  return (
    !memory.retractedAt &&
    memory.validFrom <= at &&
    (!memory.expiresAt || memory.expiresAt > at) &&
    memory.facets.includes('candidate-finding') &&
    memory.facets.includes('requirement-candidate') &&
    memory.facets.includes('advisory') &&
    memory.concepts.includes('forge.requirement-candidate') &&
    memory.provenance.sourceKind === 'system' &&
    Boolean(memory.provenance.sourceId?.startsWith('cognitive-requirement-candidate:promoted:')) &&
    memory.provenance.evidenceRefs.length > 0
  );
}

function validatedRequirementCandidate(
  options: RequirementStoreOptions,
  workspaceId: string,
  candidateMemoryId: string,
): MemoryUnit {
  const workspace = String(workspaceId ?? '').trim();
  const memoryId = String(candidateMemoryId ?? '').trim();
  if (!workspace || !memoryId) throw new Error('REQUIREMENT_CANDIDATE_SCOPE_REQUIRED');
  const scope = { schemaVersion: 1 as const, kind: 'workspace' as const, id: workspace };
  const store = cognitionMemoryStore(options.controllerHome);
  const candidate = store.read(scope, memoryId);
  if (!candidate || !activeRequirementCandidate(candidate, options.now?.() ?? new Date().toISOString())) {
    throw new Error(`REQUIREMENT_CANDIDATE_INVALID: ${memoryId}`);
  }
  const sourceId = candidate.provenance.sourceId!.slice('cognitive-requirement-candidate:'.length);
  const source = store.read(scope, sourceId);
  if (
    !source ||
    !source.id.startsWith('promoted:') ||
    source.retractedAt ||
    !source.facets.includes('cross-project') ||
    !source.facets.includes('engineering-principle') ||
    candidate.provenance.evidenceRefs.some((ref) => !source.provenance.evidenceRefs.includes(ref))
  ) {
    throw new Error(`REQUIREMENT_CANDIDATE_SOURCE_INVALID: ${memoryId}`);
  }
  return candidate;
}

export function requirementCandidateAuditRef(
  workspaceId: string,
  candidate: Pick<MemoryUnit, 'id' | 'revision'>,
): string {
  const scope = { schemaVersion: 1 as const, kind: 'workspace' as const, id: String(workspaceId).trim() };
  return `cognitive-requirement-candidate:${memoryAddressKey({ scope, id: candidate.id })}:r${candidate.revision}`;
}

function requirementByCandidateAuditRef(
  options: RequirementStoreOptions,
  candidateAuditRef: string,
): Requirement | undefined {
  return listRequirements(options, REQUIREMENT_LOOKUP_SCAN_LIMIT)
    .map((record) => record.value)
    .find((requirement) => requirement.auditRefs.includes(candidateAuditRef));
}

export function promoteRequirementCandidate(
  options: RequirementStoreOptions,
  input: Omit<CreateRequirementInput, 'auditRefs'> & {
    workspaceId: string;
    candidateMemoryId: string;
  },
): RequirementCandidatePromotionResult {
  const candidate = validatedRequirementCandidate(options, input.workspaceId, input.candidateMemoryId);
  const candidateAuditRef = requirementCandidateAuditRef(input.workspaceId, candidate);
  const prior = requirementByCandidateAuditRef(options, candidateAuditRef);
  if (prior && prior.requirementId !== String(input.requirementId ?? '').trim()) {
    return {
      decision: 'candidate_already_promoted',
      requirement: prior,
      created: false,
      candidateAuditRef,
      candidateMemoryId: candidate.id,
      workspaceId: input.workspaceId,
    };
  }

  try {
    const admission = admitRequirement(options, {
      ...input,
      auditRefs: [candidateAuditRef],
    });
    const requirement =
      admission.decision === 'reuse_existing' && !admission.requirement.auditRefs.includes(candidateAuditRef)
        ? bindRequirementCandidateAuditRef(options, admission.requirement.requirementId, candidateAuditRef)
        : admission.requirement;
    return {
      ...admission,
      requirement,
      candidateAuditRef,
      candidateMemoryId: candidate.id,
      workspaceId: input.workspaceId,
    };
  } catch (error) {
    if (!(error instanceof Error) || error.message !== 'REQUIREMENT_CANDIDATE_ALREADY_PROMOTED') throw error;
    const raced = requirementByCandidateAuditRef(options, candidateAuditRef);
    if (!raced) throw error;
    return {
      decision: 'candidate_already_promoted',
      requirement: raced,
      created: false,
      candidateAuditRef,
      candidateMemoryId: candidate.id,
      workspaceId: input.workspaceId,
    };
  }
}
