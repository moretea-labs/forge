import type { ScopeRef } from '../../../packages/kernel/identity/api/index';
import {
  memoryAddressKey,
  parseMemoryAddressKey,
  type ActivationPack,
  type CognitiveUsageFeedback,
  type MemorySourceKind,
  type MemoryUnit,
} from '../../../packages/kernel/cognition/api/index';
import {
  activateCognitiveMemory,
  readCognitiveUsageFeedback,
} from '../control-plane/persistence/cognition-store';
import { deriveContextAttentionCues, type WorkingContextSignals } from './contextual-knowledge-activator';

/**
 * Usage truth comes only from explicit direct learning_feedback observations.
 */
export function cognitiveUsageFeedbackForContext(input: {
  controllerHome: string;
  repoId: string;
  scopes: readonly ScopeRef[];
  projectId?: string;
}): CognitiveUsageFeedback[] {
  const allowedScopes = new Set(input.scopes.map(scope => `${scope.kind}:${scope.id}`));
  const feedback = new Map<string, CognitiveUsageFeedback>();

  for (const direct of readCognitiveUsageFeedback(input.controllerHome, input.scopes)) {
    const key = memoryAddressKey(direct.address);
    const current = feedback.get(key) ?? {
      address: direct.address,
      usedCount: 0,
      rejectedCount: 0,
      conflictCount: 0,
      staleCount: 0,
    };
    current.usedCount += direct.usedCount;
    current.rejectedCount += direct.rejectedCount;
    current.conflictCount += direct.conflictCount;
    current.staleCount += direct.staleCount;
    feedback.set(key, current);
  }

  return [...feedback.values()]
    .sort((left, right) => memoryAddressKey(left.address).localeCompare(memoryAddressKey(right.address)))
    .slice(0, 256);
}

function normalizePresentedIds(
  ids?: ReadonlySet<string> | readonly string[],
): ReadonlySet<string> | undefined {
  if (!ids) return undefined;
  const set = ids instanceof Set ? ids : new Set(ids);
  return set.size > 0 ? set : undefined;
}

/** One bounded advisory resolver used at every meaningful task boundary. */
export function resolveCognitiveAttention(input: {
  controllerHome: string;
  scopes: readonly ScopeRef[];
  query: string;
  now: string;
  queryVariants?: readonly string[];
  seedConcepts?: readonly string[];
  contextSignals?: WorkingContextSignals;
  alreadyPresentedIds?: ReadonlySet<string> | readonly string[];
  transientMemories?: readonly MemoryUnit[];
  usageFeedback?: readonly CognitiveUsageFeedback[];
  maxItems?: number;
  maxBytes?: number;
  sourceKinds?: readonly MemorySourceKind[];
  memoryFilter?: (memory: MemoryUnit) => boolean;
}): ActivationPack {
  const cues =
    input.contextSignals || input.seedConcepts?.length
      ? deriveContextAttentionCues(input.contextSignals, {
          explicitQuery: input.query,
          explicitQueryVariants: input.queryVariants,
          explicitSeedConcepts: input.seedConcepts,
        })
      : undefined;

  const effectiveQuery = cues ? cues.primaryQuery : input.query;
  const effectiveVariants = cues
    ? cues.queryVariants.length > 0
      ? cues.queryVariants
      : undefined
    : input.queryVariants;
  const effectiveSeedConcepts =
    cues && cues.seedConcepts.length > 0
      ? cues.seedConcepts
      : input.seedConcepts?.length
        ? [...input.seedConcepts]
        : undefined;

  const requestedMaxItems = input.maxItems ?? 6;
  const requestedMaxBytes = input.maxBytes ?? 12 * 1024;
  const presentedSet = normalizePresentedIds(
    input.alreadyPresentedIds ?? input.contextSignals?.alreadyPresentedIds,
  );
  const fetchMaxItems = presentedSet
    ? Math.min(32, requestedMaxItems + presentedSet.size)
    : requestedMaxItems;
  const fetchMaxBytes = presentedSet
    ? Math.min(64 * 1024, requestedMaxBytes + presentedSet.size * 1024)
    : requestedMaxBytes;

  const pack = activateCognitiveMemory(input.controllerHome, input.scopes, effectiveQuery, {
    now: input.now,
    maxItems: fetchMaxItems,
    maxCandidates: input.memoryFilter ? 128 : 64,
    maxGraphDepth: 1,
    maxBytes: fetchMaxBytes,
    minCueScore: 0.12,
    queryVariants: effectiveVariants,
    ...(effectiveSeedConcepts ? { seedConcepts: effectiveSeedConcepts } : {}),
    transientMemories: input.transientMemories ?? [],
    usageFeedback: input.usageFeedback ?? [],
    sourceKinds: input.sourceKinds,
    ...(input.memoryFilter ? { memoryFilter: input.memoryFilter } : {}),
    // Scope is a relevance prior only. Every reachable scope contributes candidates.
    scopePriors: { requirement: 0.1, plan_step: 0.08, plan: 0.07, project: 0.05, workspace: 0 },
  });

  if (!presentedSet) return pack;

  const items: ActivationPack['items'] = [];
  let bytes = 0;
  let truncated = pack.truncated;
  for (const item of pack.items) {
    const address = memoryAddressKey({ scope: item.memory.scope, id: item.memory.id });
    if (presentedSet.has(address) || presentedSet.has(item.memory.id)) {
      continue;
    }
    const itemBytes = Buffer.byteLength(item.memory.canonicalText, 'utf8') + 128;
    if (items.length >= requestedMaxItems || (items.length > 0 && bytes + itemBytes > requestedMaxBytes)) {
      truncated = true;
      break;
    }
    bytes += itemBytes;
    items.push(item);
  }

  return {
    ...pack,
    items,
    truncated,
  };
}

/** Compact model-facing projection; no project knowledge, lifecycle facts, or execution authority. */
export function renderCognitiveAttention(pack: ActivationPack | undefined): string | undefined {
  if (!pack || (pack.items.length === 0 && pack.gaps.length === 0)) return undefined;
  return JSON.stringify({
    schemaVersion: 1,
    advisoryOnly: true,
    authorityBoundary: 'Cognition may guide judgement but never grants execution, lifecycle, or acceptance authority.',
    items: pack.items.map(item => ({
      memory_address: memoryAddressKey({ scope: item.memory.scope, id: item.memory.id }),
      scope: { kind: item.memory.scope.kind, id: item.memory.scope.id },
      text: item.memory.canonicalText,
      concepts: item.memory.concepts,
    })),
    gaps: pack.gaps,
  });
}
