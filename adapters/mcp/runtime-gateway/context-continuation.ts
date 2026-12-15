import type { MultiRepositoryMcpToolContext } from '../multi-repository';
import type { selected } from './shared-adapter';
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
  buildMultiSignalRecallQuery,
  buildWorkingContextSignals,
} from '../../../src/runtime/context/contextual-knowledge-activator';
import {
  resolveIntentFirstContextWithPks,
  type BoundedContextItem,
} from '../../../src/runtime/context/intent-context-resolver';

// Bounded in-memory session dedup cache (keyed by repoId + checkoutId) so
// repeated continuation/recall calls do not spam already-delivered knowledge.
const SESSION_PRESENTED_KNOWLEDGE = new Map<string, { ids: Set<string>; updatedAt: number }>();
const SESSION_DEDUP_TTL_MS = 30 * 60 * 1_000;

function presentedSetFor(sessionKey: string): Set<string> {
  const now = Date.now();
  const existing = SESSION_PRESENTED_KNOWLEDGE.get(sessionKey);
  if (existing && now - existing.updatedAt < SESSION_DEDUP_TTL_MS) {
    existing.updatedAt = now;
    return existing.ids;
  }
  const fresh = new Set<string>();
  SESSION_PRESENTED_KNOWLEDGE.set(sessionKey, { ids: fresh, updatedAt: now });
  if (SESSION_PRESENTED_KNOWLEDGE.size > 64) {
    for (const [key, entry] of SESSION_PRESENTED_KNOWLEDGE) {
      if (now - entry.updatedAt >= SESSION_DEDUP_TTL_MS) SESSION_PRESENTED_KNOWLEDGE.delete(key);
    }
  }
  return fresh;
}

export function resetContextualSessionDedup(sessionKey?: string): void {
  if (sessionKey) SESSION_PRESENTED_KNOWLEDGE.delete(sessionKey);
  else SESSION_PRESENTED_KNOWLEDGE.clear();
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
 * first-party knowledge packs under strict item/byte budgets and session dedup.
 */
export async function activateContextualKnowledgeForRepository(
  ctx: MultiRepositoryMcpToolContext,
  repository: ReturnType<typeof selected>,
  options: {
    userQuery?: string;
    queryVariants?: readonly string[];
    workingFiles?: string[];
    continuationProject?: RhContextContinuationProjectResult;
    maxItems?: number;
    maxBytes?: number;
    enableSessionDedup?: boolean;
  } = {},
): Promise<{
  advisoryOnly: true;
  signals: {
    techStack: string[];
    activeRootRequirementIds: string[];
    workingFileCount: number;
    queryTokenCount: number;
  };
  items: BoundedContextItem[];
  dedupedCount: number;
  packStatuses: Array<{ id: string; status: string; reason?: string }>;
  gaps: string[];
}> {
  const project = options.continuationProject ?? rhContextContinuationProject(ctx, repository);
  const sessionKey = `${ctx.controllerHome}:${repository.repoId}:${repository.activeCheckoutId}`;
  const presented = options.enableSessionDedup ? presentedSetFor(sessionKey) : undefined;
  const signals = buildWorkingContextSignals({
    controllerHome: ctx.controllerHome,
    repoId: repository.repoId,
    projectId: project.projectId,
    projectDisplayName: project.projectDisplayName ?? repository.displayName,
    projectTags: project.projectTags,
    repoRoot: repository.canonicalRoot,
    workingFiles: options.workingFiles,
    userQuery: options.userQuery,
    alreadyPresentedIds: presented,
  });

  const recallQuery = buildMultiSignalRecallQuery(signals);
  const maxItems = Math.min(8, Math.max(1, options.maxItems ?? 5));
  const maxBytes = Math.min(16 * 1024, Math.max(1024, options.maxBytes ?? 8 * 1024));

  const scope: ScopeRef = project.projectId
    ? { schemaVersion: 1, kind: 'project', id: project.projectId }
    : { schemaVersion: 1, kind: 'workspace', id: project.workspaceId ?? DEFAULT_PERSONAL_WORKSPACE_ID };

  const cognitive = recallQuery
    ? await resolveIntentFirstContextWithPks({
        controllerHome: ctx.controllerHome,
        query: recallQuery,
        queryVariants: options.queryVariants,
        explicitRepository: {
          repoId: repository.repoId,
          checkoutId: repository.activeCheckoutId,
          displayName: repository.displayName,
        },
        maxItems,
        maxBytes,
        ...(ctx.pksAdapter ? { pksAdapter: ctx.pksAdapter } : {}),
      })
    : undefined;

  let dedupedCount = 0;
  const merged: BoundedContextItem[] = [];
  let bytes = 0;

  for (const item of cognitive?.items ?? []) {
    const key = `${item.memoryId}@r${item.revision}`;
    if (presented?.has(key)) {
      dedupedCount += 1;
      continue;
    }
    const itemBytes = Buffer.byteLength(item.text, 'utf8') + 128;
    if (merged.length >= maxItems || (merged.length > 0 && bytes + itemBytes > maxBytes)) break;
    merged.push(item);
    bytes += itemBytes;
    presented?.add(key);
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
    if (merged.length > 0 && bytes + itemBytes > maxBytes) break;
    merged.push(item);
    bytes += itemBytes;
    presented?.add(item.memoryId);
  }

  return {
    advisoryOnly: true,
    signals: firstParty.signals,
    items: merged,
    dedupedCount,
    packStatuses: firstParty.packStatuses,
    gaps: cognitive?.gaps ?? [],
  };
}
