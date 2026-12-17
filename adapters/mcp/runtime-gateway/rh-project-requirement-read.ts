import type { CallToolResult } from '../../../packages/protocols/mcp/tool-contract';
import { SEMANTIC_SCOPE_KEY } from '../../../src/effects/controller-home';
import { summarizeAutopilotRun } from '../../../src/runtime/autopilot/read-model';
import { listAutopilotRunActivityEvents, readAutopilotRun } from '../../../src/runtime/autopilot/store';
import { buildFacadeResult } from '../../../src/runtime/control-plane/facade';
import { selectCrossProjectRequirementCandidates } from '../../../src/runtime/control-plane/facade/cross-project-requirement-dispatch';
import {
  isCurrentPlanContract,
  planSemanticView,
  readPlanContractStore,
} from '../../../src/runtime/control-plane/facade/plan-contract-store';
import { blockingRequirementIds } from '../../../src/runtime/control-plane/facade/requirement-authority';
import {
  listRequirementActivityEvents,
  listRequirementRevisionRecords,
  listRequirements,
  readRequirement,
  requirementSemanticView,
  resolveRequirementAncestry,
} from '../../../src/runtime/control-plane/persistence/requirement-store';
import type { MultiRepositoryMcpToolContext } from '../multi-repository';
import { result } from './result-adapter';
import {
  blockedFacadeResult,
  projectIdForRepository,
  projectScopeConflictResult,
  requirementInSelectedScope,
  requirementNotFoundResult,
  type RequirementRepositoryScope,
} from './rh-project-requirement-shared';

type RequirementSemanticRecord = ReturnType<typeof requirementSemanticView>;

function buildDeliverySelection(controllerHome: string, semantic: RequirementSemanticRecord) {
  if (!semantic.projectId) return undefined;
  try {
    const selection = selectCrossProjectRequirementCandidates({
      controllerHome,
      deliveryTarget: { projectId: semantic.projectId, requirementId: semantic.requirementId },
      limit: 10,
    });
    return {
      status: 'available' as const,
      scope: 'explicit_requirement_subtree' as const,
      counts: selection.counts,
      eligibleCount: selection.ready.length,
      nextCandidate: selection.ready[0] ?? null,
      grantsExecutionPermission: false,
    };
  } catch (error) {
    return {
      status: 'unavailable' as const,
      reason: error instanceof Error ? error.message.slice(0, 200) : 'DELIVERY_SELECTION_UNAVAILABLE',
      grantsExecutionPermission: false,
    };
  }
}

export function handleRequirementManifest(
  ctx: MultiRepositoryMcpToolContext,
  repository: RequirementRepositoryScope,
  args: Record<string, unknown>,
): CallToolResult {
  const requirementId = typeof args.requirement_id === 'string' ? args.requirement_id.trim() : '';
  const requestedProjectId = typeof args.project_id === 'string' ? args.project_id.trim() : '';
  const projectId = projectIdForRepository(ctx, repository);
  if (repository && requestedProjectId && requestedProjectId !== projectId) {
    return projectScopeConflictResult({
      requirementId,
      requestedProjectId,
      repositoryId: repository.repoId,
      selectedProjectId: projectId,
    });
  }
  const record = requirementInSelectedScope(ctx, repository, requirementId, requestedProjectId);
  if (!record) return requirementNotFoundResult(requirementId, repository, requestedProjectId);

  const semantic = requirementSemanticView(record.value);
  // The caller explicitly selects this Requirement. Do not infer that it is
  // the Project's current release or that readiness confers authorization.
  const deliverySelection = buildDeliverySelection(ctx.controllerHome, semantic);
  const currentPlans = readPlanContractStore({
    controllerHome: ctx.controllerHome,
    ...(semantic.repoId ? { repoId: semantic.repoId } : { scopeKey: SEMANTIC_SCOPE_KEY }),
  }).contracts.filter((plan) => plan.requirementId === semantic.requirementId && isCurrentPlanContract(plan));

  const plans = currentPlans
    .map((plan) => {
      const view = planSemanticView(plan);
      return {
        planId: view.planId,
        requirementId: semantic.requirementId,
        revision: view.revision,
        ...(view.parentPlanId ? { parentPlanId: view.parentPlanId } : {}),
        ...(view.supersededBy ? { supersededBy: view.supersededBy } : {}),
        updatedAt: view.updatedAt,
      };
    })
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.planId.localeCompare(right.planId));

  if (args.detail_level === 'detail') {
    const planId = typeof args.plan_id === 'string' ? args.plan_id.trim() : '';
    if (!planId) {
      return blockedFacadeResult('REQUIREMENT_MANIFEST_PLAN_ID_REQUIRED', {
        requirementId: semantic.requirementId,
        currentPlanIds: plans.map((plan) => plan.planId),
      });
    }
    const selectedPlan = currentPlans.find((plan) => plan.planId === planId);
    if (!selectedPlan) {
      return result(
        buildFacadeResult({
          status: 'not_found',
          summary: `Current Plan ${planId} was not found for Requirement ${semantic.requirementId}.`,
          data: {
            requirementId: semantic.requirementId,
            planId,
            currentPlanIds: plans.map((plan) => plan.planId),
          },
        }) as unknown as Record<string, unknown>,
        true,
      );
    }
    return result(
      buildFacadeResult({
        summary: `Requirement ${semantic.requirementId} and Plan ${planId} semantic snapshot retrieved atomically.`,
        data: {
          requirement: semantic,
          plan: planSemanticView(selectedPlan),
          plans,
          ...(deliverySelection ? { deliverySelection } : {}),
          bounded: true,
          authority: 'forge_requirement',
        },
      }) as unknown as Record<string, unknown>,
    );
  }

  return result(
    buildFacadeResult({
      summary: `Requirement ${semantic.requirementId} manifest retrieved at semantic revision ${semantic.revision} with ${plans.length} current Plan(s).`,
      data: {
        requirement: {
          requirementId: semantic.requirementId,
          revision: semantic.revision,
          ...(semantic.repoId ? { repoId: semantic.repoId } : {}),
          ...(semantic.projectId || projectId || requestedProjectId
            ? { projectId: semantic.projectId ?? projectId ?? requestedProjectId }
            : {}),
        },
        plans,
        ...(deliverySelection ? { deliverySelection } : {}),
        bounded: true,
        authority: 'forge_requirement',
        detailOperations: {
          requirement: 'requirement_get',
          plan: 'plan_get',
        },
      },
    }) as unknown as Record<string, unknown>,
  );
}

function buildRequirementDetailExtras(
  ctx: MultiRepositoryMcpToolContext,
  repository: RequirementRepositoryScope,
  requirementId: string,
  semantic: RequirementSemanticRecord,
): Record<string, unknown> {
  const runRepoId = semantic.repoId ?? repository?.repoId;
  const autopilotRun = runRepoId
    ? readAutopilotRun(ctx.controllerHome, runRepoId, semantic.requirementId)?.value
    : undefined;
  // The task owns no duplicate Plan relationship: Plan.requirementId is canonical.
  // A global Project-board read resolves the selected task's actual repository.
  const relatedPlans = readPlanContractStore({
    controllerHome: ctx.controllerHome,
    ...(semantic.repoId ? { repoId: semantic.repoId } : { scopeKey: SEMANTIC_SCOPE_KEY }),
  })
    .contracts.filter((plan) => plan.requirementId === semantic.requirementId)
    .map((plan) => {
      const view = planSemanticView(plan);
      return {
        planId: view.planId,
        requirementId: semantic.requirementId,
        ...(semantic.repoId ? { repoId: semantic.repoId } : {}),
        revision: view.revision,
        goal: view.goal.slice(0, 240),
        current: isCurrentPlanContract(plan),
        updatedAt: view.updatedAt,
        ...(view.parentPlanId ? { parentPlanId: view.parentPlanId } : {}),
        ...(view.supersededBy ? { supersededBy: view.supersededBy } : {}),
      };
    })
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.planId.localeCompare(right.planId));

  const revisionRecords = listRequirementRevisionRecords({ controllerHome: ctx.controllerHome }, requirementId, 21);
  const revisionHistory = revisionRecords.slice(0, 20);
  const activityEvents = listRequirementActivityEvents({ controllerHome: ctx.controllerHome }, requirementId, 21);
  const revisionByNumber = new Map(revisionRecords.map((revision) => [revision.revision, revision]));
  const activityHistory = activityEvents.slice(0, 20).map((event, index, events) => {
    const newerSemanticRevisions = events
      .slice(0, index)
      .filter((newer) => newer.action === 'requirement_semantic_revised').length;
    const semanticRevision = Math.max(1, semantic.revision - newerSemanticRevisions);
    const snapshot = semanticRevision === semantic.revision ? semantic : revisionByNumber.get(semanticRevision);
    return {
      eventId: event.eventId,
      revision: event.revision,
      semanticRevision,
      action: event.action,
      occurredAt: event.occurredAt,
      ...(snapshot
        ? {
            status: snapshot.status,
            priority: snapshot.priority,
            assignee: snapshot.assignee,
            title: snapshot.title,
            progressSummary: snapshot.progressSummary,
          }
        : {}),
    };
  });

  const autopilotRunActivityEvents =
    autopilotRun && runRepoId
      ? listAutopilotRunActivityEvents(ctx.controllerHome, runRepoId, semantic.requirementId, 21)
      : undefined;
  const autopilotRunSummary = autopilotRun
    ? {
        ...summarizeAutopilotRun(autopilotRun, semantic.revision),
        activityHistory: (autopilotRunActivityEvents ?? [])
          .slice(0, 20)
          .map(({ eventId, revision, action, occurredAt }) => ({
            eventId,
            revision,
            action,
            occurredAt,
          })),
        activityHistoryTruncated: (autopilotRunActivityEvents?.length ?? 0) > 20,
      }
    : null;

  const dependencyRequirements = semantic.dependsOnRequirementIds.map((dependencyId) => {
    const dependency = readRequirement({ controllerHome: ctx.controllerHome }, dependencyId)?.value;
    if (!dependency) return { requirementId: dependencyId, missing: true };
    const dependencySemantic = requirementSemanticView(dependency);
    return {
      requirementId: dependencySemantic.requirementId,
      title: dependencySemantic.title,
      status: dependencySemantic.status,
      revision: dependencySemantic.revision,
      ...(dependencySemantic.repoId ? { repoId: dependencySemantic.repoId } : {}),
      ...(dependencySemantic.priority ? { priority: dependencySemantic.priority } : {}),
      ...(dependencySemantic.assignee ? { assignee: dependencySemantic.assignee } : {}),
    };
  });

  // Reverse dependency navigation is a read-only projection over the same
  // canonical Requirement owner. Scan once, and only on selected-task detail.
  const dependentScan = listRequirements({ controllerHome: ctx.controllerHome }, 1_000);
  const dependentRecords = dependentScan
    .filter(({ value }) => (value.dependsOnRequirementIds ?? []).includes(semantic.requirementId))
    .map(({ value }) => requirementSemanticView(value))
    .sort(
      (left, right) =>
        right.updatedAt.localeCompare(left.updatedAt) || left.requirementId.localeCompare(right.requirementId),
    );
  const dependentRequirements = dependentRecords.slice(0, 20).map((dependent) => ({
    requirementId: dependent.requirementId,
    title: dependent.title.slice(0, 240),
    status: dependent.status,
    revision: dependent.revision,
    ...(dependent.repoId ? { repoId: dependent.repoId } : {}),
    ...(dependent.projectId ? { projectId: dependent.projectId } : {}),
    ...(dependent.priority ? { priority: dependent.priority } : {}),
    ...(dependent.assignee ? { assignee: dependent.assignee } : {}),
    blocksDependent: semantic.status !== 'done',
  }));
  const dependentRequirementsTruncated = dependentRecords.length > 20 || dependentScan.length >= 1_000;
  const dependentRequirementCount = dependentScan.length < 1_000 ? dependentRecords.length : undefined;

  return {
    revisionHistory,
    activityHistory,
    activityHistoryTruncated: activityEvents.length > 20,
    dependencyRequirements,
    dependentRequirements,
    dependentRequirementsTruncated,
    ...(dependentRequirementCount !== undefined ? { dependentRequirementCount } : {}),
    dependentDetailOperation: 'requirement_get',
    relatedPlans: relatedPlans.slice(0, 20),
    relatedPlanCount: relatedPlans.length,
    relatedPlansTruncated: relatedPlans.length > 20,
    planDetailOperation: 'plan_get',
    autopilotRun: autopilotRunSummary,
  };
}

export function handleRequirementGet(
  ctx: MultiRepositoryMcpToolContext,
  repository: RequirementRepositoryScope,
  args: Record<string, unknown>,
): CallToolResult {
  const requirementId = typeof args.requirement_id === 'string' ? args.requirement_id.trim() : '';
  const requestedProjectId = typeof args.project_id === 'string' ? args.project_id.trim() : '';
  const projectId = projectIdForRepository(ctx, repository);
  if (repository && requestedProjectId && requestedProjectId !== projectId) {
    return projectScopeConflictResult({
      requirementId,
      requestedProjectId,
      repositoryId: repository.repoId,
      selectedProjectId: projectId,
    });
  }
  const record = requirementInSelectedScope(ctx, repository, requirementId, requestedProjectId);
  if (!record) return requirementNotFoundResult(requirementId, repository, requestedProjectId);

  const semantic = requirementSemanticView(record.value);
  const blockingDependencies = blockingRequirementIds(
    { controllerHome: ctx.controllerHome },
    semantic.dependsOnRequirementIds,
  );
  const ancestry = resolveRequirementAncestry({ controllerHome: ctx.controllerHome }, semantic.requirementId);
  const detailExtras =
    args.detail_level === 'detail' ? buildRequirementDetailExtras(ctx, repository, requirementId, semantic) : {};

  return result(
    buildFacadeResult({
      summary: `Requirement ${semantic.requirementId} retrieved at semantic revision ${semantic.revision}.`,
      data: {
        progressAuthority: 'forge_requirement',
        requirement: {
          ...semantic,
          blockingDependencyIds: blockingDependencies,
          ...(projectId || requestedProjectId ? { projectId: projectId ?? requestedProjectId } : {}),
        },
        ...(ancestry ? { ancestry } : {}),
        ...detailExtras,
        progress: {
          source: 'requirement',
          summary: semantic.progressSummary,
          remainingWork: semantic.remainingWork,
          acceptedEvidenceRefs: semantic.acceptedEvidenceRefs,
        },
      },
      detailLevel: args.detail_level === 'detail' ? 'detail' : 'summary',
    }) as unknown as Record<string, unknown>,
  );
}
