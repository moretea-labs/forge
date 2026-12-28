import type { CallToolResult } from '../../../packages/protocols/mcp/tool-contract';
import { readForgeInstanceIdentity } from '../../../packages/kernel/identity/api/index';
import { buildFacadeResult } from '../../../src/runtime/control-plane/facade';
import {
  admitRequirement,
  promoteRequirementCandidate,
} from '../../../src/runtime/control-plane/facade/requirement-authority';
import {
  readRequirement,
  requirementSemanticView,
  reviseRequirementSemantic,
  type RequirementOrigin,
  type RequirementPriority,
  type RequirementState,
  type RequirementTriageStage,
  type RequirementVerificationState,
} from '../../../src/runtime/control-plane/persistence/requirement-store';
import {
  listProjectPlacements,
  resolveProjectForRepositoryPlacement,
} from '../../../src/runtime/control-plane/workspace/workspace-store';
import type { MultiRepositoryMcpToolContext } from '../multi-repository';
import { result } from './result-adapter';
import {
  acceptanceCriteriaWarnings,
  blockedFacadeResult,
  projectIdForRepository,
  projectScopeConflictResult,
  requirementInSelectedScope,
  type RequirementRepositoryScope,
} from './rh-project-requirement-shared';

function hasSemanticRevisionField(args: Record<string, unknown>): boolean {
  return (
    typeof args.requirement_title === 'string' ||
    typeof args.requirement_outcome === 'string' ||
    Array.isArray(args.requirement_acceptance_criteria) ||
    Array.isArray(args.requirement_delivery_references) ||
    typeof args.requirement_progress_summary === 'string' ||
    Array.isArray(args.requirement_remaining_work) ||
    typeof args.requirement_reconcile_required === 'boolean' ||
    Array.isArray(args.requirement_accepted_evidence_refs) ||
    Array.isArray(args.requirement_dependencies) ||
    Array.isArray(args.requirement_legacy_aliases) ||
    typeof args.requirement_priority === 'string' ||
    typeof args.requirement_origin === 'string' ||
    typeof args.requirement_triage_stage === 'string' ||
    typeof args.requirement_journey_tag === 'string' ||
    args.requirement_journey_tag === null ||
    typeof args.requirement_verification_state === 'string' ||
    typeof args.requirement_deferred_until === 'string' ||
    args.requirement_deferred_until === null ||
    typeof args.requirement_defer_reason === 'string' ||
    args.requirement_defer_reason === null ||
    typeof args.requirement_assignee === 'string' ||
    typeof args.requirement_status === 'string' ||
    typeof args.requirement_parent_id === 'string' ||
    args.requirement_parent_id === null ||
    args.requirement_is_project_root === true ||
    args.requirement_is_root === true ||
    args.requirement_state === 'open' ||
    args.requirement_state === 'completed' ||
    args.requirement_state === 'cancelled'
  );
}

function buildRevisionPayload(
  args: Record<string, unknown>,
  expectedRevision: number,
  repository: RequirementRepositoryScope,
) {
  return {
    expectedRevision,
    ...(repository?.repoId ? { repoId: repository.repoId } : {}),
    ...(typeof args.requirement_title === 'string' ? { title: args.requirement_title } : {}),
    ...(typeof args.requirement_outcome === 'string' ? { outcomeStatement: args.requirement_outcome } : {}),
    ...(Array.isArray(args.requirement_acceptance_criteria)
      ? { acceptanceCriteria: args.requirement_acceptance_criteria.map(String) }
      : {}),
    ...(Array.isArray(args.requirement_delivery_references)
      ? { requiredDeliveryReferences: args.requirement_delivery_references.map(String) }
      : {}),
    ...(typeof args.requirement_progress_summary === 'string'
      ? { progressSummary: args.requirement_progress_summary }
      : {}),
    ...(Array.isArray(args.requirement_remaining_work)
      ? { remainingWork: args.requirement_remaining_work.map(String) }
      : {}),
    ...(typeof args.requirement_reconcile_required === 'boolean'
      ? { reconcileRequired: args.requirement_reconcile_required }
      : {}),
    ...(Array.isArray(args.requirement_accepted_evidence_refs)
      ? { acceptedEvidenceRefs: args.requirement_accepted_evidence_refs.map(String) }
      : {}),
    ...(Array.isArray(args.requirement_dependencies)
      ? { dependsOnRequirementIds: args.requirement_dependencies.map(String) }
      : {}),
    ...(Array.isArray(args.requirement_legacy_aliases)
      ? { legacyAliases: args.requirement_legacy_aliases.map(String) }
      : {}),
    ...(typeof args.requirement_priority === 'string'
      ? { priority: args.requirement_priority as RequirementPriority }
      : {}),
    ...(typeof args.requirement_origin === 'string' ? { origin: args.requirement_origin as RequirementOrigin } : {}),
    ...(typeof args.requirement_triage_stage === 'string'
      ? { triageStage: args.requirement_triage_stage as RequirementTriageStage }
      : {}),
    ...(typeof args.requirement_journey_tag === 'string' || args.requirement_journey_tag === null
      ? { journeyTag: args.requirement_journey_tag }
      : {}),
    ...(typeof args.requirement_verification_state === 'string'
      ? { verificationState: args.requirement_verification_state as RequirementVerificationState }
      : {}),
    ...(typeof args.requirement_deferred_until === 'string' || args.requirement_deferred_until === null
      ? { deferredUntil: args.requirement_deferred_until }
      : {}),
    ...(typeof args.requirement_defer_reason === 'string' || args.requirement_defer_reason === null
      ? { deferReason: args.requirement_defer_reason }
      : {}),
    ...(typeof args.requirement_assignee === 'string' ? { assignee: args.requirement_assignee } : {}),
    ...(typeof args.requirement_status === 'string' ? { status: args.requirement_status as RequirementState } : {}),
    ...(typeof args.requirement_parent_id === 'string' || args.requirement_parent_id === null
      ? { parentRequirementId: args.requirement_parent_id }
      : {}),
    ...(args.requirement_allow_reparent === true ? { allowReparent: true } : {}),
    ...(args.requirement_is_project_root === true ? { isProjectRoot: true } : {}),
    ...(args.requirement_is_root === true ? { isRoot: true } : {}),
    ...(args.requirement_state === 'open' ||
    args.requirement_state === 'completed' ||
    args.requirement_state === 'cancelled'
      ? { state: args.requirement_state as 'open' | 'completed' | 'cancelled' }
      : {}),
  };
}

export function handleRequirementRevise(
  ctx: MultiRepositoryMcpToolContext,
  repository: RequirementRepositoryScope,
  args: Record<string, unknown>,
): CallToolResult {
  const requirementId = typeof args.requirement_id === 'string' ? args.requirement_id.trim() : '';
  const expectedRevision = Number(args.expected_revision);
  const requestedProjectId = typeof args.project_id === 'string' ? args.project_id.trim() : '';
  const selectedProjectId = projectIdForRepository(ctx, repository);
  if (repository && requestedProjectId && requestedProjectId !== selectedProjectId) {
    return projectScopeConflictResult({
      requirementId,
      requestedProjectId,
      repositoryId: repository.repoId,
      selectedProjectId,
    });
  }
  if (requestedProjectId && !requirementInSelectedScope(ctx, repository, requirementId, requestedProjectId)) {
    return blockedFacadeResult(`REQUIREMENT_NOT_IN_PROJECT:${requirementId}:${requestedProjectId}`, {
      requirementId,
      projectId: requestedProjectId,
      expectedRevision,
    });
  }
  if (!hasSemanticRevisionField(args)) {
    return blockedFacadeResult('REQUIREMENT_REVISION_EMPTY. Supply at least one semantic field.', {
      requirementId,
      expectedRevision,
    });
  }

  try {
    const revised = reviseRequirementSemantic(
      { controllerHome: ctx.controllerHome },
      requirementId,
      buildRevisionPayload(args, expectedRevision, repository),
    );
    const semantic = requirementSemanticView(revised);
    const projectId = projectIdForRepository(ctx, repository);
    const warnings = acceptanceCriteriaWarnings(semantic);
    return result(
      buildFacadeResult({
        summary: `Requirement ${semantic.requirementId} revised atomically to semantic revision ${semantic.revision}.`,
        data: {
          requirement: {
            ...semantic,
            ...(projectId || requestedProjectId ? { projectId: projectId ?? requestedProjectId } : {}),
          },
          expectedRevision,
          semanticRevision: semantic.revision,
        },
        ...(warnings.length > 0 ? { warnings } : {}),
      }) as unknown as Record<string, unknown>,
    );
  } catch (error) {
    const current = requirementId
      ? readRequirement({ controllerHome: ctx.controllerHome }, requirementId)?.value
      : undefined;
    return blockedFacadeResult(error instanceof Error ? error.message : String(error), {
      requirementId,
      expectedRevision,
      ...(current ? { currentRequirement: requirementSemanticView(current) } : {}),
    });
  }
}

function resolvePlacedRepositoryId(
  ctx: MultiRepositoryMcpToolContext,
  repository: RequirementRepositoryScope,
  requestedProjectId: string,
): string | undefined {
  if (repository?.repoId) return repository.repoId;
  if (!requestedProjectId) return undefined;
  const instance = readForgeInstanceIdentity(ctx.controllerHome);
  if (!instance) return undefined;
  const placements = listProjectPlacements(ctx.controllerHome, instance.instanceId);
  if (placements.length >= 1000) throw new Error('PROJECT_PLACEMENT_LOOKUP_LIMIT');
  const matches = placements.filter(({ value }) => value.projectId === requestedProjectId);
  if (matches.length > 1) throw new Error(`PROJECT_PLACEMENT_AMBIGUOUS:${requestedProjectId}`);
  return matches[0]?.value.repositoryId;
}

function admissionSummary(
  operation: 'requirement_create' | 'requirement_promote_candidate',
  decision: string,
  requirementId: string,
): string {
  if (decision === 'created') {
    return operation === 'requirement_promote_candidate'
      ? `Requirement ${requirementId} created from an explicit Cognitive candidate promotion. Requirement authority does not imply a Plan; Controller chooses the next action.`
      : `Requirement ${requirementId} created. Requirement authority does not imply a Plan; Controller chooses the next action.`;
  }
  if (decision === 'candidate_already_promoted') {
    return `REQUIREMENT_CANDIDATE_ALREADY_PROMOTED: ${requirementId}. Existing Requirement authority was reused; no duplicate Requirement was created.`;
  }
  return `REQUIREMENT_AUTHORITY_REUSED: ${requirementId}. Existing status, priority and assignee were preserved; use requirement_revise to change them. Requirement authority does not imply a Plan; Controller chooses the next action.`;
}

export function handleRequirementCreateOrPromote(
  operation: 'requirement_create' | 'requirement_promote_candidate',
  ctx: MultiRepositoryMcpToolContext,
  repository: RequirementRepositoryScope,
  args: Record<string, unknown>,
): CallToolResult {
  const requirementId = typeof args.requirement_id === 'string' ? args.requirement_id : '';
  const title = typeof args.requirement_title === 'string' ? args.requirement_title : '';
  const outcomeStatement = typeof args.requirement_outcome === 'string' ? args.requirement_outcome : '';
  if (!requirementId.trim() || !title.trim() || !outcomeStatement.trim()) {
    return blockedFacadeResult(
      'REQUIREMENT_CREATE_INPUT_REQUIRED: requirement_id, requirement_title, and requirement_outcome are required.',
      { requirementCreated: false },
    );
  }

  try {
    const requestedProjectId = typeof args.project_id === 'string' ? args.project_id.trim() : '';
    const selectedProjectId = projectIdForRepository(ctx, repository);
    if (repository && requestedProjectId && requestedProjectId !== selectedProjectId) {
      throw new Error(`REQUIREMENT_PROJECT_SCOPE_CONFLICT:${requestedProjectId}`);
    }
    const placedRepositoryId = resolvePlacedRepositoryId(ctx, repository, requestedProjectId);
    const requirementInput = {
      requirementId,
      ...(placedRepositoryId ? { repoId: placedRepositoryId } : {}),
      ...(!placedRepositoryId && requestedProjectId ? { projectId: requestedProjectId } : {}),
      title,
      outcomeStatement,
      acceptanceCriteria: Array.isArray(args.requirement_acceptance_criteria)
        ? args.requirement_acceptance_criteria.map(String)
        : [],
      requiredDeliveryReferences: Array.isArray(args.requirement_delivery_references)
        ? args.requirement_delivery_references.map(String)
        : [],
      ...(typeof args.requirement_priority === 'string'
        ? { priority: args.requirement_priority as RequirementPriority }
        : {}),
      ...(typeof args.requirement_origin === 'string' ? { origin: args.requirement_origin as RequirementOrigin } : {}),
      ...(typeof args.requirement_triage_stage === 'string'
        ? { triageStage: args.requirement_triage_stage as RequirementTriageStage }
        : {}),
      ...(typeof args.requirement_journey_tag === 'string' ? { journeyTag: args.requirement_journey_tag } : {}),
      ...(typeof args.requirement_verification_state === 'string'
        ? { verificationState: args.requirement_verification_state as RequirementVerificationState }
        : {}),
      ...(typeof args.requirement_deferred_until === 'string'
        ? { deferredUntil: args.requirement_deferred_until }
        : {}),
      ...(typeof args.requirement_defer_reason === 'string' ? { deferReason: args.requirement_defer_reason } : {}),
      ...(typeof args.requirement_assignee === 'string' ? { assignee: args.requirement_assignee } : {}),
      ...(typeof args.requirement_status === 'string' ? { status: args.requirement_status as RequirementState } : {}),
      legacyAliases: Array.isArray(args.requirement_legacy_aliases) ? args.requirement_legacy_aliases.map(String) : [],
      dependsOnRequirementIds: Array.isArray(args.requirement_dependencies)
        ? args.requirement_dependencies.map(String)
        : [],
      ...(typeof args.requirement_parent_id === 'string' ? { parentRequirementId: args.requirement_parent_id } : {}),
      ...(args.requirement_is_project_root === true ? { isProjectRoot: true } : {}),
      ...(args.requirement_is_root === true ? { isRoot: true } : {}),
    };

    const admission =
      operation === 'requirement_promote_candidate'
        ? (() => {
            if (!repository) throw new Error('REQUIREMENT_CANDIDATE_REPOSITORY_PLACEMENT_REQUIRED');
            const candidateMemoryId =
              typeof args.requirement_candidate_id === 'string' ? args.requirement_candidate_id.trim() : '';
            if (!candidateMemoryId) throw new Error('REQUIREMENT_CANDIDATE_ID_REQUIRED');
            const instance = readForgeInstanceIdentity(ctx.controllerHome);
            if (!instance) throw new Error('REQUIREMENT_CANDIDATE_FORGE_INSTANCE_REQUIRED');
            const project = resolveProjectForRepositoryPlacement({
              controllerHome: ctx.controllerHome,
              forgeInstanceId: instance.instanceId,
              repositoryId: repository.repoId,
              checkoutId: repository.activeCheckoutId,
            });
            if (!project) throw new Error('REQUIREMENT_CANDIDATE_PROJECT_BINDING_REQUIRED');
            return promoteRequirementCandidate(
              { controllerHome: ctx.controllerHome },
              { ...requirementInput, workspaceId: project.workspaceId, candidateMemoryId },
            );
          })()
        : admitRequirement({ controllerHome: ctx.controllerHome }, requirementInput);

    if (admission.decision === 'existing_conflict') {
      return result(
        buildFacadeResult({
          status: 'blocked',
          summary: `REQUIREMENT_ALREADY_EXISTS_CONFLICT: ${admission.requirement.requirementId}. Existing Requirement authority was not changed.`,
          data: {
            requirement: requirementSemanticView(admission.requirement),
            requirementCreated: false,
            admissionDecision: admission.decision,
          },
          suggestedNextActions: [],
        }) as unknown as Record<string, unknown>,
        true,
      );
    }

    const projectId = selectedProjectId ?? requestedProjectId;
    const semantic = requirementSemanticView(admission.requirement);
    const warnings = acceptanceCriteriaWarnings(semantic);
    return result(
      buildFacadeResult({
        summary: admissionSummary(operation, admission.decision, admission.requirement.requirementId),
        data: {
          requirement: { ...semantic, ...(projectId ? { projectId } : {}) },
          requirementCreated: admission.created,
          admissionDecision: admission.decision,
          ...('candidateAuditRef' in admission
            ? {
                requirementCandidatePromoted: true,
                candidateAuditRef: admission.candidateAuditRef,
                candidateMemoryId: admission.candidateMemoryId,
                workspaceId: admission.workspaceId,
              }
            : {}),
        },
        ...(warnings.length > 0 ? { warnings } : {}),
        suggestedNextActions: [],
      }) as unknown as Record<string, unknown>,
    );
  } catch (error) {
    return blockedFacadeResult(error instanceof Error ? error.message : String(error), {
      requirementCreated: false,
    });
  }
}
