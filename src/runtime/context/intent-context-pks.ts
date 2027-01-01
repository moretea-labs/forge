import { performance } from 'perf_hooks';
import type { ScopeRef } from '../../../packages/kernel/identity/api/index';
import { DEFAULT_PERSONAL_WORKSPACE_ID } from '../control-plane/workspace/workspace-store';
import { PksAdapterError, type PksCapabilityAdapter, type PksKnowledgeChunk } from '../plugins/pks-adapter';
import { deriveContextAttentionCues, type WorkingContextSignals } from './contextual-knowledge-activator';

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

export interface PksMergeContextItemLike {
  memoryId: string;
  layer: 'memory' | 'knowledge';
  scope: { kind: ScopeRef['kind']; id: string };
  text: string;
  score: number;
  revision: number;
  concepts: string[];
  facets: string[];
  provenance: {
    sourceKind: 'knowledge' | string;
    sourceId: string;
    recordedAt: string;
    evidenceRefs: string[];
  };
  reasons: Array<{
    signal: 'lexical' | string;
    score: number;
    detail: string;
  }>;
  activationPath: string[];
  externalSource?: {
    provider: 'pks';
    sourceUri: string;
    version: string;
    chunkId: string;
    projectTags: string[];
  };
}

export interface PksMergeInputLike {
  query: string;
  queryVariants?: readonly string[];
  seedConcepts?: readonly string[];
  contextSignals?: WorkingContextSignals;
  layerFilter?: 'all' | 'memory' | 'knowledge';
  maxItems?: number;
  maxBytes?: number;
  pksAdapter?: PksCapabilityAdapter;
  pksProjectTag?: string;
  pksSourcePrefix?: string;
  pksMaxChunks?: number;
}

export interface PksMergeBaseLike<TItem extends { memoryId: string; layer: 'memory' | 'knowledge' }> {
  entityResolution: {
    mode: string;
    resolved?: {
      projectId: string;
      tags: string[];
    };
  };
  scopes: ScopeRef[];
  items: TItem[];
  layered: {
    memory: TItem[];
    knowledge: TItem[];
  };
  gaps: string[];
  suppressedPromptInjectionCount: number;
  truncated: boolean;
  inspectedCandidates: number;
  estimatedBytes: number;
  durationMs: number;
}

function mapPksChunkToContextItem(
  chunk: PksKnowledgeChunk,
  scope: { kind: ScopeRef['kind']; id: string },
): PksMergeContextItemLike {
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

function resolveEffectivePksQuery(input: PksMergeInputLike): string {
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

function shouldSkipPksQuery<TItem extends { memoryId: string; layer: 'memory' | 'knowledge' }>(
  input: PksMergeInputLike,
  base: PksMergeBaseLike<TItem>,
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

function resolvePksTargetScope<TItem extends { memoryId: string; layer: 'memory' | 'knowledge' }>(
  base: PksMergeBaseLike<TItem>,
): { kind: ScopeRef['kind']; id: string } {
  if (base.entityResolution.resolved) {
    return { kind: 'project', id: base.entityResolution.resolved.projectId };
  }
  const firstScope = base.scopes[0];
  return firstScope
    ? { kind: firstScope.kind, id: firstScope.id }
    : { kind: 'workspace', id: DEFAULT_PERSONAL_WORKSPACE_ID };
}

function mergePksChunksIntoContext<
  TItem extends { memoryId: string; layer: 'memory' | 'knowledge' },
  TBase extends PksMergeBaseLike<TItem>,
>(input: {
  base: TBase;
  chunks: readonly PksKnowledgeChunk[];
  pksTruncated: boolean;
  dedupedCount: number;
  filteredStaleCount: number;
  projectTag?: string;
  alreadyPresentedIds?: ReadonlySet<string>;
  maxItems: number;
  maxBytes: number;
  startedAt: number;
  containsPromptInjection: (text: string) => boolean;
}): TBase & { pks: IntentFirstPksMergeSummary } {
  const { base, maxItems, maxBytes } = input;
  const targetScope = resolvePksTargetScope(base);
  const items = [...base.items];
  let estimatedBytes = base.estimatedBytes;
  let truncated = base.truncated || input.pksTruncated;
  let pksSuppressedInjections = 0;
  let pksPresentedDeduped = 0;
  let addedPksCount = 0;

  for (const chunk of input.chunks) {
    if (input.containsPromptInjection(chunk.content)) {
      pksSuppressedInjections += 1;
      continue;
    }
    const mapped = mapPksChunkToContextItem(chunk, targetScope) as unknown as TItem;
    if (
      input.alreadyPresentedIds &&
      (input.alreadyPresentedIds.has(mapped.memoryId) || input.alreadyPresentedIds.has(chunk.chunkId))
    ) {
      pksPresentedDeduped += 1;
      continue;
    }
    const itemBytes = Buffer.byteLength(chunk.content, 'utf8') + 128;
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

export async function mergePksContextResolution<
  TItem extends { memoryId: string; layer: 'memory' | 'knowledge' },
  TBase extends PksMergeBaseLike<TItem>,
>(deps: {
  input: PksMergeInputLike;
  base: TBase;
  startedAt: number;
  presentedIds?: ReadonlySet<string>;
  containsPromptInjection: (text: string) => boolean;
}): Promise<TBase & { pks: IntentFirstPksMergeSummary }> {
  const { input, base, startedAt, presentedIds } = deps;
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
      containsPromptInjection: deps.containsPromptInjection,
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
