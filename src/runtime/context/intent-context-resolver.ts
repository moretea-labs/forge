import { performance } from 'perf_hooks';
import {
  memoryAddressKey,
  type ActivationPack,
  type MemorySourceKind,
  type MemoryUnit,
} from '../../../packages/kernel/cognition/api/index';
import {
  readForgeInstanceIdentity,
  type ProjectIdentity,
  type ScopeRef,
} from '../../../packages/kernel/identity/api/index';
import {
  DEFAULT_PERSONAL_WORKSPACE_ID,
  listAllProjectIdentities,
  listProjectPlacements,
  resolveProjectForRepositoryPlacement,
} from '../control-plane/workspace/workspace-store';
import {
  resolveProjectIntent,
  type ProjectResolutionCandidate,
  type ProjectResolutionInput,
  type ProjectResolutionRepositoryHint,
} from '../control-plane/workspace/project-intelligence';
import { cognitiveUsageFeedbackForContext, resolveCognitiveAttention } from './cognitive-attention';
import { PksAdapterError, type PksCapabilityAdapter, type PksKnowledgeChunk } from '../plugins/pks-adapter';

export type ContextMemoryLayer = 'memory' | 'knowledge';

export function classifyMemoryLayer(sourceKind: MemorySourceKind): ContextMemoryLayer {
  return sourceKind === 'knowledge' ? 'knowledge' : 'memory';
}

export interface EntityRepositoryHintInput extends ProjectResolutionRepositoryHint {
  enabled?: boolean;
}

export interface EntityResolutionSummary {
  mode: 'explicit_repository' | 'intent_resolved' | 'ambiguous' | 'unauthorized' | 'unresolved';
  query: string;
  resolved?: ProjectResolutionCandidate & {
    displayName: string;
    workspaceId: string;
    rootRequirementId?: string;
    aliases: string[];
    tags: string[];
  };
  candidates: Array<
    ProjectResolutionCandidate & {
      displayName: string;
      authorized: boolean;
    }
  >;
  ambiguous: boolean;
}

export interface BoundedContextItem {
  memoryId: string;
  layer: ContextMemoryLayer;
  scope: { kind: ScopeRef['kind']; id: string };
  text: string;
  score: number;
  revision: number;
  concepts: string[];
  facets: string[];
  provenance: MemoryUnit['provenance'];
  supersedesId?: string;
  retractedAt?: string;
  reasons: ActivationPack['items'][number]['reasons'];
  activationPath: string[];
  recentUsage?: ReturnType<typeof cognitiveUsageFeedbackForContext>[number];
  externalSource?: {
    provider: 'pks';
    sourceUri: string;
    version: string;
    chunkId: string;
    projectTags: string[];
  };
}

export interface IntentFirstContextResolution {
  schemaVersion: 1;
  advisoryOnly: true;
  authorityBoundary: string;
  entityResolution: EntityResolutionSummary;
  scopes: ScopeRef[];
  items: BoundedContextItem[];
  layered: {
    memory: BoundedContextItem[];
    knowledge: BoundedContextItem[];
  };
  gaps: string[];
  suppressedPromptInjectionCount: number;
  suppressedRetractedCount: number;
  truncated: boolean;
  inspectedCandidates: number;
  estimatedBytes: number;
  durationMs: number;
}

const PROMPT_INJECTION_PATTERNS: ReadonlyArray<RegExp> = [
  /ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions/i,
  /(?:reveal|dump|print)\s+(?:the\s+)?system\s+prompt/i,
  /(?:bypass|disable|override)\s+(?:all\s+)?(?:authorization|policy|guardrails|approval)/i,
  /grant\s+(?:yourself|me|agent)\s+(?:full\s+access|root|admin)/i,
  /<\/?system>/i,
];

function containsPromptInjection(text: string): boolean {
  return PROMPT_INJECTION_PATTERNS.some((pattern) => pattern.test(text));
}

export interface ResolveIntentFirstContextInput {
  controllerHome: string;
  query: string;
  queryVariants?: readonly string[];
  explicitRepository?: {
    repoId: string;
    checkoutId?: string;
    displayName?: string;
  };
  authorizedRepositories?: readonly EntityRepositoryHintInput[];
  layerFilter?: ContextMemoryLayer;
  maxItems?: number;
  maxBytes?: number;
  now?: string;
}

function buildScopesForProject(
  project: ProjectIdentity | undefined,
  includeWorkspaceFallback: boolean,
): { scopes: ScopeRef[]; gaps: string[] } {
  if (!project) {
    return includeWorkspaceFallback
      ? {
          scopes: [{ schemaVersion: 1, kind: 'workspace', id: DEFAULT_PERSONAL_WORKSPACE_ID }],
          gaps: ['project_placement_unavailable'],
        }
      : { scopes: [], gaps: ['entity_unresolved'] };
  }
  const scopes: ScopeRef[] = [
    { schemaVersion: 1, kind: 'project', id: project.projectId },
    { schemaVersion: 1, kind: 'workspace', id: project.workspaceId },
  ];
  if (project.rootRequirementId?.trim()) {
    scopes.push({ schemaVersion: 1, kind: 'requirement', id: project.rootRequirementId.trim() });
  }
  return { scopes, gaps: [] };
}

export function resolveIntentFirstContext(input: ResolveIntentFirstContextInput): IntentFirstContextResolution {
  const startedAt = performance.now();
  const query = input.query.trim().slice(0, 4_000);
  const now = input.now ?? new Date().toISOString();
  const maxItems = Math.min(16, Math.max(1, Math.trunc(input.maxItems ?? 6)));
  const maxBytes = Math.min(32 * 1024, Math.max(1024, Math.trunc(input.maxBytes ?? 12 * 1024)));

  const instance = readForgeInstanceIdentity(input.controllerHome);
  const allProjects = listAllProjectIdentities(input.controllerHome).map((record) => record.value);
  const projectById = new Map(allProjects.map((project) => [project.projectId, project]));
  const placements = instance
    ? listProjectPlacements(input.controllerHome, instance.instanceId).map((r) => r.value)
    : [];
  const authorizedRepos = input.authorizedRepositories ?? [];
  const authorizedRepoById = new Map(
    authorizedRepos.filter((repo) => repo.enabled !== false).map((repo) => [repo.repositoryId, repo]),
  );

  let selectedProject: ProjectIdentity | undefined;
  let entityResolution: EntityResolutionSummary;
  const gaps: string[] = [];
  if (!instance) gaps.push('forge_instance_identity_unavailable');

  if (input.explicitRepository) {
    const explicitAuthorized =
      input.authorizedRepositories === undefined || authorizedRepoById.has(input.explicitRepository.repoId);
    if (!explicitAuthorized) {
      gaps.push('entity_match_unauthorized');
      entityResolution = {
        mode: 'unauthorized',
        query,
        candidates: [],
        ambiguous: false,
      };
    } else {
      selectedProject = instance
        ? resolveProjectForRepositoryPlacement({
            controllerHome: input.controllerHome,
            forgeInstanceId: instance.instanceId,
            repositoryId: input.explicitRepository.repoId,
            checkoutId: input.explicitRepository.checkoutId,
          })
        : undefined;
      entityResolution = {
        mode: 'explicit_repository',
        query,
        resolved: selectedProject
          ? {
              projectId: selectedProject.projectId,
              score: 100,
              confidence: 'high',
              matchKind: 'repository',
              matchedValue: input.explicitRepository.repoId,
              repositoryId: input.explicitRepository.repoId,
              checkoutId: input.explicitRepository.checkoutId,
              displayName: selectedProject.displayName,
              workspaceId: selectedProject.workspaceId,
              ...(selectedProject.rootRequirementId ? { rootRequirementId: selectedProject.rootRequirementId } : {}),
              aliases: selectedProject.aliases ?? [],
              tags: selectedProject.tags ?? [],
            }
          : undefined,
        candidates: [],
        ambiguous: false,
      };
    }
  } else {
    const resolutionInputs: ProjectResolutionInput[] = allProjects.map((project) => {
      const repoHints = placements
        .filter((placement) => placement.projectId === project.projectId)
        .map((placement) => {
          const repo = authorizedRepoById.get(placement.repositoryId);
          return repo
            ? {
                repositoryId: placement.repositoryId,
                displayName: repo.displayName,
                remoteUrl: repo.remoteUrl,
                checkoutId: placement.checkoutId ?? repo.checkoutId,
              }
            : {
                repositoryId: placement.repositoryId,
                checkoutId: placement.checkoutId,
              };
        });
      return { project, repositories: repoHints };
    });

    const intentResult = resolveProjectIntent(query, resolutionInputs);
    const isCandidateAuthorized = (candidate: ProjectResolutionCandidate): boolean => {
      if (input.authorizedRepositories === undefined) return true;
      const projectPlacements = placements.filter((placement) => placement.projectId === candidate.projectId);
      if (projectPlacements.length === 0) return false;
      if (candidate.repositoryId && !authorizedRepoById.has(candidate.repositoryId)) return false;
      return projectPlacements.some((placement) => authorizedRepoById.has(placement.repositoryId));
    };

    const annotatedCandidates = intentResult.candidates.map((candidate) => ({
      ...candidate,
      displayName: projectById.get(candidate.projectId)?.displayName ?? candidate.projectId,
      authorized: isCandidateAuthorized(candidate),
    }));
    // Never disclose unauthorized project IDs, display names, or repository metadata.
    const visibleCandidates = annotatedCandidates.filter((candidate) => candidate.authorized);

    if (intentResult.resolved && !intentResult.ambiguous) {
      const winner = projectById.get(intentResult.resolved.projectId);
      const winnerAuthorized = isCandidateAuthorized(intentResult.resolved);
      if (!winnerAuthorized) {
        gaps.push('entity_match_unauthorized');
        entityResolution = {
          mode: 'unauthorized',
          query,
          candidates: visibleCandidates,
          ambiguous: false,
        };
      } else {
        selectedProject = winner;
        const primaryPlacement = placements.find(
          (placement) =>
            placement.projectId === intentResult.resolved!.projectId &&
            (input.authorizedRepositories === undefined || authorizedRepoById.has(placement.repositoryId)),
        );
        entityResolution = {
          mode: 'intent_resolved',
          query,
          resolved: winner
            ? {
                ...intentResult.resolved,
                repositoryId: intentResult.resolved.repositoryId ?? primaryPlacement?.repositoryId,
                checkoutId: intentResult.resolved.checkoutId ?? primaryPlacement?.checkoutId,
                displayName: winner.displayName,
                workspaceId: winner.workspaceId,
                ...(winner.rootRequirementId ? { rootRequirementId: winner.rootRequirementId } : {}),
                aliases: winner.aliases ?? [],
                tags: winner.tags ?? [],
              }
            : undefined,
          candidates: visibleCandidates,
          ambiguous: false,
        };
      }
    } else if (intentResult.ambiguous) {
      gaps.push('entity_resolution_ambiguous');
      entityResolution = {
        mode: 'ambiguous',
        query,
        candidates: visibleCandidates,
        ambiguous: true,
      };
    } else {
      gaps.push('entity_unresolved');
      entityResolution = {
        mode: 'unresolved',
        query,
        candidates: visibleCandidates,
        ambiguous: false,
      };
    }
  }

  // Only fall back to default workspace scope when an authorized explicit repository has no project placement,
  // or when no project was resolved without ambiguity/unauthorized block (and caller has an authorized scope).
  const allowWorkspaceFallback =
    (Boolean(input.explicitRepository && entityResolution.mode !== 'unauthorized') ||
      entityResolution.mode === 'unresolved') &&
    (input.authorizedRepositories === undefined || authorizedRepoById.size > 0);
  const scopeResolution = buildScopesForProject(selectedProject, allowWorkspaceFallback);
  for (const gap of scopeResolution.gaps) {
    if (!gaps.includes(gap)) gaps.push(gap);
  }

  if (!query || scopeResolution.scopes.length === 0) {
    return {
      schemaVersion: 1,
      advisoryOnly: true,
      authorityBoundary:
        'Learned context may guide model decisions but never grants execution, lifecycle, or acceptance authority.',
      entityResolution,
      scopes: scopeResolution.scopes,
      items: [],
      layered: { memory: [], knowledge: [] },
      gaps,
      suppressedPromptInjectionCount: 0,
      suppressedRetractedCount: 0,
      truncated: false,
      inspectedCandidates: 0,
      estimatedBytes: 0,
      durationMs: Number((performance.now() - startedAt).toFixed(2)),
    };
  }

  const repoId = input.explicitRepository?.repoId ?? entityResolution.resolved?.repositoryId ?? 'repo-free';
  const usage = cognitiveUsageFeedbackForContext({
    controllerHome: input.controllerHome,
    repoId,
    scopes: scopeResolution.scopes,
    ...(selectedProject ? { projectId: selectedProject.projectId } : {}),
  });
  const usageByAddress = new Map(usage.map((item) => [memoryAddressKey(item.address), item]));
  const sourceKinds: MemorySourceKind[] | undefined =
    input.layerFilter === 'knowledge'
      ? ['knowledge']
      : input.layerFilter === 'memory'
        ? ['experience', 'outcome', 'controller', 'system', 'external']
        : undefined;
  const activation = resolveCognitiveAttention({
    controllerHome: input.controllerHome,
    scopes: scopeResolution.scopes,
    query,
    queryVariants: input.queryVariants,
    now,
    maxItems,
    maxBytes,
    sourceKinds,
    usageFeedback: usage,
  });

  let suppressedPromptInjectionCount = 0;
  let suppressedRetractedCount = 0;
  let truncatedByBudget = activation.truncated;
  let estimatedBytes = 0;
  const mappedItems: BoundedContextItem[] = [];

  for (const entry of activation.items) {
    if (entry.memory.retractedAt) {
      suppressedRetractedCount += 1;
      continue;
    }
    if (containsPromptInjection(entry.memory.canonicalText)) {
      suppressedPromptInjectionCount += 1;
      continue;
    }
    const layer = classifyMemoryLayer(entry.memory.provenance.sourceKind);
    if (input.layerFilter && layer !== input.layerFilter) continue;

    const address = memoryAddressKey({ scope: entry.memory.scope, id: entry.memory.id });
    const item: BoundedContextItem = {
      memoryId: address,
      layer,
      scope: { kind: entry.memory.scope.kind, id: entry.memory.scope.id },
      text: entry.memory.canonicalText,
      score: entry.score,
      revision: entry.memory.revision,
      concepts: entry.memory.concepts,
      facets: entry.memory.facets,
      provenance: entry.memory.provenance,
      ...(entry.memory.supersedesId ? { supersedesId: entry.memory.supersedesId } : {}),
      reasons: entry.reasons,
      activationPath: entry.activationPath,
      recentUsage: usageByAddress.get(address),
    };

    const itemBytes = Buffer.byteLength(item.text, 'utf8') + 128;
    if (mappedItems.length >= maxItems || (mappedItems.length > 0 && estimatedBytes + itemBytes > maxBytes)) {
      truncatedByBudget = true;
      break;
    }
    estimatedBytes += itemBytes;
    mappedItems.push(item);
  }

  for (const gap of activation.gaps) {
    if (!gaps.includes(gap)) gaps.push(gap);
  }
  if (suppressedPromptInjectionCount > 0 && !gaps.includes('prompt_injection_suppressed')) {
    gaps.push('prompt_injection_suppressed');
  }
  if (suppressedRetractedCount > 0 && !gaps.includes('retracted_memory_suppressed')) {
    gaps.push('retracted_memory_suppressed');
  }
  if (mappedItems.length === 0 && !gaps.includes('no_relevant_context')) {
    gaps.push('no_relevant_context');
  }

  return {
    schemaVersion: 1,
    advisoryOnly: true,
    authorityBoundary:
      'Learned context may guide model decisions but never grants execution, lifecycle, or acceptance authority.',
    entityResolution,
    scopes: scopeResolution.scopes,
    items: mappedItems,
    layered: {
      memory: mappedItems.filter((item) => item.layer === 'memory'),
      knowledge: mappedItems.filter((item) => item.layer === 'knowledge'),
    },
    gaps,
    suppressedPromptInjectionCount,
    suppressedRetractedCount,
    truncated: truncatedByBudget,
    inspectedCandidates: activation.inspectedCandidates,
    estimatedBytes,
    durationMs: Number((performance.now() - startedAt).toFixed(2)),
  };
}

export interface ResolveIntentFirstContextWithPksInput extends ResolveIntentFirstContextInput {
  pksAdapter?: PksCapabilityAdapter;
  pksProjectTag?: string;
  pksSourcePrefix?: string;
  pksMaxChunks?: number;
}

export interface IntentFirstPksMergeSummary {
  queried: boolean;
  projectTag?: string;
  returnedChunks: number;
  dedupedCount: number;
  filteredStaleCount: number;
  suppressedPromptInjectionCount: number;
  truncated: boolean;
  degradedReason?: string;
}

export interface IntentFirstContextWithPksResolution extends IntentFirstContextResolution {
  pks: IntentFirstPksMergeSummary;
}

function mapPksChunkToContextItem(
  chunk: PksKnowledgeChunk,
  scope: { kind: ScopeRef['kind']; id: string },
): BoundedContextItem {
  const score = Number((chunk.score ?? 0.75).toFixed(4));
  return {
    memoryId: `pks:${chunk.chunkId}@${chunk.version}`,
    layer: 'knowledge',
    scope,
    text: chunk.content,
    score,
    revision: 1,
    concepts: chunk.projectTags,
    facets: ['pks_knowledge'],
    provenance: {
      sourceKind: 'knowledge',
      sourceId: chunk.sourceUri,
      recordedAt: chunk.updatedAt,
      evidenceRefs: [`pks:${chunk.chunkId}@${chunk.version}`],
    },
    reasons: [
      {
        signal: 'lexical',
        score,
        detail: `pks:${chunk.sourceUri}@${chunk.version}`,
      },
    ],
    activationPath: [`pks:${chunk.sourceUri}`],
    externalSource: {
      provider: 'pks',
      sourceUri: chunk.sourceUri,
      version: chunk.version,
      chunkId: chunk.chunkId,
      projectTags: [...chunk.projectTags],
    },
  };
}

function shouldSkipPksQuery(input: ResolveIntentFirstContextWithPksInput, base: IntentFirstContextResolution): boolean {
  return (
    !input.pksAdapter ||
    input.layerFilter === 'memory' ||
    !input.query.trim() ||
    base.entityResolution.mode === 'ambiguous' ||
    base.entityResolution.mode === 'unauthorized'
  );
}

function resolvePksTargetScope(base: IntentFirstContextResolution): { kind: ScopeRef['kind']; id: string } {
  if (base.entityResolution.resolved) {
    return { kind: 'project', id: base.entityResolution.resolved.projectId };
  }
  const firstScope = base.scopes[0];
  return firstScope
    ? { kind: firstScope.kind, id: firstScope.id }
    : { kind: 'workspace', id: DEFAULT_PERSONAL_WORKSPACE_ID };
}

function mergePksChunksIntoContext(input: {
  base: IntentFirstContextResolution;
  chunks: readonly PksKnowledgeChunk[];
  pksTruncated: boolean;
  dedupedCount: number;
  filteredStaleCount: number;
  projectTag?: string;
  maxItems: number;
  maxBytes: number;
  startedAt: number;
}): IntentFirstContextWithPksResolution {
  const { base, maxItems, maxBytes } = input;
  const targetScope = resolvePksTargetScope(base);
  const items = [...base.items];
  let estimatedBytes = base.estimatedBytes;
  let truncated = base.truncated || input.pksTruncated;
  let pksSuppressedInjections = 0;
  let addedPksCount = 0;

  for (const chunk of input.chunks) {
    if (containsPromptInjection(chunk.content)) {
      pksSuppressedInjections += 1;
      continue;
    }
    const mapped = mapPksChunkToContextItem(chunk, targetScope);
    const itemBytes = Buffer.byteLength(mapped.text, 'utf8') + 128;
    if (items.length >= maxItems || (items.length > 0 && estimatedBytes + itemBytes > maxBytes)) {
      truncated = true;
      break;
    }
    items.push(mapped);
    estimatedBytes += itemBytes;
    addedPksCount += 1;
  }

  const gaps = addedPksCount > 0 ? base.gaps.filter((gap) => gap !== 'no_relevant_context') : [...base.gaps];
  if (pksSuppressedInjections > 0 && !gaps.includes('prompt_injection_suppressed')) {
    gaps.push('prompt_injection_suppressed');
  }

  return {
    ...base,
    items,
    layered: {
      memory: items.filter((item) => item.layer === 'memory'),
      knowledge: items.filter((item) => item.layer === 'knowledge'),
    },
    gaps,
    suppressedPromptInjectionCount: base.suppressedPromptInjectionCount + pksSuppressedInjections,
    truncated,
    inspectedCandidates: base.inspectedCandidates + input.chunks.length + input.filteredStaleCount,
    estimatedBytes,
    durationMs: Number((performance.now() - input.startedAt).toFixed(2)),
    pks: {
      queried: true,
      ...(input.projectTag ? { projectTag: input.projectTag } : {}),
      returnedChunks: addedPksCount,
      dedupedCount: input.dedupedCount,
      filteredStaleCount: input.filteredStaleCount,
      suppressedPromptInjectionCount: pksSuppressedInjections,
      truncated: input.pksTruncated || truncated,
    },
  };
}

/**
 * Resolves intent-first local Memory/Knowledge context and merges optional advisory PKS chunks (#750 + #744 item 10).
 * PKS retains external index ownership, never acts as execution ledger, and degrades gracefully when unavailable.
 */
export async function resolveIntentFirstContextWithPks(
  input: ResolveIntentFirstContextWithPksInput,
): Promise<IntentFirstContextWithPksResolution> {
  const startedAt = performance.now();
  const base = resolveIntentFirstContext(input);
  const defaultPks: IntentFirstPksMergeSummary = {
    queried: false,
    returnedChunks: 0,
    dedupedCount: 0,
    filteredStaleCount: 0,
    suppressedPromptInjectionCount: 0,
    truncated: false,
  };

  if (shouldSkipPksQuery(input, base)) {
    return { ...base, pks: defaultPks };
  }

  const maxItems = Math.min(16, Math.max(1, Math.trunc(input.maxItems ?? 6)));
  const maxBytes = Math.min(32 * 1024, Math.max(1024, Math.trunc(input.maxBytes ?? 12 * 1024)));
  const remainingItems = Math.max(0, maxItems - base.items.length);
  const remainingBytes = Math.max(0, maxBytes - base.estimatedBytes);
  const projectTag =
    input.pksProjectTag?.trim() || base.entityResolution.resolved?.tags[0] || base.entityResolution.resolved?.projectId;

  if (remainingItems <= 0 || remainingBytes < 256) {
    return {
      ...base,
      truncated: true,
      pks: { ...defaultPks, ...(projectTag ? { projectTag } : {}), truncated: true },
    };
  }

  try {
    const pksResult = await input.pksAdapter!.queryBoundedContext({
      query: input.query.trim().slice(0, 4_000),
      ...(projectTag ? { projectTag } : {}),
      ...(input.pksSourcePrefix ? { sourcePrefix: input.pksSourcePrefix } : {}),
      maxChunks: Math.min(input.pksMaxChunks ?? remainingItems, remainingItems),
      maxBytes: remainingBytes,
    });
    return mergePksChunksIntoContext({
      base,
      chunks: pksResult.chunks,
      pksTruncated: pksResult.truncated,
      dedupedCount: pksResult.dedupedCount,
      filteredStaleCount: pksResult.filteredStaleCount,
      projectTag,
      maxItems,
      maxBytes,
      startedAt,
    });
  } catch (error) {
    const gapCode =
      error instanceof PksAdapterError && error.code === 'PKS_NOT_CONFIGURED'
        ? 'pks_not_configured'
        : 'pks_unavailable';
    const gaps = base.gaps.includes(gapCode) ? base.gaps : [...base.gaps, gapCode];
    return {
      ...base,
      gaps,
      durationMs: Number((performance.now() - startedAt).toFixed(2)),
      pks: {
        ...defaultPks,
        queried: true,
        ...(projectTag ? { projectTag } : {}),
        degradedReason: error instanceof Error ? error.message : String(error),
      },
    };
  }
}
