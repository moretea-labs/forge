import type { CallToolResult } from '../../../packages/protocols/mcp/tool-contract';
import type { MultiRepositoryMcpToolContext } from '../multi-repository';
import { ensureForgeInstanceIdentity, readForgeInstanceIdentity } from '../../../packages/kernel/identity/api/index';
import type {
  ProjectIdentity,
  ProjectKnowledgeLink,
  ProjectPlacement,
} from '../../../packages/kernel/identity/api/index';
import {
  normalizeRemoteUrl,
  portableProjectSourceFingerprint,
  stablePortableProjectId,
} from '../../../src/core/repository/identity';
import { buildFacadeResult } from '../../../src/runtime/control-plane/facade';
import {
  blockingRequirementIds,
  listRequirementsForProject,
  type ProjectRequirementLookupSnapshot,
} from '../../../src/runtime/control-plane/facade/requirement-authority';
import { readPlanContractStore } from '../../../src/runtime/control-plane/facade/plan-contract-store';
import { listAutopilotRunSummaries } from '../../../src/runtime/autopilot/read-model';
import { SEMANTIC_SCOPE_KEY } from '../../../src/effects/controller-home';
import {
  bindRequirementProjectPlacement,
  bindRequirementRepositoryPlacement,
  listRequirements,
  readRequirement,
  requirementSemanticView,
  REQUIREMENT_STATES,
  type Requirement,
  type RequirementState,
} from '../../../src/runtime/control-plane/persistence/requirement-store';
import {
  createProjectIdentity,
  DEFAULT_PERSONAL_WORKSPACE_ID,
  ensureProjectWorkspaceBinding,
  listAllProjectIdentities,
  listProjectIdentities,
  listProjectPlacements,
  listProjectRevisionRecords,
  readProjectIdentity,
  readWorkspaceIdentity,
  writeProjectIdentity,
} from '../../../src/runtime/control-plane/workspace/workspace-store';
import { resolveProjectIntent } from '../../../src/runtime/control-plane/workspace/project-intelligence';
import {
  publishProjectBroadcast,
  queryProjectBroadcasts,
  recordProjectBroadcastConsumption,
  supersedeProjectBroadcast,
  type ProjectBroadcastAudience,
  type ProjectBroadcastConsumptionAction,
  type ProjectBroadcastEpistemicKind,
  type ProjectBroadcastSeverity,
  type ProjectBroadcastType,
} from '../../../src/runtime/control-plane/project-broadcast';
import { listExecutionJobs } from '../../../src/runtime/execution/jobs/store';
import type {
  AcceptanceObservation,
  DeliveryPlatform,
  SourceIdentityObservation,
} from '../../../src/runtime/release/delivery-identity-chain';
import { deriveDeliveryIdentityChainFromAuthorities } from '../../../src/runtime/release/delivery-identity-receipts';
import { cachedGitIdentity } from '../../../src/runtime/repositories/inspector';
import { result } from './result-adapter';

const RH_PROJECT_PROJECT_OPERATIONS = new Set([
  'project_create',
  'project_list',
  'project_get',
  'project_resolve',
  'project_revise',
  'project_attach_requirement',
  'project_broadcast_publish',
  'project_broadcast_query',
  'project_broadcast_consume',
  'project_broadcast_supersede',
  'delivery_identity_status',
]);

type ProjectRecord = ReturnType<typeof listProjectIdentities>[number];
type Repository = NonNullable<MultiRepositoryMcpToolContext['explicitRepository']>;

export function isRhProjectProjectOperation(operation: string): boolean {
  return RH_PROJECT_PROJECT_OPERATIONS.has(operation);
}

function text(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim();
  return normalized || undefined;
}

function stringList(value: unknown, code: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error(code);
  return value.map((entry) => {
    if (typeof entry !== 'string') throw new Error(code);
    return entry;
  });
}

function knowledgeLinks(value: unknown): ProjectKnowledgeLink[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error('PROJECT_KNOWLEDGE_LINKS_INVALID');
  return value.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('PROJECT_KNOWLEDGE_LINKS_INVALID');
    }
    const row = entry as Record<string, unknown>;
    if (typeof row.provider !== 'string' || typeof row.namespace !== 'string') {
      throw new Error('PROJECT_KNOWLEDGE_LINKS_INVALID');
    }
    return { provider: row.provider, namespace: row.namespace };
  });
}

function currentPlacements(ctx: MultiRepositoryMcpToolContext, projectId: string): ProjectPlacement[] {
  const instance = readForgeInstanceIdentity(ctx.controllerHome);
  if (!instance) return [];
  const placements = listProjectPlacements(ctx.controllerHome, instance.instanceId);
  if (placements.length >= 1_000) throw new Error('PROJECT_PLACEMENT_LOOKUP_LIMIT');
  return placements.filter(({ value }) => value.projectId === projectId).map(({ value }) => value);
}

function projectView(
  ctx: MultiRepositoryMcpToolContext,
  record: ProjectRecord,
  preloadedPlacements?: ProjectPlacement[],
) {
  const value: ProjectIdentity = record.value;
  return {
    projectId: value.projectId,
    workspaceId: value.workspaceId,
    displayName: value.displayName,
    aliases: value.aliases ?? [],
    tags: value.tags ?? [],
    knowledgeLinks: value.knowledgeLinks ?? [],
    status: value.status ?? 'active',
    ...(value.rootRequirementId ? { rootRequirementId: value.rootRequirementId } : {}),
    revision: record.revision,
    updatedAt: record.updatedAt,
    placements: preloadedPlacements ?? currentPlacements(ctx, value.projectId),
  };
}

function projectTasks(
  ctx: MultiRepositoryMcpToolContext,
  projectId: string,
  snapshot?: ProjectRequirementLookupSnapshot,
) {
  return listRequirementsForProject({ controllerHome: ctx.controllerHome }, projectId, 1000, snapshot).map((record) =>
    requirementSemanticView(record.value),
  );
}

function projectTaskSummary(
  ctx: MultiRepositoryMcpToolContext,
  tasks: ReturnType<typeof projectTasks>,
  requirementsById?: Map<string, Requirement | undefined>,
) {
  const taskStatusCounts = Object.fromEntries(REQUIREMENT_STATES.map((status) => [status, 0])) as Record<
    RequirementState,
    number
  >;
  const taskPriorityCounts: Record<string, number> = { urgent: 0, high: 0, normal: 0, low: 0, unset: 0 };
  let blockedTaskCount = 0;
  for (const task of tasks) {
    taskStatusCounts[task.status] += 1;
    const priority = task.priority && task.priority in taskPriorityCounts ? task.priority : 'unset';
    taskPriorityCounts[priority] += 1;
    if (
      blockingRequirementIds({ controllerHome: ctx.controllerHome }, task.dependsOnRequirementIds, requirementsById)
        .length > 0
    ) {
      blockedTaskCount += 1;
    }
  }
  return { requirementCount: tasks.length, taskStatusCounts, taskPriorityCounts, blockedTaskCount };
}

type RequirementTreeNode = {
  requirementId: string;
  parentRequirementId?: string;
  childRequirementIds: string[];
};

/** A normalized tree survives the facade depth bound at arbitrary hierarchy depth. */
function projectRequirementTree(tasks: ReturnType<typeof projectTasks>, complete: boolean) {
  const nodes = new Map<string, RequirementTreeNode>();
  for (const task of tasks) {
    nodes.set(task.requirementId, {
      requirementId: task.requirementId,
      ...(task.parentRequirementId ? { parentRequirementId: task.parentRequirementId } : {}),
      childRequirementIds: [],
    });
  }
  const rootRequirementIds: string[] = [];
  const offPageParentIds = new Set<string>();
  for (const node of nodes.values()) {
    const parent = node.parentRequirementId ? nodes.get(node.parentRequirementId) : undefined;
    if (parent) {
      // Fail closed on corrupted historical hierarchy.
      const ancestors = new Set([node.requirementId]);
      let ancestor: RequirementTreeNode | undefined = parent;
      while (ancestor) {
        if (ancestors.has(ancestor.requirementId)) {
          throw new Error('PROJECT_REQUIREMENT_TREE_CYCLE:' + node.requirementId);
        }
        ancestors.add(ancestor.requirementId);
        ancestor = ancestor.parentRequirementId ? nodes.get(ancestor.parentRequirementId) : undefined;
      }
      parent.childRequirementIds.push(node.requirementId);
    } else {
      rootRequirementIds.push(node.requirementId);
      if (node.parentRequirementId) offPageParentIds.add(node.parentRequirementId);
    }
  }
  return {
    rootRequirementIds,
    nodes: [...nodes.values()],
    complete: complete && offPageParentIds.size === 0,
    offPageParentIds: [...offPageParentIds],
  };
}

function projectRequirements(ctx: MultiRepositoryMcpToolContext, projectId: string, limit: number, offset: number) {
  const rawRecords = listRequirementsForProject({ controllerHome: ctx.controllerHome }, projectId, 1000);
  const requirementsById = new Map<string, Requirement | undefined>(
    rawRecords.map((record) => [record.value.requirementId, record.value]),
  );
  const all = rawRecords.map((record) => requirementSemanticView(record.value));
  const visible = all.slice(offset, offset + limit);
  // One Plan/Run store read per distinct scope/repository, not per visible task row.
  const planCountsByScope = new Map<string, Map<string, number>>();
  const autopilotRuns = listAutopilotRunSummaries(ctx.controllerHome, visible);
  const linkedPlanCount = (requirement: (typeof all)[number]): number => {
    const scope = requirement.repoId ?? SEMANTIC_SCOPE_KEY;
    let counts = planCountsByScope.get(scope);
    if (!counts) {
      counts = new Map<string, number>();
      for (const plan of readPlanContractStore({
        controllerHome: ctx.controllerHome,
        ...(requirement.repoId ? { repoId: requirement.repoId } : { scopeKey: SEMANTIC_SCOPE_KEY }),
      }).contracts) {
        if (plan.requirementId) counts.set(plan.requirementId, (counts.get(plan.requirementId) ?? 0) + 1);
      }
      planCountsByScope.set(scope, counts);
    }
    return counts.get(requirement.requirementId) ?? 0;
  };
  return {
    ...projectTaskSummary(ctx, all, requirementsById),
    requirementTree: projectRequirementTree(
      visible,
      offset === 0 && visible.length === all.length && all.length < 1000,
    ),
    requirements: visible.map((requirement) => ({
      requirementId: requirement.requirementId,
      revision: requirement.revision,
      projectId,
      ...(requirement.repoId ? { repoId: requirement.repoId } : {}),
      ...(requirement.parentRequirementId ? { parentRequirementId: requirement.parentRequirementId } : {}),
      ...(requirement.rootRequirementId ? { rootRequirementId: requirement.rootRequirementId } : {}),
      title: requirement.title.slice(0, 240),
      status: requirement.status,
      ...(requirement.priority ? { priority: requirement.priority } : {}),
      ...(requirement.assignee ? { assignee: requirement.assignee } : {}),
      progressSummary: requirement.progressSummary.slice(0, 500),
      remainingWorkCount: requirement.remainingWork.length,
      acceptedEvidenceCount: requirement.acceptedEvidenceRefs.length,
      dependencyCount: requirement.dependsOnRequirementIds.length,
      linkedPlanCount: linkedPlanCount(requirement),
      autopilotRun: autopilotRuns.get(requirement.requirementId) ?? null,
      blockingDependencyIds: blockingRequirementIds(
        { controllerHome: ctx.controllerHome },
        requirement.dependsOnRequirementIds,
        requirementsById,
      ),
      updatedAt: requirement.updatedAt,
    })),
    limit,
    offset,
    hasMore: offset + visible.length < all.length,
    requirementsTruncated: offset + visible.length < all.length,
  };
}

function findProject(
  ctx: MultiRepositoryMcpToolContext,
  projectId: string,
  workspaceId?: string,
): ProjectRecord | undefined {
  if (workspaceId) return readProjectIdentity(ctx.controllerHome, workspaceId, projectId);
  const projects = listAllProjectIdentities(ctx.controllerHome);
  if (projects.length >= 1_000) throw new Error('PROJECT_IDENTITY_LOOKUP_LIMIT');
  const matches = projects.filter(({ value }) => value.projectId === projectId);
  if (matches.length > 1) throw new Error(`PROJECT_IDENTITY_AMBIGUOUS: ${projectId}`);
  return matches[0];
}

function blocked(message: string, data: Record<string, unknown> = {}): CallToolResult {
  return result(
    buildFacadeResult({ status: 'blocked', summary: message, data }) as unknown as Record<string, unknown>,
    true,
  );
}

export function callRhProjectProjectOperation(
  ctx: MultiRepositoryMcpToolContext,
  repository: Repository | undefined,
  operation: string,
  args: Record<string, unknown>,
): CallToolResult | undefined {
  if (!isRhProjectProjectOperation(operation)) return undefined;

  try {
    if (operation === 'delivery_identity_status') {
      const targetApp = text(args.target_app) ?? repository?.displayName;
      if (!targetApp) return blocked('DELIVERY_TARGET_APP_REQUIRED.');
      const rawPlatform = text(args.delivery_platform);
      if (rawPlatform !== 'macos' && rawPlatform !== 'ios') {
        return blocked('DELIVERY_PLATFORM_INVALID.', { deliveryPlatform: rawPlatform });
      }
      const platform: DeliveryPlatform = rawPlatform;
      const expectedBundleId = text(args.expected_bundle_id);
      if (!expectedBundleId) return blocked('DELIVERY_BUNDLE_ID_REQUIRED.');
      const expectedDeviceId = text(args.expected_device_id);
      if (!expectedDeviceId) return blocked('DELIVERY_DEVICE_ID_REQUIRED.');
      const artifactAppPath = text(args.artifact_app_path);
      const limit = Math.max(1, Math.min(Math.trunc(typeof args.limit === 'number' ? args.limit : 40), 100));

      let source: SourceIdentityObservation | 'unknown' = 'unknown';
      if (repository) {
        const git = cachedGitIdentity(repository.canonicalRoot);
        if (git.head) {
          source = {
            repoId: repository.repoId,
            checkoutId: repository.activeCheckoutId,
            commitSha: git.head,
            ...(git.branch ? { branch: git.branch } : {}),
            dirty: git.dirty,
            ...(git.workingTreeFingerprint ? { workingTreeDigest: git.workingTreeFingerprint } : {}),
          };
        }
      }

      const executionJobs = repository
        ? listExecutionJobs(ctx.controllerHome, repository.repoId, limit).map((job) => ({
            id: job.jobId,
            status: job.status,
            createdAt: job.createdAt,
            ...(job.finishedAt ? { finishedAt: job.finishedAt } : {}),
            payload: job.payload as unknown as Record<string, unknown>,
            ...(job.result ? { result: job.result } : {}),
          }))
        : [];

      const issueNumber =
        typeof args.issue_number === 'number' && Number.isInteger(args.issue_number) && args.issue_number > 0
          ? args.issue_number
          : undefined;
      const acceptedVersion = text(args.accepted_version);
      const acceptedBuildNumber = text(args.accepted_build_number);
      const hasAcceptanceInput =
        typeof args.accepted_by_user === 'boolean' ||
        issueNumber !== undefined ||
        acceptedVersion !== undefined ||
        acceptedBuildNumber !== undefined;
      const acceptance: AcceptanceObservation | 'unknown' = hasAcceptanceInput
        ? {
            acceptedByUser: args.accepted_by_user === true,
            ...(issueNumber !== undefined ? { issueNumber } : {}),
            ...(acceptedVersion ? { acceptedVersion } : {}),
            ...(acceptedBuildNumber ? { acceptedBuildNumber } : {}),
          }
        : 'unknown';

      const derived = deriveDeliveryIdentityChainFromAuthorities({
        targetApp,
        platform,
        expectedBundleId,
        expectedDeviceId,
        source,
        executionJobs,
        ...(artifactAppPath ? { artifactAppPath } : {}),
        acceptance,
      });

      return result(
        buildFacadeResult({
          summary: derived.view.summary,
          data: {
            authority: 'delivery_identity_chain',
            readOnly: true,
            ...(repository ? { repoId: repository.repoId, checkoutId: repository.activeCheckoutId } : {}),
            inspectedExecutionJobs: executionJobs.length,
            chain: derived.chain,
            view: derived.view,
            provenance: derived.provenance,
          },
        }) as unknown as Record<string, unknown>,
      );
    }

    if (operation === 'project_list') {
      const limit = Math.max(1, Math.min(Math.trunc(typeof args.limit === 'number' ? args.limit : 50), 100));
      const offset = Math.max(
        0,
        Math.min(
          Math.trunc(typeof args.offset === 'number' && Number.isFinite(args.offset) ? args.offset : 0),
          100_000,
        ),
      );
      const workspaceId = text(args.workspace_id);
      const statusFilter = text(args.project_status);
      const projectSortBy = text(args.project_sort_by) ?? 'updated_at';
      const sortOrder = text(args.sort_order) ?? 'desc';
      if (!['updated_at', 'display_name', 'status'].includes(projectSortBy))
        return blocked('PROJECT_SORT_INVALID.', { projectSortBy });
      if (sortOrder !== 'asc' && sortOrder !== 'desc') return blocked('PROJECT_SORT_ORDER_INVALID.', { sortOrder });
      const direction = sortOrder === 'asc' ? 1 : -1;
      const searchQuery = text(args.search_query);
      const normalizedSearchQuery = searchQuery?.toLowerCase();
      if (statusFilter && statusFilter !== 'active' && statusFilter !== 'archived')
        return blocked('PROJECT_STATUS_INVALID.');
      if (workspaceId && !readWorkspaceIdentity(ctx.controllerHome, workspaceId)) {
        return result(
          buildFacadeResult({
            status: 'not_found',
            summary: `Workspace ${workspaceId} not found.`,
            data: { workspaceId },
          }) as unknown as Record<string, unknown>,
          true,
        );
      }
      const records = workspaceId
        ? listProjectIdentities(ctx.controllerHome, workspaceId)
        : listAllProjectIdentities(ctx.controllerHome);
      if (records.length >= 1_000) throw new Error('PROJECT_IDENTITY_LOOKUP_LIMIT');
      const filtered = records
        .filter(
          ({ value }) =>
            (!statusFilter || (value.status ?? 'active') === statusFilter) &&
            (!normalizedSearchQuery ||
              value.projectId.toLowerCase().includes(normalizedSearchQuery) ||
              value.displayName.toLowerCase().includes(normalizedSearchQuery) ||
              (value.aliases ?? []).some((alias) => alias.toLowerCase().includes(normalizedSearchQuery)) ||
              (value.tags ?? []).some((tag) => tag.toLowerCase().includes(normalizedSearchQuery)) ||
              (value.knowledgeLinks ?? []).some((link) =>
                link.namespace.toLowerCase().includes(normalizedSearchQuery),
              )),
        )
        .sort((left, right) => {
          const compared =
            projectSortBy === 'display_name'
              ? left.value.displayName.localeCompare(right.value.displayName)
              : projectSortBy === 'status'
                ? (left.value.status ?? 'active').localeCompare(right.value.status ?? 'active')
                : left.updatedAt.localeCompare(right.updatedAt);
          return direction * compared || left.value.projectId.localeCompare(right.value.projectId);
        });
      const totalCount = filtered.length;
      const pageRecords = filtered.slice(offset, offset + limit);
      const instance = readForgeInstanceIdentity(ctx.controllerHome);
      const allPlacements = instance ? listProjectPlacements(ctx.controllerHome, instance.instanceId) : [];
      if (allPlacements.length >= 1_000) throw new Error('PROJECT_PLACEMENT_LOOKUP_LIMIT');
      const placementsByProjectId = new Map<string, ProjectPlacement[]>();
      for (const { value } of allPlacements) {
        const list = placementsByProjectId.get(value.projectId) ?? [];
        list.push(value);
        placementsByProjectId.set(value.projectId, list);
      }
      const allRequirements =
        pageRecords.length > 0 ? listRequirements({ controllerHome: ctx.controllerHome }, 1000) : [];
      const requirementsById = new Map<string, Requirement | undefined>(
        allRequirements.map((record) => [record.value.requirementId, record.value]),
      );
      const lookupSnapshot: ProjectRequirementLookupSnapshot = {
        allRequirements,
        allPlacements,
        plansByRepoId: new Map(),
      };
      const projects = pageRecords.map((record) => ({
        ...projectView(ctx, record, placementsByProjectId.get(record.value.projectId) ?? []),
        ...projectTaskSummary(ctx, projectTasks(ctx, record.value.projectId, lookupSnapshot), requirementsById),
      }));
      const hasMore = offset + projects.length < totalCount;
      return result(
        buildFacadeResult({
          summary: `Listed ${projects.length} of ${totalCount} Forge projects from canonical Project identity${statusFilter ? ` (${statusFilter})` : ''}${searchQuery ? ` matching "${searchQuery}"` : ''}, starting at offset ${offset}.`,
          data: {
            authority: 'project_semantic',
            progressAuthority: 'forge_requirement',
            bounded: true,
            limit,
            offset,
            totalCount,
            hasMore,
            projectsTruncated: hasMore,
            projectSortBy,
            sortOrder,
            ...(statusFilter ? { statusFilter } : {}),
            ...(searchQuery ? { searchQuery } : {}),
            projects,
          },
        }) as unknown as Record<string, unknown>,
      );
    }

    if (operation === 'project_resolve') {
      const projectQuery = text(args.project_query) ?? text(args.search_query);
      if (!projectQuery) return blocked('PROJECT_QUERY_REQUIRED.');
      const records = listAllProjectIdentities(ctx.controllerHome);
      if (records.length >= 1_000) throw new Error('PROJECT_IDENTITY_LOOKUP_LIMIT');
      const instance = readForgeInstanceIdentity(ctx.controllerHome);
      const placements = instance ? listProjectPlacements(ctx.controllerHome, instance.instanceId) : [];
      if (placements.length >= 1_000) throw new Error('PROJECT_PLACEMENT_LOOKUP_LIMIT');
      const repositories = ctx.repositoryAccess.list(ctx.controllerHome, { includeRemoved: false });
      const repositoryById = new Map(repositories.map((repository) => [repository.repoId, repository]));
      const placementsByProject = new Map<string, ProjectPlacement[]>();
      const unavailableProjects = new Set<string>();
      for (const { value } of placements) {
        const repository = repositoryById.get(value.repositoryId);
        const checkoutId = value.checkoutId ?? repository?.activeCheckoutId;
        const checkout = repository?.checkouts.find((entry) => entry.checkoutId === checkoutId);
        // A semantic project match is still useful, but a stale placement must
        // never advertise a disabled repository or retired checkout as a target.
        if (!repository?.enabled || !checkout || (checkout.lifecycle ?? 'active') !== 'active') {
          unavailableProjects.add(value.projectId);
          continue;
        }
        const current = placementsByProject.get(value.projectId) ?? [];
        current.push(value);
        placementsByProject.set(value.projectId, current);
      }
      const resolution = resolveProjectIntent(
        projectQuery,
        records.map(({ value }) => ({
          project: value,
          repositories: (placementsByProject.get(value.projectId) ?? []).map((placement) => {
            const repository = repositoryById.get(placement.repositoryId);
            const resolvedCheckoutId = placement.checkoutId ?? repository?.activeCheckoutId;
            return {
              repositoryId: placement.repositoryId,
              ...(repository?.displayName ? { displayName: repository.displayName } : {}),
              ...(repository?.remoteUrl ? { remoteUrl: repository.remoteUrl } : {}),
              ...(resolvedCheckoutId ? { checkoutId: resolvedCheckoutId } : {}),
            };
          }),
        })),
      );
      const recordByProjectId = new Map(records.map((record) => [record.value.projectId, record]));
      const resolvedRecord = resolution.resolved ? recordByProjectId.get(resolution.resolved.projectId) : undefined;
      const resolvedPlacements = resolution.resolved
        ? (placementsByProject.get(resolution.resolved.projectId) ?? [])
        : [];
      const selectedPlacement = resolution.resolved
        ? (resolvedPlacements.find((placement) => placement.repositoryId === resolution.resolved?.repositoryId) ??
          (resolvedPlacements.length === 1 ? resolvedPlacements[0] : undefined))
        : undefined;
      const selectedRepository = selectedPlacement ? repositoryById.get(selectedPlacement.repositoryId) : undefined;
      const resolvedPlacement = selectedPlacement
        ? {
            repositoryId: selectedPlacement.repositoryId,
            checkoutId: selectedPlacement.checkoutId ?? selectedRepository?.activeCheckoutId,
          }
        : undefined;
      const candidates = resolution.candidates.map((candidate) => {
        const candidateRecord = recordByProjectId.get(candidate.projectId);
        return {
          ...candidate,
          ...(candidateRecord ? { project: projectView(ctx, candidateRecord) } : {}),
        };
      });
      return result(
        buildFacadeResult({
          summary:
            resolution.resolved && resolvedRecord
              ? `Resolved project intent to ${resolution.resolved.projectId} with ${resolution.resolved.confidence} confidence.`
              : resolution.ambiguous
                ? 'Project intent is ambiguous; no execution context was selected.'
                : 'No high-confidence Project identity match was found; no execution context was selected.',
          data: {
            authority: 'project_semantic',
            query: projectQuery,
            confidence: resolution.resolved?.confidence ?? resolution.candidates[0]?.confidence ?? 'none',
            ambiguous: resolution.ambiguous,
            ...(resolution.resolved ? { match: resolution.resolved } : {}),
            ...(resolvedRecord ? { project: projectView(ctx, resolvedRecord) } : {}),
            ...(resolvedPlacement ? { placement: resolvedPlacement } : {}),
            placementStatus: resolvedPlacement
              ? 'resolved'
              : resolution.resolved && unavailableProjects.has(resolution.resolved.projectId)
                ? 'unavailable'
                : resolvedPlacements.length > 1
                  ? 'ambiguous'
                  : 'unresolved',
            candidates,
          },
        }) as unknown as Record<string, unknown>,
      );
    }

    const projectId = text(args.project_id);
    if (operation !== 'project_create' && !projectId) return blocked('PROJECT_ID_REQUIRED.');

    if (operation === 'project_create') {
      const displayName = text(args.project_display_name);
      if (!displayName) return blocked('PROJECT_DISPLAY_NAME_REQUIRED.');
      const aliases = stringList(args.project_aliases, 'PROJECT_ALIASES_INVALID');
      const tags = stringList(args.project_tags, 'PROJECT_TAGS_INVALID');
      const links = knowledgeLinks(args.project_knowledge_links);
      const requestedWorkspaceId = text(args.workspace_id);
      const workspaceId = requestedWorkspaceId ?? DEFAULT_PERSONAL_WORKSPACE_ID;
      if (repository) {
        const canonicalRemote = repository.canonicalRemote ?? normalizeRemoteUrl(repository.remoteUrl);
        const fallbackProjectId = canonicalRemote ? stablePortableProjectId(canonicalRemote) : undefined;
        const sourceFingerprint = canonicalRemote ? portableProjectSourceFingerprint(canonicalRemote) : undefined;
        if (!projectId && !fallbackProjectId)
          return blocked(
            'PROJECT_PORTABLE_IDENTITY_REQUIRED. Select a repository with a canonical remote or provide project_id.',
          );
        if (requestedWorkspaceId) {
          const existingProjects = listAllProjectIdentities(ctx.controllerHome);
          if (existingProjects.length >= 1_000) throw new Error('PROJECT_IDENTITY_LOOKUP_LIMIT');
          const candidateId = projectId ?? fallbackProjectId;
          const existing = existingProjects.filter(
            ({ value }) =>
              value.projectId === candidateId ||
              Boolean(sourceFingerprint && value.sourceFingerprint === sourceFingerprint),
          );
          const workspaceMismatch = existing.find(({ value }) => value.workspaceId !== requestedWorkspaceId);
          if (workspaceMismatch)
            return blocked(
              `PROJECT_WORKSPACE_MISMATCH: existing project belongs to ${workspaceMismatch.value.workspaceId}.`,
              { projectId: workspaceMismatch.value.projectId, workspaceId: workspaceMismatch.value.workspaceId },
            );
        }
        const instance = ensureForgeInstanceIdentity({ controllerHome: ctx.controllerHome, label: 'Forge Runtime' });
        const binding = ensureProjectWorkspaceBinding({
          controllerHome: ctx.controllerHome,
          preferredProjectId: projectId,
          fallbackProjectId,
          sourceFingerprint,
          displayName,
          forgeInstanceId: instance.instanceId,
          repositoryId: repository.repoId,
          defaultWorkspaceId: workspaceId,
        });
        if (requestedWorkspaceId && binding.project.workspaceId !== requestedWorkspaceId) {
          return blocked(`PROJECT_WORKSPACE_MISMATCH: existing project belongs to ${binding.project.workspaceId}.`, {
            projectId: binding.project.projectId,
            workspaceId: binding.project.workspaceId,
          });
        }
        let record = readProjectIdentity(ctx.controllerHome, binding.project.workspaceId, binding.project.projectId);
        if (!record) throw new Error('PROJECT_IDENTITY_UNRESOLVED_AFTER_CREATE');
        if (aliases !== undefined || tags !== undefined || links !== undefined) {
          record = writeProjectIdentity({
            controllerHome: ctx.controllerHome,
            value: {
              ...record.value,
              ...(aliases !== undefined ? { aliases } : {}),
              ...(tags !== undefined ? { tags } : {}),
              ...(links !== undefined ? { knowledgeLinks: links } : {}),
            },
            expectedRevision: record.revision,
          });
        }
        return result(
          buildFacadeResult({
            summary: binding.createdProject
              ? `Project ${binding.project.projectId} created and bound to repository ${repository.repoId}.`
              : `Project ${binding.project.projectId} already exists; its repository placement was reused.`,
            data: {
              authority: 'project_semantic',
              project: projectView(ctx, record),
              projectCreated: binding.createdProject,
              placementCreated: binding.createdPlacement,
            },
          }) as unknown as Record<string, unknown>,
        );
      }

      if (!projectId) return blocked('PROJECT_ID_REQUIRED when creating a project without a selected repository.');
      const record = createProjectIdentity({
        controllerHome: ctx.controllerHome,
        value: {
          projectId,
          workspaceId,
          displayName,
          ...(aliases !== undefined ? { aliases } : {}),
          ...(tags !== undefined ? { tags } : {}),
          ...(links !== undefined ? { knowledgeLinks: links } : {}),
        },
      });
      return result(
        buildFacadeResult({
          summary: `Project ${projectId} created in workspace ${workspaceId}.`,
          data: {
            authority: 'project_semantic',
            project: projectView(ctx, record),
            projectCreated: true,
            placementCreated: false,
          },
        }) as unknown as Record<string, unknown>,
      );
    }

    if (!projectId) return blocked('PROJECT_ID_REQUIRED.');
    const workspaceId = text(args.workspace_id);
    const record = findProject(ctx, projectId, workspaceId);
    if (!record) {
      return result(
        buildFacadeResult({
          status: 'not_found',
          summary: `Project ${projectId} not found.`,
          data: { projectId, ...(workspaceId ? { workspaceId } : {}) },
        }) as unknown as Record<string, unknown>,
        true,
      );
    }

    if (operation === 'project_get') {
      const detailLevel = args.detail_level === 'detail' ? 'detail' : 'summary';
      const project = projectView(ctx, record);
      const taskLimit = Math.max(
        1,
        Math.min(Math.trunc(typeof args.limit === 'number' && Number.isFinite(args.limit) ? args.limit : 100), 100),
      );
      const taskOffset = Math.max(
        0,
        Math.min(
          Math.trunc(typeof args.offset === 'number' && Number.isFinite(args.offset) ? args.offset : 0),
          100_000,
        ),
      );
      const taskProjection =
        detailLevel === 'detail' ? projectRequirements(ctx, project.projectId, taskLimit, taskOffset) : undefined;
      const revisionHistory =
        detailLevel === 'detail'
          ? listProjectRevisionRecords(ctx.controllerHome, projectId!, record.revision, 50)
          : undefined;
      const broadcastView = queryProjectBroadcasts(ctx.controllerHome, {
        projectId: project.projectId,
        limit: 10,
        maxBytes: 8_192,
      });
      return result(
        buildFacadeResult({
          summary: `Project ${projectId} retrieved at record revision ${record.revision}.`,
          data: {
            authority: 'project_semantic',
            progressAuthority: 'forge_requirement',
            project,
            activeBroadcasts: {
              count: broadcastView.items.length,
              totalCandidateCount: broadcastView.totalCandidateCount,
              truncatedByBudget: broadcastView.truncatedByBudget,
              items: broadcastView.items.map((entry) => ({
                broadcastId: entry.value.broadcastId,
                revision: entry.revision,
                type: entry.value.type,
                epistemicKind: entry.value.epistemicKind,
                severity: entry.value.severity,
                title: entry.value.title,
                summary: entry.value.summary,
                observedAt: entry.value.observedAt,
                evidenceRefs: entry.value.evidenceRefs,
                grantsExecutionPermission: false,
              })),
            },
            ...(!taskProjection ? projectTaskSummary(ctx, projectTasks(ctx, project.projectId)) : {}),
            ...(taskProjection ? taskProjection : {}),
            ...(revisionHistory ? { revisionHistory } : {}),
          },
          detailLevel,
        }) as unknown as Record<string, unknown>,
      );
    }

    if (operation === 'project_attach_requirement') {
      const requirementId = text(args.requirement_id);
      if (!requirementId) return blocked('PROJECT_REQUIREMENT_ID_REQUIRED.');
      const existing = readRequirement({ controllerHome: ctx.controllerHome }, requirementId);
      if (!existing) {
        return result(
          buildFacadeResult({
            status: 'not_found',
            summary: `Requirement ${requirementId} not found.`,
            data: { projectId, requirementId },
          }) as unknown as Record<string, unknown>,
          true,
        );
      }

      const requirement = existing.value;
      const placements = currentPlacements(ctx, projectId);
      if (requirement.projectId) {
        if (requirement.projectId !== projectId) {
          return blocked(
            `REQUIREMENT_PROJECT_CONFLICT:${requirementId}:existing=${requirement.projectId}:requested=${projectId}`,
            {
              requirementId,
              existingProjectId: requirement.projectId,
              projectId,
            },
          );
        }
        return result(
          buildFacadeResult({
            summary: `Requirement ${requirementId} is already attached to Project ${projectId}; no task or semantic revision was created.`,
            data: {
              authority: 'project_semantic',
              project: projectView(ctx, record),
              requirement: { ...requirementSemanticView(requirement), projectId },
              attachmentCreated: false,
              attachmentStatus: 'already_attached',
            },
          }) as unknown as Record<string, unknown>,
        );
      }

      if (requirement.repoId) {
        if (!placements.some((placement) => placement.repositoryId === requirement.repoId)) {
          return blocked(
            `REQUIREMENT_REPOSITORY_OUTSIDE_PROJECT:${requirementId}:repository=${requirement.repoId}:project=${projectId}`,
            {
              requirementId,
              repositoryId: requirement.repoId,
              projectId,
            },
          );
        }
        return result(
          buildFacadeResult({
            summary: `Requirement ${requirementId} is already attached to Project ${projectId} through repository ${requirement.repoId}.`,
            data: {
              authority: 'project_semantic',
              project: projectView(ctx, record),
              requirement: { ...requirementSemanticView(requirement), projectId },
              repositoryId: requirement.repoId,
              attachmentCreated: false,
              attachmentStatus: 'already_attached',
            },
          }) as unknown as Record<string, unknown>,
        );
      }

      if ((record.value.status ?? 'active') === 'archived') return blocked(`PROJECT_ARCHIVED:${projectId}`);
      if (placements.length === 0) {
        if (repository?.repoId) {
          return blocked(
            `PROJECT_REPOSITORY_NOT_PLACED:${repository.repoId} is not attached to Project ${projectId}.`,
            {
              projectId,
              requirementId,
              repositoryId: repository.repoId,
            },
          );
        }
        const updated = bindRequirementProjectPlacement(
          { controllerHome: ctx.controllerHome },
          requirementId,
          projectId,
        );
        const attachmentCreated = updated.revision > existing.revision;
        return result(
          buildFacadeResult({
            summary: attachmentCreated
              ? `Requirement ${requirementId} attached directly to standalone Project ${projectId}; its existing semantic state and history were preserved.`
              : `Requirement ${requirementId} is already attached to Project ${projectId}; no duplicate task was created.`,
            data: {
              authority: 'project_semantic',
              project: projectView(ctx, record),
              requirement: requirementSemanticView(updated),
              attachmentCreated,
              attachmentStatus: attachmentCreated ? 'attached' : 'already_attached',
            },
          }) as unknown as Record<string, unknown>,
        );
      }

      const selectedRepositoryId =
        repository?.repoId ?? (placements.length === 1 ? placements[0].repositoryId : undefined);
      if (!selectedRepositoryId) {
        return blocked(
          placements.length === 0
            ? 'PROJECT_REPOSITORY_PLACEMENT_REQUIRED: attach a repository to this Project before binding an existing Requirement.'
            : 'PROJECT_REPOSITORY_SELECTION_REQUIRED: this Project has multiple repository placements; select repo_id to choose the Requirement placement.',
          {
            projectId,
            requirementId,
            placementCount: placements.length,
          },
        );
      }
      if (!placements.some((placement) => placement.repositoryId === selectedRepositoryId)) {
        return blocked(
          `PROJECT_REPOSITORY_NOT_PLACED:${selectedRepositoryId} is not attached to Project ${projectId}.`,
          {
            projectId,
            requirementId,
            repositoryId: selectedRepositoryId,
          },
        );
      }

      const updated = bindRequirementRepositoryPlacement(
        { controllerHome: ctx.controllerHome },
        requirementId,
        selectedRepositoryId,
      );
      const attachmentCreated = updated.revision > existing.revision;
      return result(
        buildFacadeResult({
          summary: attachmentCreated
            ? `Requirement ${requirementId} attached to Project ${projectId}; its existing semantic state and history were preserved.`
            : `Requirement ${requirementId} is already attached to Project ${projectId}; no duplicate task was created.`,
          data: {
            authority: 'project_semantic',
            project: projectView(ctx, record),
            requirement: { ...requirementSemanticView(updated), projectId },
            repositoryId: selectedRepositoryId,
            attachmentCreated,
            attachmentStatus: attachmentCreated ? 'attached' : 'already_attached',
          },
        }) as unknown as Record<string, unknown>,
      );
    }

    if (operation === 'project_broadcast_publish') {
      const idempotencyKey = text(args.idempotency_key);
      const title = text(args.title);
      const summary = text(args.summary);
      if (!idempotencyKey || !title || !summary) {
        return blocked('PROJECT_BROADCAST_FIELDS_REQUIRED: idempotency_key, title, and summary are required.');
      }
      const published = publishProjectBroadcast(ctx.controllerHome, {
        projectId: projectId!,
        broadcastId: text(args.broadcast_id),
        idempotencyKey,
        type: (text(args.broadcast_type) as ProjectBroadcastType) ?? 'fact',
        epistemicKind: (text(args.epistemic_kind) as ProjectBroadcastEpistemicKind) ?? 'fact',
        severity: (text(args.severity) as ProjectBroadcastSeverity) ?? 'info',
        title,
        summary,
        author: { kind: 'agent', id: ctx.principalId || 'mcp-agent' },
        provenance: { source: 'controller.project_semantics' },
        ...(text(args.audience_kind)
          ? { audience: { kind: text(args.audience_kind) as ProjectBroadcastAudience['kind'] } }
          : {}),
        ...(Array.isArray(args.supersedes)
          ? { supersedes: args.supersedes.filter((item): item is string => typeof item === 'string') }
          : {}),
        ...(text(args.expires_at) ? { expiresAt: text(args.expires_at) } : {}),
      });
      return result(
        buildFacadeResult({
          summary:
            published.kind === 'duplicate'
              ? `Broadcast ${published.record.value.broadcastId} already recorded for Project ${projectId}.`
              : `Broadcast ${published.record.value.broadcastId} published for Project ${projectId}.`,
          data: {
            authority: 'project_semantic',
            ...published,
          },
        }) as unknown as Record<string, unknown>,
      );
    }

    if (operation === 'project_broadcast_query') {
      const queried = queryProjectBroadcasts(ctx.controllerHome, {
        projectId: projectId!,
        consumerId: text(args.consumer_id),
        audienceKind: text(args.audience_kind) as ProjectBroadcastAudience['kind'] | undefined,
        sinceCursorObservedAt: text(args.since_cursor_observed_at),
        includeExpired: args.include_expired === true,
        includeSuperseded: args.include_superseded === true,
        limit: typeof args.limit === 'number' ? args.limit : undefined,
        maxBytes: typeof args.max_bytes === 'number' ? args.max_bytes : undefined,
      });
      return result(
        buildFacadeResult({
          summary: `Retrieved ${queried.items.length} active broadcast(s) for Project ${projectId}.`,
          data: {
            authority: 'project_semantic',
            ...queried,
          },
        }) as unknown as Record<string, unknown>,
      );
    }

    if (operation === 'project_broadcast_consume') {
      const consumerId = text(args.consumer_id);
      const broadcastKey = text(args.broadcast_key);
      const action = text(args.consumption_action) as ProjectBroadcastConsumptionAction | undefined;
      if (!consumerId || !broadcastKey || !action) {
        return blocked(
          'PROJECT_BROADCAST_CONSUME_FIELDS_REQUIRED: consumer_id, broadcast_key, and consumption_action are required.',
        );
      }
      const cursor = recordProjectBroadcastConsumption(ctx.controllerHome, {
        projectId: projectId!,
        consumerId,
        broadcastKey,
        action,
        note: text(args.note),
      });
      return result(
        buildFacadeResult({
          summary: `Recorded ${action} for broadcast ${broadcastKey} by ${consumerId}.`,
          data: {
            authority: 'project_semantic',
            cursor,
          },
        }) as unknown as Record<string, unknown>,
      );
    }

    if (operation === 'project_broadcast_supersede') {
      const broadcastKey = text(args.broadcast_key);
      const supersededById = text(args.superseded_by);
      if (!broadcastKey || !supersededById) {
        return blocked('PROJECT_BROADCAST_SUPERSEDE_FIELDS_REQUIRED: broadcast_key and superseded_by are required.');
      }
      const updated = supersedeProjectBroadcast(ctx.controllerHome, {
        projectId: projectId!,
        broadcastKey,
        supersededById,
        expectedRevision: typeof args.expected_revision === 'number' ? Math.trunc(args.expected_revision) : undefined,
      });
      return result(
        buildFacadeResult({
          summary: `Superseded broadcast ${broadcastKey} with ${supersededById}.`,
          data: {
            authority: 'project_semantic',
            broadcast: updated,
          },
        }) as unknown as Record<string, unknown>,
      );
    }

    const expectedRevision =
      typeof args.expected_revision === 'number' ? Math.trunc(args.expected_revision) : undefined;
    if (!Number.isInteger(expectedRevision) || expectedRevision! < 1)
      return blocked('PROJECT_EXPECTED_REVISION_REQUIRED.');
    const displayName = text(args.project_display_name);
    const status = text(args.project_status);
    const aliases = stringList(args.project_aliases, 'PROJECT_ALIASES_INVALID');
    const tags = stringList(args.project_tags, 'PROJECT_TAGS_INVALID');
    const links = knowledgeLinks(args.project_knowledge_links);
    if (!displayName && !status && aliases === undefined && tags === undefined && links === undefined)
      return blocked('PROJECT_REVISION_EMPTY. Supply project display/status/aliases/tags/knowledge links.');
    if (status && status !== 'active' && status !== 'archived') return blocked('PROJECT_STATUS_INVALID.');
    const updated = writeProjectIdentity({
      controllerHome: ctx.controllerHome,
      value: {
        ...record.value,
        ...(displayName ? { displayName } : {}),
        ...(status ? { status: status as ProjectIdentity['status'] } : {}),
        ...(aliases !== undefined ? { aliases } : {}),
        ...(tags !== undefined ? { tags } : {}),
        ...(links !== undefined ? { knowledgeLinks: links } : {}),
      },
      expectedRevision,
    });
    return result(
      buildFacadeResult({
        summary: `Project ${projectId} revised to record revision ${updated.revision}.`,
        data: { authority: 'project_semantic', expectedRevision, project: projectView(ctx, updated) },
      }) as unknown as Record<string, unknown>,
    );
  } catch (error) {
    return blocked(error instanceof Error ? error.message : String(error), { projectId: text(args.project_id) });
  }
}
