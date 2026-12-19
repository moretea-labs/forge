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
import { auditCognitiveMemory } from '../control-plane/persistence/cognition-store';
import { cognitiveUsageFeedbackForContext, resolveCognitiveAttention } from './cognitive-attention';
import {
  deriveContextAttentionCues,
  type ContextSignalKind,
  type WorkingContextSignals,
} from './contextual-knowledge-activator';
import { PksAdapterError, type PksCapabilityAdapter, type PksKnowledgeChunk } from '../plugins/pks-adapter';

export type ContextMemoryLayer = 'memory' | 'knowledge';

const KNOWLEDGE_LAYER_FACETS = new Set([
  'knowledge',
  'consolidated',
  'principle',
  'pattern',
  'procedure',
  'portability.portable',
  'design-system',
  'first-party-pack',
  'pks_knowledge',
]);

export function classifyMemoryLayer(
  sourceKind: MemorySourceKind,
  metadata?: { facets?: readonly string[]; scopeKind?: ScopeRef['kind'] },
): ContextMemoryLayer {
  if (sourceKind === 'knowledge') return 'knowledge';
  if (metadata?.scopeKind === 'workspace') return 'knowledge';
  if (metadata?.facets?.some((facet) => KNOWLEDGE_LAYER_FACETS.has(facet))) {
    return 'knowledge';
  }
  return 'memory';
}

const STANDING_CONSTRAINT_FACETS = new Set([
  'principle',
  'hard_constraint',
  'standing_constraint',
  'policy',
  'guardrail',
  'user_rule',
]);

const STANDING_CONSTRAINT_CONCEPTS = new Set([
  'user-execution-preference',
  'user-workflow-preference',
  'hard-constraint',
  'standing-rule',
]);

const STANDING_SCOPE_PRIORITY: Record<ScopeRef['kind'], number> = {
  requirement: 5,
  plan_step: 4,
  plan: 3,
  project: 2,
  workspace: 1,
};

export function isStandingConstraintMemory(memory: MemoryUnit, now?: string): boolean {
  if (memory.retractedAt) return false;
  if (now && memory.expiresAt && memory.expiresAt <= now) return false;
  if (memory.confidence < 0.85) return false;
  if (!memory.facets.includes('source.explicit_human')) return false;
  if (containsPromptInjection(memory.canonicalText)) return false;
  return (
    memory.facets.some((facet) => STANDING_CONSTRAINT_FACETS.has(facet)) ||
    memory.concepts.some((concept) => STANDING_CONSTRAINT_CONCEPTS.has(concept))
  );
}

export function collectStandingConstraints(input: {
  controllerHome: string;
  scopes: readonly ScopeRef[];
  now?: string;
  usageByAddress?: Map<string, ReturnType<typeof cognitiveUsageFeedbackForContext>[number]>;
  maxItems?: number;
  maxBytes?: number;
}): BoundedContextItem[] {
  if (input.scopes.length === 0) return [];
  const now = input.now ?? new Date().toISOString();
  const maxItems = Math.min(12, Math.max(1, Math.trunc(input.maxItems ?? 8)));
  const maxBytes = Math.min(16 * 1024, Math.max(512, Math.trunc(input.maxBytes ?? 4 * 1024)));

  const audit = auditCognitiveMemory(input.controllerHome, {
    scopes: input.scopes,
    facet: 'source.explicit_human',
    limit: 32,
  });

  const qualifying = audit.items
    .map((entry) => entry.memory)
    .filter((memory) => isStandingConstraintMemory(memory, now))
    .sort((left, right) => {
      const scopeDelta = (STANDING_SCOPE_PRIORITY[right.scope.kind] ?? 0) - (STANDING_SCOPE_PRIORITY[left.scope.kind] ?? 0);
      if (scopeDelta !== 0) return scopeDelta;
      if (right.utility !== left.utility) return right.utility - left.utility;
      if (right.confidence !== left.confidence) return right.confidence - left.confidence;
      const recordedDelta = right.provenance.recordedAt.localeCompare(left.provenance.recordedAt);
      if (recordedDelta !== 0) return recordedDelta;
      return left.id.localeCompare(right.id);
    });

  const items: BoundedContextItem[] = [];
  let estimatedBytes = 0;
  const seen = new Set<string>();

  for (const memory of qualifying) {
    const address = memoryAddressKey({ scope: memory.scope, id: memory.id });
    if (seen.has(address)) continue;
    seen.add(address);

    const layer = classifyMemoryLayer(memory.provenance.sourceKind, {
      facets: memory.facets,
      scopeKind: memory.scope.kind,
    });
    const item: BoundedContextItem = {
      memoryId: address,
      layer,
      scope: { kind: memory.scope.kind, id: memory.scope.id },
      text: memory.canonicalText,
      score: Number(memory.confidence.toFixed(3)),
      revision: memory.revision,
      concepts: memory.concepts,
      facets: memory.facets,
      provenance: memory.provenance,
      ...(memory.supersedesId ? { supersedesId: memory.supersedesId } : {}),
      reasons: [{ signal: 'confidence', score: memory.confidence, detail: 'standing_explicit_human_constraint' }],
      activationPath: [address],
      ...(input.usageByAddress?.get(address) ? { recentUsage: input.usageByAddress.get(address) } : {}),
    };

    const itemBytes = Buffer.byteLength(item.text, 'utf8') + 128;
    if (items.length >= maxItems || (items.length > 0 && estimatedBytes + itemBytes > maxBytes)) {
      break;
    }
    estimatedBytes += itemBytes;
    items.push(item);
  }

  return items;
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
  standingConstraints: BoundedContextItem[];
  layered: {
    memory: BoundedContextItem[];
    knowledge: BoundedContextItem[];
  };
  gaps: string[];
  suppressedPromptInjectionCount: number;
  suppressedRetractedCount: number;
  suppressedAlreadyPresentedCount?: number;
  activeSignalKinds?: ContextSignalKind[];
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
  seedConcepts?: readonly string[];
  contextSignals?: WorkingContextSignals;
  alreadyPresentedIds?: ReadonlySet<string> | readonly string[];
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
  if (project.workspaceId !== DEFAULT_PERSONAL_WORKSPACE_ID) {
    scopes.push({ schemaVersion: 1, kind: 'workspace', id: DEFAULT_PERSONAL_WORKSPACE_ID });
  }
  if (project.rootRequirementId?.trim()) {
    scopes.push({ schemaVersion: 1, kind: 'requirement', id: project.rootRequirementId.trim() });
  }
  return { scopes, gaps: [] };
}

interface ResolvedEntityStage {
  selectedProject?: ProjectIdentity;
  entityResolution: EntityResolutionSummary;
  gaps: string[];
}

function buildResolvedEntitySummary(
  project: ProjectIdentity,
  candidate: ProjectResolutionCandidate,
  repositoryId: string | undefined,
  checkoutId: string | undefined,
): NonNullable<EntityResolutionSummary['resolved']> {
  return {
    ...candidate,
    repositoryId,
    checkoutId,
    displayName: project.displayName,
    workspaceId: project.workspaceId,
    ...(project.rootRequirementId ? { rootRequirementId: project.rootRequirementId } : {}),
    aliases: project.aliases ?? [],
    tags: project.tags ?? [],
  };
}

function resolveExplicitRepositoryEntity(input: {
  controllerHome: string;
  query: string;
  explicitRepository: NonNullable<ResolveIntentFirstContextInput['explicitRepository']>;
  authorizedRepositories: ResolveIntentFirstContextInput['authorizedRepositories'];
  authorizedRepoById: Map<string, EntityRepositoryHintInput>;
  instanceId?: string;
}): ResolvedEntityStage {
  const authorized =
    input.authorizedRepositories === undefined || input.authorizedRepoById.has(input.explicitRepository.repoId);
  if (!authorized) {
    return {
      gaps: ['entity_match_unauthorized'],
      entityResolution: { mode: 'unauthorized', query: input.query, candidates: [], ambiguous: false },
    };
  }
  const selectedProject = input.instanceId
    ? resolveProjectForRepositoryPlacement({
        controllerHome: input.controllerHome,
        forgeInstanceId: input.instanceId,
        repositoryId: input.explicitRepository.repoId,
        checkoutId: input.explicitRepository.checkoutId,
      })
    : undefined;
  const candidate: ProjectResolutionCandidate = {
    projectId: selectedProject?.projectId ?? '',
    score: 100,
    confidence: 'high',
    matchKind: 'repository',
    matchedValue: input.explicitRepository.repoId,
  };
  return {
    selectedProject,
    gaps: [],
    entityResolution: {
      mode: 'explicit_repository',
      query: input.query,
      resolved: selectedProject
        ? buildResolvedEntitySummary(
            selectedProject,
            candidate,
            input.explicitRepository.repoId,
            input.explicitRepository.checkoutId,
          )
        : undefined,
      candidates: [],
      ambiguous: false,
    },
  };
}

function isCandidateAuthorized(
  candidate: ProjectResolutionCandidate,
  placements: ReturnType<typeof listProjectPlacements>[number]['value'][],
  authorizedRepositories: ResolveIntentFirstContextInput['authorizedRepositories'],
  authorizedRepoById: Map<string, EntityRepositoryHintInput>,
): boolean {
  if (authorizedRepositories === undefined) return true;
  const projectPlacements = placements.filter((placement) => placement.projectId === candidate.projectId);
  if (projectPlacements.length === 0) return false;
  if (candidate.repositoryId && !authorizedRepoById.has(candidate.repositoryId)) return false;
  return projectPlacements.some((placement) => authorizedRepoById.has(placement.repositoryId));
}

function buildResolutionInputs(
  allProjects: ProjectIdentity[],
  placements: ReturnType<typeof listProjectPlacements>[number]['value'][],
  authorizedRepoById: Map<string, EntityRepositoryHintInput>,
): ProjectResolutionInput[] {
  return allProjects.map((project) => ({
    project,
    repositories: placements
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
          : { repositoryId: placement.repositoryId, checkoutId: placement.checkoutId };
      }),
  }));
}

function resolveIntentMatchedEntity(input: {
  query: string;
  allProjects: ProjectIdentity[];
  projectById: Map<string, ProjectIdentity>;
  placements: ReturnType<typeof listProjectPlacements>[number]['value'][];
  authorizedRepositories: ResolveIntentFirstContextInput['authorizedRepositories'];
  authorizedRepoById: Map<string, EntityRepositoryHintInput>;
}): ResolvedEntityStage {
  const resolutionInputs = buildResolutionInputs(input.allProjects, input.placements, input.authorizedRepoById);
  const intentResult = resolveProjectIntent(input.query, resolutionInputs);
  // Never disclose unauthorized project IDs, display names, or repository metadata.
  const visibleCandidates = intentResult.candidates
    .map((candidate) => ({
      ...candidate,
      displayName: input.projectById.get(candidate.projectId)?.displayName ?? candidate.projectId,
      authorized: isCandidateAuthorized(
        candidate,
        input.placements,
        input.authorizedRepositories,
        input.authorizedRepoById,
      ),
    }))
    .filter((candidate) => candidate.authorized);

  if (intentResult.resolved && !intentResult.ambiguous) {
    const winner = input.projectById.get(intentResult.resolved.projectId);
    const winnerAuthorized = isCandidateAuthorized(
      intentResult.resolved,
      input.placements,
      input.authorizedRepositories,
      input.authorizedRepoById,
    );
    if (!winnerAuthorized) {
      return {
        gaps: ['entity_match_unauthorized'],
        entityResolution: { mode: 'unauthorized', query: input.query, candidates: visibleCandidates, ambiguous: false },
      };
    }
    const primaryPlacement = input.placements.find(
      (placement) =>
        placement.projectId === intentResult.resolved!.projectId &&
        (input.authorizedRepositories === undefined || input.authorizedRepoById.has(placement.repositoryId)),
    );
    return {
      selectedProject: winner,
      gaps: [],
      entityResolution: {
        mode: 'intent_resolved',
        query: input.query,
        resolved: winner
          ? buildResolvedEntitySummary(
              winner,
              intentResult.resolved,
              intentResult.resolved.repositoryId ?? primaryPlacement?.repositoryId,
              intentResult.resolved.checkoutId ?? primaryPlacement?.checkoutId,
            )
          : undefined,
        candidates: visibleCandidates,
        ambiguous: false,
      },
    };
  }

  if (intentResult.ambiguous) {
    return {
      gaps: ['entity_resolution_ambiguous'],
      entityResolution: { mode: 'ambiguous', query: input.query, candidates: visibleCandidates, ambiguous: true },
    };
  }
  return {
    gaps: ['entity_unresolved'],
    entityResolution: { mode: 'unresolved', query: input.query, candidates: visibleCandidates, ambiguous: false },
  };
}

function normalizePresentedIds(
  ids?: ReadonlySet<string> | readonly string[],
): ReadonlySet<string> | undefined {
  if (!ids) return undefined;
  const set = ids instanceof Set ? ids : new Set(ids);
  return set.size > 0 ? set : undefined;
}

function collectBoundedContextItems(input: {
  activation: ActivationPack;
  usageByAddress: Map<string, ReturnType<typeof cognitiveUsageFeedbackForContext>[number]>;
  layerFilter?: ContextMemoryLayer;
  alreadyPresentedIds?: ReadonlySet<string>;
  maxItems: number;
  maxBytes: number;
}): {
  items: BoundedContextItem[];
  suppressedPromptInjectionCount: number;
  suppressedRetractedCount: number;
  suppressedAlreadyPresentedCount: number;
  truncated: boolean;
  estimatedBytes: number;
} {
  let suppressedPromptInjectionCount = 0;
  let suppressedRetractedCount = 0;
  let suppressedAlreadyPresentedCount = 0;
  let truncated = input.activation.truncated;
  let estimatedBytes = 0;
  const items: BoundedContextItem[] = [];

  for (const entry of input.activation.items) {
    if (entry.memory.retractedAt) {
      suppressedRetractedCount += 1;
      continue;
    }
    if (containsPromptInjection(entry.memory.canonicalText)) {
      suppressedPromptInjectionCount += 1;
      continue;
    }
    const address = memoryAddressKey({ scope: entry.memory.scope, id: entry.memory.id });
    if (input.alreadyPresentedIds && (input.alreadyPresentedIds.has(address) || input.alreadyPresentedIds.has(entry.memory.id))) {
      suppressedAlreadyPresentedCount += 1;
      continue;
    }
    const layer = classifyMemoryLayer(entry.memory.provenance.sourceKind, {
      facets: entry.memory.facets,
      scopeKind: entry.memory.scope.kind,
    });
    if (input.layerFilter && layer !== input.layerFilter) continue;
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
      recentUsage: input.usageByAddress.get(address),
    };

    const itemBytes = Buffer.byteLength(item.text, 'utf8') + 128;
    if (items.length >= input.maxItems || (items.length > 0 && estimatedBytes + itemBytes > input.maxBytes)) {
      truncated = true;
      break;
    }
    estimatedBytes += itemBytes;
    items.push(item);
  }

  return { items, suppressedPromptInjectionCount, suppressedRetractedCount, suppressedAlreadyPresentedCount, truncated, estimatedBytes };
}

function appendUniqueGap(gaps: string[], gap: string): void {
  if (!gaps.includes(gap)) gaps.push(gap);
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
  const authorizedRepoById = new Map(
    (input.authorizedRepositories ?? [])
      .filter((repo) => repo.enabled !== false)
      .map((repo) => [repo.repositoryId, repo]),
  );

  const gaps: string[] = instance ? [] : ['forge_instance_identity_unavailable'];
  const entityStage = input.explicitRepository
    ? resolveExplicitRepositoryEntity({
        controllerHome: input.controllerHome,
        query,
        explicitRepository: input.explicitRepository,
        authorizedRepositories: input.authorizedRepositories,
        authorizedRepoById,
        instanceId: instance?.instanceId,
      })
    : resolveIntentMatchedEntity({
        query,
        allProjects,
        projectById,
        placements,
        authorizedRepositories: input.authorizedRepositories,
        authorizedRepoById,
      });
  for (const gap of entityStage.gaps) appendUniqueGap(gaps, gap);

  const allowWorkspaceFallback =
    (Boolean(input.explicitRepository && entityStage.entityResolution.mode !== 'unauthorized') ||
      entityStage.entityResolution.mode === 'unresolved') &&
    (input.authorizedRepositories === undefined || authorizedRepoById.size > 0);
  const scopeResolution = buildScopesForProject(entityStage.selectedProject, allowWorkspaceFallback);
  for (const gap of scopeResolution.gaps) appendUniqueGap(gaps, gap);

  const presentedIds = normalizePresentedIds(
    input.alreadyPresentedIds ?? input.contextSignals?.alreadyPresentedIds,
  );
  const derivedCues =
    input.contextSignals || input.seedConcepts?.length
      ? deriveContextAttentionCues(input.contextSignals, {
          explicitQuery: query,
          explicitQueryVariants: input.queryVariants,
          explicitSeedConcepts: input.seedConcepts,
        })
      : undefined;
  const hasRecallCue = Boolean(query || derivedCues?.primaryQuery || derivedCues?.seedConcepts.length);

  const authorityBoundary =
    'Learned context may guide model decisions but never grants execution, lifecycle, or acceptance authority.';
  if (!hasRecallCue || scopeResolution.scopes.length === 0) {
    const standingConstraints =
      scopeResolution.scopes.length > 0
        ? collectStandingConstraints({ controllerHome: input.controllerHome, scopes: scopeResolution.scopes, now })
        : [];
    return {
      schemaVersion: 1,
      advisoryOnly: true,
      authorityBoundary,
      entityResolution: entityStage.entityResolution,
      scopes: scopeResolution.scopes,
      items: [],
      standingConstraints,
      layered: { memory: [], knowledge: [] },
      gaps,
      suppressedPromptInjectionCount: 0,
      suppressedRetractedCount: 0,
      ...(presentedIds ? { suppressedAlreadyPresentedCount: 0 } : {}),
      ...(derivedCues?.activeSignalKinds.length ? { activeSignalKinds: derivedCues.activeSignalKinds } : {}),
      truncated: false,
      inspectedCandidates: 0,
      estimatedBytes: 0,
      durationMs: Number((performance.now() - startedAt).toFixed(2)),
    };
  }

  const repoId = input.explicitRepository?.repoId ?? entityStage.entityResolution.resolved?.repositoryId ?? 'repo-free';
  const usage = cognitiveUsageFeedbackForContext({
    controllerHome: input.controllerHome,
    repoId,
    scopes: scopeResolution.scopes,
    ...(entityStage.selectedProject ? { projectId: entityStage.selectedProject.projectId } : {}),
  });
  const usageByAddress = new Map(usage.map((item) => [memoryAddressKey(item.address), item]));
  const extraForDedup = presentedIds ? presentedIds.size : 0;
  const fetchMaxItems = Math.min(32, (input.layerFilter ? maxItems * 2 : maxItems) + extraForDedup);
  const fetchMaxBytes = Math.min(64 * 1024, (input.layerFilter ? maxBytes * 2 : maxBytes) + extraForDedup * 1024);
  // Filter by multi-signal classifyMemoryLayer before budget packing so knowledge-only
  // queries never starve behind high-scoring memory items while still retaining
  // consolidated/portable knowledge whose provenance.sourceKind is 'system' or 'controller'.
  const layerMemoryFilter = input.layerFilter
    ? (memory: MemoryUnit) =>
        classifyMemoryLayer(memory.provenance.sourceKind, {
          facets: memory.facets,
          scopeKind: memory.scope.kind,
        }) === input.layerFilter
    : undefined;
  const activation = resolveCognitiveAttention({
    controllerHome: input.controllerHome,
    scopes: scopeResolution.scopes,
    query,
    queryVariants: input.queryVariants,
    seedConcepts: input.seedConcepts,
    ...(input.contextSignals ? { contextSignals: { ...input.contextSignals, alreadyPresentedIds: undefined } } : {}),
    now,
    maxItems: fetchMaxItems,
    maxBytes: fetchMaxBytes,
    usageFeedback: usage,
    ...(layerMemoryFilter ? { memoryFilter: layerMemoryFilter } : {}),
  });

  const collected = collectBoundedContextItems({
    activation,
    usageByAddress,
    layerFilter: input.layerFilter,
    alreadyPresentedIds: presentedIds,
    maxItems,
    maxBytes,
  });
  for (const gap of activation.gaps) appendUniqueGap(gaps, gap);
  if (collected.suppressedPromptInjectionCount > 0) appendUniqueGap(gaps, 'prompt_injection_suppressed');
  if (collected.suppressedRetractedCount > 0) appendUniqueGap(gaps, 'retracted_memory_suppressed');
  if (collected.items.length === 0) appendUniqueGap(gaps, 'no_relevant_context');

  const standingConstraints = collectStandingConstraints({
    controllerHome: input.controllerHome,
    scopes: scopeResolution.scopes,
    now,
    usageByAddress,
  });

  return {
    schemaVersion: 1,
    advisoryOnly: true,
    authorityBoundary,
    entityResolution: entityStage.entityResolution,
    scopes: scopeResolution.scopes,
    items: collected.items,
    standingConstraints,
    layered: {
      memory: collected.items.filter((item) => item.layer === 'memory'),
      knowledge: collected.items.filter((item) => item.layer === 'knowledge'),
    },
    gaps,
    suppressedPromptInjectionCount: collected.suppressedPromptInjectionCount,
    suppressedRetractedCount: collected.suppressedRetractedCount,
    ...(presentedIds ? { suppressedAlreadyPresentedCount: collected.suppressedAlreadyPresentedCount } : {}),
    ...(derivedCues?.activeSignalKinds.length ? { activeSignalKinds: derivedCues.activeSignalKinds } : {}),
    truncated: collected.truncated,
    inspectedCandidates: activation.inspectedCandidates,
    estimatedBytes: collected.estimatedBytes,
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

function resolveEffectivePksQuery(input: ResolveIntentFirstContextWithPksInput): string {
  const explicit = input.query.trim();
  if (explicit) return explicit.slice(0, 4_000);
  if (!input.contextSignals) return '';
  return deriveContextAttentionCues(input.contextSignals, {
    explicitQuery: explicit,
    explicitQueryVariants: input.queryVariants,
    explicitSeedConcepts: input.seedConcepts,
  })
    .primaryQuery.trim()
    .slice(0, 4_000);
}

function shouldSkipPksQuery(
  input: ResolveIntentFirstContextWithPksInput,
  base: IntentFirstContextResolution,
  effectiveQuery: string,
): boolean {
  return (
    !input.pksAdapter ||
    input.layerFilter === 'memory' ||
    !effectiveQuery ||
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
  alreadyPresentedIds?: ReadonlySet<string>;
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
  let pksPresentedDeduped = 0;
  let addedPksCount = 0;

  for (const chunk of input.chunks) {
    if (containsPromptInjection(chunk.content)) {
      pksSuppressedInjections += 1;
      continue;
    }
    const mapped = mapPksChunkToContextItem(chunk, targetScope);
    if (
      input.alreadyPresentedIds &&
      (input.alreadyPresentedIds.has(mapped.memoryId) || input.alreadyPresentedIds.has(chunk.chunkId))
    ) {
      pksPresentedDeduped += 1;
      continue;
    }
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
      dedupedCount: input.dedupedCount + pksPresentedDeduped,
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

  const effectivePksQuery = resolveEffectivePksQuery(input);
  if (shouldSkipPksQuery(input, base, effectivePksQuery)) {
    return { ...base, pks: defaultPks };
  }

  const maxItems = Math.min(16, Math.max(1, Math.trunc(input.maxItems ?? 6)));
  const maxBytes = Math.min(32 * 1024, Math.max(1024, Math.trunc(input.maxBytes ?? 12 * 1024)));
  const remainingItems = Math.max(0, maxItems - base.items.length);
  const remainingBytes = Math.max(0, maxBytes - base.estimatedBytes);
  const projectTag =
    input.pksProjectTag?.trim() || base.entityResolution.resolved?.tags[0] || base.entityResolution.resolved?.projectId;
  const presentedIds = normalizePresentedIds(
    input.alreadyPresentedIds ?? input.contextSignals?.alreadyPresentedIds,
  );

  if (remainingItems <= 0 || remainingBytes < 256) {
    return {
      ...base,
      truncated: true,
      pks: { ...defaultPks, ...(projectTag ? { projectTag } : {}), truncated: true },
    };
  }

  try {
    const pksResult = await input.pksAdapter!.queryBoundedContext({
      query: effectivePksQuery,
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
      alreadyPresentedIds: presentedIds,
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
