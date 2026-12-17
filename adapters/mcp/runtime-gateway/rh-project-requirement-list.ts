import type { CallToolResult } from '../../../packages/protocols/mcp/tool-contract';
import { readForgeInstanceIdentity } from '../../../packages/kernel/identity/api/index';
import { listAutopilotRunSummaries } from '../../../src/runtime/autopilot/read-model';
import { buildFacadeResult } from '../../../src/runtime/control-plane/facade';
import {
  blockingRequirementIds,
  listRequirementsForProject,
  listRequirementsForRepository,
} from '../../../src/runtime/control-plane/facade/requirement-authority';
import {
  listRequirements,
  requirementSemanticView,
  REQUIREMENT_PRIORITIES,
  REQUIREMENT_STATES,
} from '../../../src/runtime/control-plane/persistence/requirement-store';
import {
  listAllProjectIdentities,
  listProjectPlacements,
} from '../../../src/runtime/control-plane/workspace/workspace-store';
import type { MultiRepositoryMcpToolContext } from '../multi-repository';
import { result } from './result-adapter';
import {
  blockedFacadeResult,
  projectIdForRepository,
  projectScopeConflictResult,
  type RequirementRepositoryScope,
} from './rh-project-requirement-shared';

interface RequirementListFilters {
  limit: number;
  offset: number;
  requestedProjectId: string;
  statusFilter: string;
  priorityFilter: string;
  assigneeFilter: string;
  assignmentFilter: string;
  searchQuery: string;
  dependencyFilter: string;
  sortBy: string;
  sortOrder: string;
}

type RequirementSemanticRecord = ReturnType<typeof requirementSemanticView>;

const VALID_SORT_FIELDS = new Set(['updated_at', 'created_at', 'priority', 'status', 'title', 'assignee']);
const PRIORITY_RANK = new Map(REQUIREMENT_PRIORITIES.map((value, index) => [value, index]));
const STATUS_RANK = new Map(REQUIREMENT_STATES.map((value, index) => [value, index]));

function parseRequirementListFilters(
  args: Record<string, unknown>,
): { ok: true; filters: RequirementListFilters } | { ok: false; response: CallToolResult } {
  const limit = Math.max(1, Math.min(Math.trunc(typeof args.limit === 'number' ? args.limit : 20), 100));
  const offset = Math.max(
    0,
    Math.min(Math.trunc(typeof args.offset === 'number' && Number.isFinite(args.offset) ? args.offset : 0), 100_000),
  );
  const requestedProjectId = typeof args.project_id === 'string' ? args.project_id.trim() : '';
  const statusFilter = typeof args.requirement_status === 'string' ? args.requirement_status.trim() : '';
  if (statusFilter && !(REQUIREMENT_STATES as readonly string[]).includes(statusFilter)) {
    return { ok: false, response: blockedFacadeResult('REQUIREMENT_STATUS_FILTER_INVALID.', { statusFilter }) };
  }
  const priorityFilter = typeof args.requirement_priority === 'string' ? args.requirement_priority.trim() : '';
  if (priorityFilter && !(REQUIREMENT_PRIORITIES as readonly string[]).includes(priorityFilter)) {
    return { ok: false, response: blockedFacadeResult('REQUIREMENT_PRIORITY_FILTER_INVALID.', { priorityFilter }) };
  }
  const assigneeFilter = typeof args.requirement_assignee === 'string' ? args.requirement_assignee.trim() : '';
  const assignmentFilter = typeof args.assignment_filter === 'string' ? args.assignment_filter.trim() : '';
  if (assignmentFilter && assignmentFilter !== 'assigned' && assignmentFilter !== 'unassigned') {
    return {
      ok: false,
      response: blockedFacadeResult('REQUIREMENT_ASSIGNMENT_FILTER_INVALID.', { assignmentFilter }),
    };
  }
  if (assignmentFilter === 'unassigned' && assigneeFilter) {
    return {
      ok: false,
      response: blockedFacadeResult('REQUIREMENT_ASSIGNMENT_FILTER_CONFLICT.', { assignmentFilter, assigneeFilter }),
    };
  }
  const dependencyFilter = typeof args.dependency_filter === 'string' ? args.dependency_filter : '';
  if (dependencyFilter && dependencyFilter !== 'blocked' && dependencyFilter !== 'unblocked') {
    return {
      ok: false,
      response: blockedFacadeResult('REQUIREMENT_DEPENDENCY_FILTER_INVALID.', { dependencyFilter }),
    };
  }
  const sortBy = typeof args.sort_by === 'string' ? args.sort_by : 'updated_at';
  const sortOrder = typeof args.sort_order === 'string' ? args.sort_order : 'desc';
  if (!VALID_SORT_FIELDS.has(sortBy) || (sortOrder !== 'asc' && sortOrder !== 'desc')) {
    return { ok: false, response: blockedFacadeResult('REQUIREMENT_SORT_INVALID.', { sortBy, sortOrder }) };
  }
  return {
    ok: true,
    filters: {
      limit,
      offset,
      requestedProjectId,
      statusFilter,
      priorityFilter,
      assigneeFilter,
      assignmentFilter,
      searchQuery: typeof args.search_query === 'string' ? args.search_query.trim() : '',
      dependencyFilter,
      sortBy,
      sortOrder,
    },
  };
}

function loadScopedRequirementRecords(
  ctx: MultiRepositoryMcpToolContext,
  repository: RequirementRepositoryScope,
  requestedProjectId: string,
) {
  if (repository && requestedProjectId) {
    const repositoryTaskIds = new Set(
      listRequirementsForRepository({ controllerHome: ctx.controllerHome }, repository.repoId, 1000).map(
        ({ value }) => value.requirementId,
      ),
    );
    return {
      records: listRequirementsForProject({ controllerHome: ctx.controllerHome }, requestedProjectId, 1000).filter(
        ({ value }) => repositoryTaskIds.has(value.requirementId),
      ),
    };
  }
  if (repository) {
    return { records: listRequirementsForRepository({ controllerHome: ctx.controllerHome }, repository.repoId, 1000) };
  }
  if (requestedProjectId) {
    const projects = listAllProjectIdentities(ctx.controllerHome);
    if (projects.length >= 1000) throw new Error('PROJECT_IDENTITY_LOOKUP_LIMIT');
    const matches = projects.filter(({ value }) => value.projectId === requestedProjectId);
    if (matches.length > 1) throw new Error(`PROJECT_IDENTITY_AMBIGUOUS: ${requestedProjectId}`);
    if (!matches.length) {
      return {
        notFoundResponse: result(
          buildFacadeResult({
            status: 'not_found',
            summary: `Project ${requestedProjectId} not found.`,
            data: { projectId: requestedProjectId },
          }) as unknown as Record<string, unknown>,
          true,
        ),
      };
    }
    return { records: listRequirementsForProject({ controllerHome: ctx.controllerHome }, requestedProjectId, 1000) };
  }
  return { records: listRequirements({ controllerHome: ctx.controllerHome }, 1000) };
}

function compareRequirements(
  left: RequirementSemanticRecord,
  right: RequirementSemanticRecord,
  sortBy: string,
  direction: number,
): number {
  let compared = 0;
  if (sortBy === 'updated_at') compared = left.updatedAt.localeCompare(right.updatedAt);
  else if (sortBy === 'created_at') compared = left.createdAt.localeCompare(right.createdAt);
  else if (sortBy === 'priority')
    compared =
      (left.priority ? (PRIORITY_RANK.get(left.priority) ?? -1) : -1) -
      (right.priority ? (PRIORITY_RANK.get(right.priority) ?? -1) : -1);
  else if (sortBy === 'status') compared = (STATUS_RANK.get(left.status) ?? -1) - (STATUS_RANK.get(right.status) ?? -1);
  else if (sortBy === 'assignee') compared = (left.assignee ?? '').localeCompare(right.assignee ?? '');
  else compared = left.title.localeCompare(right.title);
  return compared === 0 ? left.requirementId.localeCompare(right.requirementId) : compared * direction;
}

function buildGlobalPlacementsIndex(controllerHome: string): Map<string, Set<string>> {
  const placementsByRepo = new Map<string, Set<string>>();
  const instance = readForgeInstanceIdentity(controllerHome);
  if (!instance) return placementsByRepo;
  const placements = listProjectPlacements(controllerHome, instance.instanceId);
  if (placements.length >= 1000) throw new Error('PROJECT_PLACEMENT_LOOKUP_LIMIT');
  for (const { value } of placements) {
    const ids = placementsByRepo.get(value.repositoryId) ?? new Set<string>();
    ids.add(value.projectId);
    placementsByRepo.set(value.repositoryId, ids);
  }
  return placementsByRepo;
}

function resolveProjectAssociation(
  semantic: RequirementSemanticRecord,
  legacyProjectId: string | undefined,
  candidates: Set<string> | undefined,
): string {
  if (semantic.projectId) return 'explicit';
  if (legacyProjectId) return 'repository_placement';
  if (candidates && candidates.size > 1) return 'ambiguous';
  if (semantic.repoId) return 'unresolved_repository';
  return 'unassigned';
}

export function handleRequirementList(
  ctx: MultiRepositoryMcpToolContext,
  repository: RequirementRepositoryScope,
  args: Record<string, unknown>,
): CallToolResult {
  const requestedProjectId = typeof args.project_id === 'string' ? args.project_id.trim() : '';
  const projectId = projectIdForRepository(ctx, repository);
  if (repository && requestedProjectId && requestedProjectId !== projectId) {
    return projectScopeConflictResult({
      requestedProjectId,
      repositoryId: repository.repoId,
      selectedProjectId: projectId,
    });
  }

  const scoped = loadScopedRequirementRecords(ctx, repository, requestedProjectId);
  if (scoped.notFoundResponse) return scoped.notFoundResponse;
  const records = scoped.records;
  if (records.length >= 1000) throw new Error('REQUIREMENT_LIST_LOOKUP_LIMIT');

  const parsed = parseRequirementListFilters(args);
  if (!parsed.ok) return parsed.response;
  const filters = parsed.filters;

  const requirementLookupCache = new Map<string, (typeof records)[number]['value'] | undefined>(
    records.map((record) => [record.value.requirementId, record.value]),
  );
  const blockers = (dependencyIds: readonly string[]) =>
    blockingRequirementIds({ controllerHome: ctx.controllerHome }, dependencyIds, requirementLookupCache);

  const normalizedSearchQuery = filters.searchQuery.toLowerCase();
  const direction = filters.sortOrder === 'asc' ? 1 : -1;
  const filtered = records
    .map((record) => requirementSemanticView(record.value))
    .filter((semantic) => {
      if (filters.statusFilter && semantic.status !== filters.statusFilter) return false;
      if (filters.priorityFilter && semantic.priority !== filters.priorityFilter) return false;
      if (filters.assigneeFilter && semantic.assignee !== filters.assigneeFilter) return false;
      if (filters.assignmentFilter && Boolean(semantic.assignee) !== (filters.assignmentFilter === 'assigned'))
        return false;
      if (
        filters.dependencyFilter &&
        blockers(semantic.dependsOnRequirementIds).length > 0 !== (filters.dependencyFilter === 'blocked')
      ) {
        return false;
      }
      if (!normalizedSearchQuery) return true;
      return [
        semantic.requirementId,
        semantic.title,
        semantic.outcomeStatement,
        semantic.projectId ?? '',
        ...semantic.legacyAliases,
      ].some((value) => value.toLowerCase().includes(normalizedSearchQuery));
    })
    .sort((left, right) => compareRequirements(left, right, filters.sortBy, direction));

  const totalCount = filtered.length;
  const page = filtered.slice(filters.offset, filters.offset + filters.limit);
  const autopilotRuns = listAutopilotRunSummaries(
    ctx.controllerHome,
    page.map((semantic) => ({
      ...semantic,
      repoId: semantic.repoId ?? repository?.repoId,
    })),
  );
  // Preserve explicit membership. For the global read only, project legacy
  // repository placements when they identify exactly one Project. This is a
  // read-only hint, not a task mutation, authorization or dispatch binding.
  const globalPlacements =
    !repository && !requestedProjectId ? buildGlobalPlacementsIndex(ctx.controllerHome) : undefined;

  const requirements = page.map((semantic) => {
    const candidates = semantic.repoId ? globalPlacements?.get(semantic.repoId) : undefined;
    const legacyProjectId = candidates?.size === 1 ? [...candidates][0] : undefined;
    const effectiveProjectId = semantic.projectId ?? projectId ?? (requestedProjectId || legacyProjectId);
    return {
      requirementId: semantic.requirementId,
      revision: semantic.revision,
      ...(semantic.repoId ? { repoId: semantic.repoId } : {}),
      ...(semantic.parentRequirementId ? { parentRequirementId: semantic.parentRequirementId } : {}),
      ...(semantic.rootRequirementId ? { rootRequirementId: semantic.rootRequirementId } : {}),
      title: semantic.title.slice(0, 240),
      outcomeStatement: semantic.outcomeStatement.slice(0, 500),
      state: semantic.state,
      status: semantic.status,
      ...(semantic.priority ? { priority: semantic.priority } : {}),
      ...(semantic.assignee ? { assignee: semantic.assignee } : {}),
      progressSummary: semantic.progressSummary.slice(0, 500),
      remainingWorkCount: semantic.remainingWork.length,
      acceptedEvidenceCount: semantic.acceptedEvidenceRefs.length,
      dependencyCount: semantic.dependsOnRequirementIds.length,
      blockingDependencyIds: blockers(semantic.dependsOnRequirementIds),
      autopilotRun: autopilotRuns.get(semantic.requirementId) ?? null,
      legacyAliases: semantic.legacyAliases,
      ...(effectiveProjectId ? { projectId: effectiveProjectId } : {}),
      ...(globalPlacements
        ? { projectAssociation: resolveProjectAssociation(semantic, legacyProjectId, candidates) }
        : {}),
      createdAt: semantic.createdAt,
      updatedAt: semantic.updatedAt,
    };
  });

  return result(
    buildFacadeResult({
      summary: `${totalCount} canonical Requirement(s) match the selected Project and filters; returning ${requirements.length} from offset ${filters.offset}.`,
      data: {
        requirements,
        bounded: true,
        limit: filters.limit,
        offset: filters.offset,
        totalCount,
        hasMore: filters.offset + requirements.length < totalCount,
        requirementsTruncated: filters.offset + requirements.length < totalCount,
        sortBy: filters.sortBy,
        sortOrder: filters.sortOrder,
        filters: {
          ...(requestedProjectId ? { projectId: requestedProjectId } : {}),
          ...(filters.statusFilter ? { status: filters.statusFilter } : {}),
          ...(filters.priorityFilter ? { priority: filters.priorityFilter } : {}),
          ...(filters.assigneeFilter ? { assignee: filters.assigneeFilter } : {}),
          ...(filters.assignmentFilter ? { assignment: filters.assignmentFilter } : {}),
          ...(filters.dependencyFilter ? { dependency: filters.dependencyFilter } : {}),
          ...(filters.searchQuery ? { searchQuery: filters.searchQuery } : {}),
        },
        authority: 'forge_requirement',
        progressAuthority: 'forge_requirement',
        detailOperation: 'requirement_get',
      },
    }) as unknown as Record<string, unknown>,
  );
}
