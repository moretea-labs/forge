import type { MultiRepositoryMcpToolContext } from '../multi-repository';
import type { selected, selectedOptional } from './shared-adapter';
import { readForgeInstanceIdentity, type ScopeRef } from '../../../packages/kernel/identity/api/index';
import {
  DEFAULT_PERSONAL_WORKSPACE_ID,
  resolveProjectForRepositoryPlacement,
} from '../../../src/runtime/control-plane/workspace/workspace-store';
import {
  listActiveRootRequirements,
  readRequirement,
  requirementSemanticView,
  type RequirementAncestorNode,
} from '../../../src/runtime/control-plane/persistence/requirement-store';
import {
  activateContextualFirstPartyKnowledge,
  buildWorkingContextSignals,
  deriveContextAttentionCues,
  type ContextSignalKind,
} from '../../../src/runtime/context/contextual-knowledge-activator';
import {
  resolveIntentFirstContextWithPks,
  type BoundedContextItem,
} from '../../../src/runtime/context/intent-context-resolver';

// Context reads are advisory and repeatable. A repository or transport
// session is not proof that a knowledge unit was delivered to a model.
// Deduplication is local to the returned working set.

export function rhContextKnowledgeScopes(
  ctx: MultiRepositoryMcpToolContext,
  repository: ReturnType<typeof selectedOptional>,
): { scopes: ScopeRef[]; projectId?: string; gaps: string[] } {
  const instance = readForgeInstanceIdentity(ctx.controllerHome);
  if (!instance) return { scopes: [], gaps: ['forge_instance_identity_unavailable'] };
  if (!repository) {
    const scopeMap = new Map<string, ScopeRef>();
    const addScope = (scope: ScopeRef) => {
      scopeMap.set(`${scope.kind}:${scope.id}`, scope);
    };
    addScope({ schemaVersion: 1, kind: 'workspace', id: DEFAULT_PERSONAL_WORKSPACE_ID });
    for (const repo of ctx.repositoryAccess.list(ctx.controllerHome)) {
      if (repo.enabled === false) continue;
      let project: ReturnType<typeof resolveProjectForRepositoryPlacement>;
      try {
        project = resolveProjectForRepositoryPlacement({
          controllerHome: ctx.controllerHome,
          forgeInstanceId: instance.instanceId,
          repositoryId: repo.repoId,
          checkoutId: repo.activeCheckoutId,
        });
      } catch {
        continue;
      }
      if (!project) continue;
      addScope({ schemaVersion: 1, kind: 'project', id: project.projectId });
      addScope({ schemaVersion: 1, kind: 'workspace', id: project.workspaceId });
      if (project.rootRequirementId?.trim()) {
        addScope({ schemaVersion: 1, kind: 'requirement', id: project.rootRequirementId.trim() });
      }
    }
    return {
      scopes: [...scopeMap.values()].slice(0, 64),
      gaps: [],
    };
  }
  let project: ReturnType<typeof resolveProjectForRepositoryPlacement>;
  try {
    project = resolveProjectForRepositoryPlacement({
      controllerHome: ctx.controllerHome,
      forgeInstanceId: instance.instanceId,
      repositoryId: repository.repoId,
      checkoutId: repository.activeCheckoutId,
    });
  } catch {
    return {
      scopes: [{ schemaVersion: 1, kind: 'workspace', id: DEFAULT_PERSONAL_WORKSPACE_ID }],
      gaps: ['project_context_unresolved'],
    };
  }
  if (!project) {
    return {
      scopes: [{ schemaVersion: 1, kind: 'workspace', id: DEFAULT_PERSONAL_WORKSPACE_ID }],
      gaps: ['project_placement_unavailable'],
    };
  }
  const scopes: ScopeRef[] = [
    { schemaVersion: 1, kind: 'project', id: project.projectId },
    { schemaVersion: 1, kind: 'workspace', id: project.workspaceId },
  ];
  if (project.rootRequirementId?.trim()) {
    scopes.push({ schemaVersion: 1, kind: 'requirement', id: project.rootRequirementId.trim() });
  }
  return {
    projectId: project.projectId,
    scopes,
    gaps: [],
  };
}

export interface RhContextContinuationProjectResult {
  projectId?: string;
  workspaceId?: string;
  projectDisplayName?: string;
  projectTags?: string[];
  rootRequirementId?: string;
  activeRootRequirements?: RequirementAncestorNode[];
  semanticRequirement?: {
    authority: 'forge_requirement';
    requirementId: string;
    revision: number;
    state: string;
    progressSummary: string;
    remainingWork: string[];
    acceptedEvidenceRefs: string[];
    requiredDeliveryReferences: string[];
    updatedAt: string;
  };
  gaps: string[];
}

export function rhContextContinuationProject(
  ctx: MultiRepositoryMcpToolContext,
  repository: ReturnType<typeof selected>,
): RhContextContinuationProjectResult {
  try {
    const instance = readForgeInstanceIdentity(ctx.controllerHome);
    if (!instance) return { gaps: ['forge_instance_identity_unavailable'] };
    const project = resolveProjectForRepositoryPlacement({
      controllerHome: ctx.controllerHome,
      forgeInstanceId: instance.instanceId,
      repositoryId: repository.repoId,
      checkoutId: repository.activeCheckoutId,
    });
    if (!project) return { gaps: ['project_placement_unavailable'] };
    const activeRootRequirements = listActiveRootRequirements(
      { controllerHome: ctx.controllerHome },
      { repoId: repository.repoId, projectId: project.projectId, limit: 8 },
    );
    const primaryRootId = project.rootRequirementId ?? activeRootRequirements[0]?.requirementId;
    if (!primaryRootId) {
      return {
        projectId: project.projectId,
        workspaceId: project.workspaceId,
        projectDisplayName: project.displayName,
        projectTags: project.tags,
        activeRootRequirements,
        gaps: [],
      };
    }
    const requirement = readRequirement({ controllerHome: ctx.controllerHome }, primaryRootId);
    if (!requirement) {
      return {
        projectId: project.projectId,
        workspaceId: project.workspaceId,
        projectDisplayName: project.displayName,
        projectTags: project.tags,
        rootRequirementId: primaryRootId,
        activeRootRequirements,
        gaps: ['project_root_requirement_record_unavailable'],
      };
    }
    const semantic = requirementSemanticView(requirement.value);
    return {
      projectId: project.projectId,
      workspaceId: project.workspaceId,
      projectDisplayName: project.displayName,
      projectTags: project.tags,
      rootRequirementId: primaryRootId,
      activeRootRequirements,
      semanticRequirement: {
        authority: 'forge_requirement',
        requirementId: semantic.requirementId,
        revision: semantic.revision,
        state: semantic.state,
        progressSummary: semantic.progressSummary,
        remainingWork: semantic.remainingWork.slice(0, 20),
        acceptedEvidenceRefs: semantic.acceptedEvidenceRefs.slice(0, 20),
        requiredDeliveryReferences: semantic.requiredDeliveryReferences.slice(0, 20),
        updatedAt: semantic.updatedAt,
      },
      gaps: [],
    };
  } catch {
    return { gaps: ['project_context_unresolved'] };
  }
}

/**
 * Multi-signal contextual knowledge activation for startup, continuation, and
 * explicit rh_context reads. Merges Cognitive memory/knowledge with versioned
 * first-party knowledge packs under strict item/byte budgets and per-result dedup.
 */
export async function activateContextualKnowledgeForRepository(
  ctx: MultiRepositoryMcpToolContext,
  repository: ReturnType<typeof selected>,
  options: {
    userQuery?: string;
    queryVariants?: readonly string[];
    workingFiles?: string[];
    maturityEvidence?: string[];
    sessionFacts?: string[];
    alreadyPresentedIds?: ReadonlySet<string> | readonly string[];
    includePks?: boolean;
    continuationProject?: RhContextContinuationProjectResult;
    maxItems?: number;
    maxBytes?: number;
  } = {},
): Promise<{
  advisoryOnly: true;
  signals: {
    techStack: string[];
    activeRootRequirementIds: string[];
    workingFileCount: number;
    queryTokenCount: number;
  };
  activeSignalKinds?: ContextSignalKind[];
  items: BoundedContextItem[];
  dedupedCount: number;
  packStatuses: Array<{ id: string; status: string; reason?: string }>;
  gaps: string[];
}> {
  const project = options.continuationProject ?? rhContextContinuationProject(ctx, repository);
  const rawPresentedIds = options.alreadyPresentedIds;
  const presentedIds: ReadonlySet<string> | undefined = rawPresentedIds
    ? 'size' in rawPresentedIds
      ? rawPresentedIds.size > 0
        ? rawPresentedIds
        : undefined
      : rawPresentedIds.length > 0
        ? new Set(rawPresentedIds)
        : undefined
    : undefined;
  const explicitUserQuery = options.userQuery?.trim() ?? '';
  const signals = buildWorkingContextSignals({
    controllerHome: ctx.controllerHome,
    repoId: repository.repoId,
    projectId: project.projectId,
    projectDisplayName: project.projectDisplayName ?? repository.displayName,
    projectTags: project.projectTags,
    repoRoot: repository.canonicalRoot,
    workingFiles: options.workingFiles,
    maturityEvidence: options.maturityEvidence,
    sessionFacts: options.sessionFacts,
    userQuery: explicitUserQuery || undefined,
    alreadyPresentedIds: presentedIds,
  });

  const attentionCues = deriveContextAttentionCues(signals, {
    explicitQuery: explicitUserQuery,
    explicitQueryVariants: options.queryVariants,
  });
  const hasRecallCue = Boolean(explicitUserQuery || attentionCues.primaryQuery || attentionCues.seedConcepts.length);
  const maxItems = Math.min(8, Math.max(1, options.maxItems ?? 5));
  const maxBytes = Math.min(16 * 1024, Math.max(1024, options.maxBytes ?? 8 * 1024));

  const scope: ScopeRef = project.projectId
    ? { schemaVersion: 1, kind: 'project', id: project.projectId }
    : { schemaVersion: 1, kind: 'workspace', id: project.workspaceId ?? DEFAULT_PERSONAL_WORKSPACE_ID };

  // Avoid duplicate PKS RPCs when explicit-query rh_context already resolved PKS for this turn;
  // continuation reads without an explicit userQuery (or callers passing includePks: true) still query PKS.
  const includePks = options.includePks ?? !explicitUserQuery;
  const cognitive = hasRecallCue
    ? await resolveIntentFirstContextWithPks({
        controllerHome: ctx.controllerHome,
        query: explicitUserQuery,
        queryVariants: options.queryVariants,
        contextSignals: signals,
        ...(presentedIds ? { alreadyPresentedIds: presentedIds } : {}),
        explicitRepository: {
          repoId: repository.repoId,
          checkoutId: repository.activeCheckoutId,
          displayName: repository.displayName,
        },
        maxItems,
        maxBytes,
        ...(includePks && ctx.pksAdapter ? { pksAdapter: ctx.pksAdapter } : {}),
      })
    : undefined;

  let dedupedCount = cognitive?.suppressedAlreadyPresentedCount ?? 0;
  const merged: BoundedContextItem[] = [];
  let bytes = 0;
  const included = new Set<string>();
  const identity = (item: BoundedContextItem) => JSON.stringify([item.scope.kind, item.scope.id, item.memoryId]);

  for (const item of cognitive?.items ?? []) {
    const key = identity(item);
    if (included.has(key)) {
      dedupedCount += 1;
      continue;
    }
    const itemBytes = Buffer.byteLength(item.text, 'utf8') + 128;
    if (merged.length >= maxItems) break;
    if (bytes + itemBytes > maxBytes) continue;
    merged.push(item);
    bytes += itemBytes;
    included.add(key);
  }

  const remainingItems = Math.max(0, maxItems - merged.length);
  const remainingBytes = Math.max(0, maxBytes - bytes);
  const firstParty = activateContextualFirstPartyKnowledge({
    signals,
    scope,
    maxItems: Math.max(1, remainingItems),
    maxBytes: Math.max(1024, remainingBytes),
  });
  dedupedCount += firstParty.dedupedCount;

  for (const item of firstParty.items) {
    if (merged.length >= maxItems) break;
    const itemBytes = Buffer.byteLength(item.text, 'utf8') + 128;
    const key = identity(item);
    if (included.has(key)) {
      dedupedCount += 1;
      continue;
    }
    if (bytes + itemBytes > maxBytes) continue;
    merged.push(item);
    bytes += itemBytes;
    included.add(key);
  }

  const activeSignalKinds = cognitive?.activeSignalKinds ?? attentionCues.activeSignalKinds;
  return {
    advisoryOnly: true,
    signals: firstParty.signals,
    ...(activeSignalKinds.length ? { activeSignalKinds } : {}),
    items: merged,
    dedupedCount,
    packStatuses: firstParty.packStatuses,
    gaps: cognitive?.gaps ?? [],
  };
}
