import type { ScopeRef } from '../../identity/api/index';
import {
  cognitiveTerms,
  memoryAddressKey,
  memoryAddressLabel,
  memoryAddressOf,
  type ActivationItem,
  type ActivationPack,
  type ActivationReason,
  type MemoryAddress,
  type MemoryEdge,
  type MemorySourceKind,
  type MemoryUnit,
} from '../domain/memory';

export interface CognitiveReadPort {
  readByIds(scopes: readonly ScopeRef[], ids: readonly string[]): MemoryUnit[];
  readByAddresses(addresses: readonly MemoryAddress[]): MemoryUnit[];
  exactByConcept(
    scopes: readonly ScopeRef[],
    concepts: readonly string[],
    limit: number,
    activeAt?: string,
  ): MemoryUnit[];
  lexical(scopes: readonly ScopeRef[], terms: readonly string[], limit: number, activeAt?: string): MemoryUnit[];
  neighbors(
    seeds: readonly MemoryAddress[],
    limit: number,
    activeAt?: string,
  ): Array<{ edge: MemoryEdge; from: MemoryAddress; memory: MemoryUnit }>;
}

export interface CognitiveUsageFeedback {
  address: MemoryAddress;
  usedCount: number;
  rejectedCount: number;
  conflictCount: number;
  staleCount: number;
}

export interface ActivationOptions {
  rankAdjustment?: (memory: MemoryUnit) => number;
  maxItems?: number;
  maxCandidates?: number;
  maxGraphDepth?: number;
  maxBytes?: number;
  /** Optional associative-cue floor for opportunistic recall. Explicit audits may leave it unset. */
  minCueScore?: number;
  now?: string;
  /** Model-authored equivalent searches (such as a translation), not inferred by Forge. */
  queryVariants?: readonly string[];
  seedMemoryIds?: string[];
  seedConcepts?: string[];
  transientMemories?: readonly MemoryUnit[];
  /** Rebuildable retrieval feedback derived from explicit learning_feedback observations. */
  usageFeedback?: readonly CognitiveUsageFeedback[];
  /** Small relevance prior; all scopes still compete in one candidate set. */
  scopePriors?: Partial<Record<ScopeRef['kind'], number>>;
  /** Optional sourceKind filter applied before maxItems/maxBytes budget packing. */
  sourceKinds?: readonly MemorySourceKind[];
  /** Optional predicate applied before maxItems/maxBytes budget packing (e.g. layer filtering). */
  memoryFilter?: (memory: MemoryUnit) => boolean;
}

const DEFAULT_ITEMS = 16;
const DEFAULT_CANDIDATES = 96;
const DEFAULT_GRAPH_DEPTH = 2;
const DEFAULT_BYTES = 24 * 1024;

function bounded(value: number | undefined, fallback: number, maximum: number): number {
  if (value !== undefined && (!Number.isFinite(value) || value < 1))
    throw new Error('COGNITION_ACTIVATION_BUDGET_INVALID');
  return Math.min(Math.floor(value ?? fallback), maximum);
}

function boundedUnitScore(value: number | undefined, label: string): number {
  if (value === undefined) return 0;
  if (!Number.isFinite(value) || value < 0 || value > 1) throw new Error(`COGNITION_${label}_INVALID`);
  return value;
}

function cognitiveQueryTerms(text: string): Set<string> {
  const terms = cognitiveTerms(text);
  const rawTokens = text.toLocaleLowerCase('en-US').match(/[a-z0-9_.:/-]+/g) ?? [];
  const explicitPlainTerms = new Set(rawTokens.filter((token) => !/[._:/-]/.test(token)));
  for (const token of rawTokens) {
    if (!/[._:/-]/.test(token)) continue;
    for (const part of token.split(/[._:/-]+/).filter(Boolean)) {
      // A structured query token is already an exact concept cue. Its parts
      // should not independently widen the query to sibling concepts unless the
      // user also supplied those parts as ordinary natural-language terms.
      if (!explicitPlainTerms.has(part)) terms.delete(part);
    }
  }
  return terms;
}

function retrievalMemoryTerms(memory: MemoryUnit): Set<string> {
  // Admission/valence/source/portability facets describe storage metadata, not
  // semantic content. Counting them in memory coverage dilutes a valid cue and
  // can hide a portable Workspace memory from an unrelated Project.
  const semanticFacets = memory.facets.filter(
    (facet) => !/^(?:learning|admission\.|valence\.|source\.|portability\.)/i.test(facet),
  );
  return cognitiveTerms(`${memory.canonicalText}\n${memory.concepts.join(' ')}\n${semanticFacets.join(' ')}`);
}

function associativeLexicalCueScore(
  memory: MemoryUnit,
  terms: ReadonlySet<string>,
  allowCjkQueryCoverage = false,
): number {
  if (!terms.size) return 0;
  const haystack = retrievalMemoryTerms(memory);
  if (!haystack.size) return 0;
  let matches = 0;
  for (const term of terms) if (haystack.has(term)) matches += 1;
  const queryCoverage = matches / terms.size;
  const memoryCoverage = matches / haystack.size;
  const bidirectionalSpecificity = Math.min(queryCoverage, memoryCoverage);
  // CJK bigram tokenization naturally makes a useful memory's haystack large.
  // Keep the historical multi-cue exception only for CJK; ASCII natural-language
  // concept access is handled below through canonical structured concept aliases.
  const multiCueQueryCoverage = allowCjkQueryCoverage && matches >= 2 ? queryCoverage : 0;
  return Math.max(bidirectionalSpecificity, multiCueQueryCoverage);
}

function structuredConceptAliasCueScore(memory: MemoryUnit, queryTerms: ReadonlySet<string>): number {
  let best = 0;
  for (const concept of memory.concepts) {
    if (!/[._:/-]/.test(concept)) continue;
    const parts = concept
      .toLocaleLowerCase('en-US')
      .split(/[._:/-]+/)
      .filter(Boolean);
    if (parts.length < 2) continue;
    let matches = 0;
    for (const part of parts) if (queryTerms.has(part)) matches += 1;
    // Two independently supplied parts are required. This lets natural language
    // such as "forge cognition" reach forge.cognition without granting the same
    // privilege to arbitrary two-word prose overlap.
    if (matches >= 2) best = Math.max(best, matches / parts.length);
  }
  return best;
}

function retrievalCueScore(
  item: ActivationItem,
  queries: readonly { text: string; terms: ReadonlySet<string> }[],
): number {
  let score = 0;
  for (const query of queries) {
    score = Math.max(
      score,
      associativeLexicalCueScore(
        item.memory,
        query.terms,
        /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/u.test(query.text),
      ),
      structuredConceptAliasCueScore(item.memory, query.terms),
    );
  }
  for (const reason of item.reasons) {
    if (reason.signal === 'exact') score = Math.max(score, reason.score);
  }
  // Graph propagation may rank or explain an already-cued memory, but it
  // cannot by itself make a memory enter opportunistic awareness. Deliberate
  // memory audit leaves minCueScore at zero and still sees graph expansion.
  return score;
}

function fairScopedRead(
  scopes: readonly ScopeRef[],
  limit: number,
  read: (scope: ScopeRef, limit: number) => MemoryUnit[],
): MemoryUnit[] {
  if (scopes.length <= 1) return scopes.length ? read(scopes[0]!, limit) : [];
  const perScope = Math.max(1, Math.ceil(limit / scopes.length));
  const lanes = scopes.map((scope) => read(scope, perScope));
  const seen = new Set<string>();
  const result: MemoryUnit[] = [];
  for (let offset = 0; result.length < limit; offset++) {
    let advanced = false;
    for (const lane of lanes) {
      const memory = lane[offset];
      if (!memory) continue;
      advanced = true;
      const key = memoryAddressKey(memoryAddressOf(memory));
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(memory);
      if (result.length >= limit) break;
    }
    if (!advanced) break;
  }
  return result;
}

function active(memory: MemoryUnit, now: number): boolean {
  return (
    !memory.retractedAt &&
    (!memory.expiresAt || Date.parse(memory.expiresAt) > now) &&
    Date.parse(memory.validFrom) <= now
  );
}

function lexicalScore(memory: MemoryUnit, terms: ReadonlySet<string>): number {
  const haystack = retrievalMemoryTerms(memory);
  let matches = 0;
  for (const term of terms) if (haystack.has(term)) matches += 1;
  return terms.size ? matches / terms.size : 0;
}

function recencyScore(memory: MemoryUnit, now: number): number {
  const ageDays = Math.max(0, (now - Date.parse(memory.provenance.recordedAt)) / 86_400_000);
  return 1 / (1 + ageDays / 90);
}

function addReason(item: ActivationItem, reason: ActivationReason): void {
  const existing = item.reasons.find(
    (candidate) => candidate.signal === reason.signal && candidate.detail === reason.detail,
  );
  if (existing) existing.score = Math.max(existing.score, reason.score);
  else item.reasons.push(reason);
}

function graphRelationFactor(edge: MemoryEdge, from: MemoryAddress): number {
  if (edge.relation === 'supports') return 1;
  if (edge.relation === 'derived_from') return 0.85;
  if (edge.relation === 'analogous_to') return 0.55;
  if (edge.relation === 'contradicts') return 0.4;
  if (edge.relation === 'supersedes') return from.id === edge.toId ? 1 : 0.2;
  return 0.65;
}

function ensureCandidate(map: Map<string, ActivationItem>, memory: MemoryUnit): ActivationItem {
  const key = memoryAddressKey(memoryAddressOf(memory));
  let item = map.get(key);
  if (!item) {
    item = { memory, score: 0, reasons: [], activationPath: [memoryAddressLabel(memoryAddressOf(memory))] };
    map.set(key, item);
  }
  return item;
}

export function activateMemory(
  port: CognitiveReadPort,
  scopes: readonly ScopeRef[],
  query: string,
  options: ActivationOptions = {},
): ActivationPack {
  const maxItems = bounded(options.maxItems, DEFAULT_ITEMS, 32);
  const maxCandidates = bounded(options.maxCandidates, DEFAULT_CANDIDATES, 512);
  const maxGraphDepth = bounded(options.maxGraphDepth, DEFAULT_GRAPH_DEPTH, 4);
  const maxBytes = bounded(options.maxBytes, DEFAULT_BYTES, 64 * 1024);
  const minCueScore = boundedUnitScore(options.minCueScore, 'ACTIVATION_MIN_CUE_SCORE');
  const nowText = options.now ?? new Date().toISOString();
  const now = Date.parse(nowText);
  if (!Number.isFinite(now)) throw new Error('COGNITION_ACTIVATION_TIME_INVALID');
  const activeAt = new Date(now).toISOString();

  // The model owns equivalence and translation. Each supplied query retains its
  // own coverage floor, so a second language does not dilute the first one.
  const queryGroups = [
    query.slice(0, 8_192),
    ...(options.queryVariants ?? []).slice(0, 3).map((value) => value.slice(0, 256)),
  ]
    .map((text) => ({ text, terms: cognitiveQueryTerms(text) }))
    .filter((group) => group.terms.size > 0);
  const queryTerms = new Set(queryGroups.flatMap((group) => [...group.terms]));
  const lexicalMatch = (memory: MemoryUnit): number =>
    Math.max(0, ...queryGroups.map((group) => lexicalScore(memory, group.terms)));
  const inferredConcepts = [...queryTerms].filter((term) => /[._:/-]/.test(term));
  const seedConcepts = [...new Set([...(options.seedConcepts ?? []), ...inferredConcepts])].slice(0, 64);
  const candidates = new Map<string, ActivationItem>();
  const gaps: string[] = [];
  const usageByAddress = new Map(
    (options.usageFeedback ?? []).slice(0, 256).map((feedback) => [memoryAddressKey(feedback.address), feedback]),
  );

  for (const memory of options.transientMemories ?? []) {
    if (!active(memory, now)) continue;
    const lexical = lexicalMatch(memory);
    const exactHits = memory.concepts.filter((concept) => seedConcepts.includes(concept)).length;
    if (!lexical && !exactHits) continue;
    const item = ensureCandidate(candidates, memory);
    if (lexical) {
      item.score += lexical;
      addReason(item, { signal: 'lexical', score: lexical, detail: 'transient-term-overlap' });
    }
    if (exactHits) {
      const exact = Math.min(1, exactHits / Math.max(1, seedConcepts.length));
      item.score += 1.2 * exact;
      addReason(item, { signal: 'exact', score: exact, detail: 'transient-concept' });
    }
  }

  if (options.seedMemoryIds?.length) {
    for (const memory of port.readByIds(scopes, options.seedMemoryIds.slice(0, 64))) {
      if (!active(memory, now)) continue;
      const item = ensureCandidate(candidates, memory);
      item.score += 1;
      addReason(item, { signal: 'exact', score: 1, detail: 'stable-memory-id' });
    }
  }

  if (seedConcepts.length) {
    for (const memory of fairScopedRead(scopes, Math.min(maxCandidates, 64), (scope, limit) =>
      port.exactByConcept([scope], seedConcepts, limit, activeAt),
    )) {
      if (!active(memory, now)) continue;
      const hits = memory.concepts.filter((concept) => seedConcepts.includes(concept)).length;
      const score = Math.min(1, hits / Math.max(1, seedConcepts.length));
      const item = ensureCandidate(candidates, memory);
      item.score += 1.2 * score;
      addReason(item, {
        signal: 'exact',
        score,
        detail: `concept:${memory.concepts
          .filter((concept) => seedConcepts.includes(concept))
          .slice(0, 4)
          .join(',')}`,
      });
    }
  }

  // Fairly collect candidates for each model-selected equivalent query. Shared
  // memories are scored once by their best match, not boosted by repetition.
  const lexicalCandidates = new Map<string, MemoryUnit>();
  for (const group of queryGroups) {
    for (const memory of fairScopedRead(
      scopes,
      Math.max(1, Math.ceil(Math.min(maxCandidates, 128) / queryGroups.length)),
      (scope, limit) => port.lexical([scope], [...group.terms].slice(0, 96), limit, activeAt),
    ))
      lexicalCandidates.set(memoryAddressKey(memoryAddressOf(memory)), memory);
  }
  for (const memory of lexicalCandidates.values()) {
    if (!active(memory, now)) continue;
    const score = lexicalMatch(memory);
    if (!score) continue;
    const item = ensureCandidate(candidates, memory);
    item.score += score;
    addReason(item, { signal: 'lexical', score, detail: 'term-overlap' });
  }

  let frontier = [...candidates.values()].slice(0, 64).map((item) => memoryAddressOf(item.memory));
  const seen = new Set(frontier.map(memoryAddressKey));
  for (let depth = 1; depth <= maxGraphDepth && frontier.length && candidates.size < maxCandidates; depth++) {
    const next: MemoryAddress[] = [];
    for (const { edge, from, memory } of port.neighbors(frontier, Math.min(maxCandidates * 2, 512), activeAt)) {
      if (!active(memory, now) || edge.retractedAt || (edge.expiresAt && Date.parse(edge.expiresAt) <= now)) continue;
      const source = candidates.get(memoryAddressKey(from));
      const relationFactor = graphRelationFactor(edge, from);
      const propagated = Math.max(0.01, (source?.score ?? 0.5) * edge.weight * relationFactor * (1 / (depth + 0.5)));
      const item = ensureCandidate(candidates, memory);
      item.score += propagated;
      addReason(item, { signal: 'graph', score: propagated, detail: `${edge.relation}@${depth}` });
      if (source)
        item.activationPath = [...source.activationPath, edge.id, memoryAddressLabel(memoryAddressOf(memory))].slice(
          -9,
        );
      const key = memoryAddressKey(memoryAddressOf(memory));
      if (!seen.has(key)) {
        seen.add(key);
        next.push(memoryAddressOf(memory));
      }
      if (candidates.size >= maxCandidates) break;
    }
    frontier = next;
  }

  // Consolidated representations and their retained sources form one retrieval
  // family. Usage is aggregated mechanically across that family so rejecting a
  // source cannot be bypassed by its semantically identical consolidated copy.
  const familyRootByAddress = new Map<string, string>();
  const familyMembers = new Map<string, Set<string>>();
  const consolidatedCandidates = [...candidates.values()]
    .filter((item) => item.memory.facets.includes('consolidated'))
    .slice(0, 64);
  if (consolidatedCandidates.length) {
    for (const item of consolidatedCandidates) {
      const root = memoryAddressKey(memoryAddressOf(item.memory));
      familyRootByAddress.set(root, root);
      familyMembers.set(root, new Set([root]));
    }
    for (const { edge, from, memory } of port.neighbors(
      consolidatedCandidates.map((item) => memoryAddressOf(item.memory)),
      256,
      activeAt,
    )) {
      if (edge.relation !== 'derived_from') continue;
      const root = memoryAddressKey(from);
      const source = memoryAddressKey(memoryAddressOf(memory));
      if (!familyMembers.has(root)) continue;
      familyRootByAddress.set(source, root);
      familyMembers.get(root)!.add(source);
    }
  }

  const usageFor = (memory: MemoryUnit): CognitiveUsageFeedback | undefined => {
    const address = memoryAddressOf(memory);
    const key = memoryAddressKey(address);
    const root = familyRootByAddress.get(key);
    const members = root ? familyMembers.get(root) : undefined;
    if (!members) return usageByAddress.get(key);
    let usedCount = 0,
      rejectedCount = 0,
      conflictCount = 0,
      staleCount = 0;
    for (const member of members) {
      const feedback = usageByAddress.get(member);
      if (!feedback) continue;
      usedCount += feedback.usedCount;
      rejectedCount += feedback.rejectedCount;
      conflictCount += feedback.conflictCount;
      staleCount += feedback.staleCount;
    }
    return usedCount || rejectedCount || conflictCount || staleCount
      ? { address, usedCount, rejectedCount, conflictCount, staleCount }
      : undefined;
  };

  for (const item of candidates.values()) {
    const recency = recencyScore(item.memory, now);
    const confidenceContribution = item.memory.confidence * 0.25;
    const storedConflictPenalty = Math.min(0.2, item.memory.counterEvidenceRefs.length * 0.04);
    const feedback = usageFor(item.memory);
    const usedBoost = Math.min(0.3, (feedback?.usedCount ?? 0) * 0.06);
    const rejectedPenalty = Math.min(0.25, (feedback?.rejectedCount ?? 0) * 0.05);
    const feedbackConflictPenalty = Math.min(
      0.2,
      ((feedback?.conflictCount ?? 0) + (feedback?.staleCount ?? 0)) * 0.08,
    );
    const usageAdjustment = usedBoost - rejectedPenalty - feedbackConflictPenalty;
    item.score +=
      recency * 0.15 + item.memory.utility * 0.25 + confidenceContribution - storedConflictPenalty + usageAdjustment;
    item.score += options.scopePriors?.[item.memory.scope.kind] ?? 0;
    addReason(item, { signal: 'recency', score: recency, detail: 'temporal-decay' });
    addReason(item, { signal: 'utility', score: item.memory.utility, detail: 'stored-utility' });
    addReason(item, { signal: 'confidence', score: item.memory.confidence, detail: 'stored-confidence' });
    if (feedback && (feedback.usedCount || feedback.rejectedCount))
      addReason(item, {
        signal: 'usage',
        score: Math.abs(usageAdjustment),
        detail: `used:${feedback.usedCount};rejected:${feedback.rejectedCount}`,
      });
    const conflictPenalty = storedConflictPenalty + feedbackConflictPenalty;
    if (conflictPenalty)
      addReason(item, {
        signal: 'conflict',
        score: conflictPenalty,
        detail: feedbackConflictPenalty
          ? `counter-evidence:${item.memory.counterEvidenceRefs.length};feedback-conflict:${feedback?.conflictCount ?? 0};stale:${feedback?.staleCount ?? 0}`
          : `counter-evidence:${item.memory.counterEvidenceRefs.length}`,
      });
  }

  // Distinctive cues in this *task's* query should outweigh generic overlap
  // (e.g. a specific community versus generic developer/marketing advice).
  // The frequencies are computed from this bounded working set, not persisted
  // as a competing knowledge index or domain-specific keyword dictionary.
  if (queryTerms.size && candidates.size > 1) {
    const terms = [...queryTerms].slice(0, 96);
    const frequency = new Map<string, number>();
    const tokenized = [...candidates.values()].map((item) => ({
      item,
      terms: cognitiveTerms(
        `${item.memory.canonicalText}\n${item.memory.concepts.join(' ')}\n${item.memory.facets.join(' ')}`,
      ),
    }));
    for (const { terms: memoryTerms } of tokenized) {
      for (const term of terms) if (memoryTerms.has(term)) frequency.set(term, (frequency.get(term) ?? 0) + 1);
    }
    const weights = terms.map((term) => 1 + Math.log((candidates.size + 1) / (1 + (frequency.get(term) ?? 0))));
    const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
    for (const { item, terms: memoryTerms } of tokenized) {
      const matchedWeight = terms.reduce((sum, term, index) => sum + (memoryTerms.has(term) ? weights[index]! : 0), 0);
      if (!matchedWeight) continue;
      const distinctiveCue = matchedWeight / totalWeight;
      item.score += distinctiveCue * 0.75;
      addReason(item, { signal: 'lexical', score: distinctiveCue, detail: 'task-distinctive-cues' });
    }
  }

  if (options.rankAdjustment) {
    for (const item of candidates.values()) {
      if (item.reasons.some((reason) => reason.signal === 'conflict' && reason.score > 0)) continue;
      const delta = options.rankAdjustment(item.memory);
      if (!Number.isFinite(delta) || !delta || Math.abs(delta) > 0.25) continue;
      item.score += delta;
      addReason(item, {
        signal: 'semantic',
        score: Math.abs(delta),
        detail: delta > 0 ? 'rank-boost' : 'rank-penalty',
      });
    }
  }

  const ranked = [...candidates.values()].sort(
    (a, b) =>
      b.score - a.score ||
      b.memory.provenance.recordedAt.localeCompare(a.memory.provenance.recordedAt) ||
      memoryAddressKey(memoryAddressOf(a.memory)).localeCompare(memoryAddressKey(memoryAddressOf(b.memory))),
  );
  const sourceKindFilter = options.sourceKinds?.length ? new Set(options.sourceKinds) : undefined;
  const eligible = ranked.filter(
    (item) =>
      (!sourceKindFilter || sourceKindFilter.has(item.memory.provenance.sourceKind)) &&
      (!options.memoryFilter || options.memoryFilter(item.memory)) &&
      retrievalCueScore(item, queryGroups) >= minCueScore,
  );
  const items: ActivationItem[] = [];
  const seenFamilies = new Set<string>();
  // Equivalent learned statements may have been recorded by multiple rounds
  // without a derived_from edge. Display one representation, retaining each
  // original memory and its provenance in Cognitive storage/audit.
  const seenContents = new Set<string>();
  let estimatedBytes = 0;
  for (const item of eligible) {
    // A consolidated view and retained derived_from sources consume one slot.
    // Choose the highest-ranked eligible representative; a non-cued consolidated
    // item can never hide an otherwise eligible source. Conflict/supersession
    // remain separate because they are not members of this representation family.
    const addressKey = memoryAddressKey(memoryAddressOf(item.memory));
    const familyKey = familyRootByAddress.get(addressKey) ?? addressKey;
    const contentKey = item.memory.canonicalText
      .normalize('NFKC')
      .trim()
      .replace(/\s+/g, ' ')
      .toLocaleLowerCase('en-US');
    if (seenFamilies.has(familyKey) || seenContents.has(contentKey)) continue;
    const size = Buffer.byteLength(
      JSON.stringify({
        address: memoryAddressLabel(memoryAddressOf(item.memory)),
        facets: item.memory.facets,
        text: item.memory.canonicalText,
        concepts: item.memory.concepts,
        score: item.score,
        reasons: item.reasons,
        evidence: item.memory.provenance.evidenceRefs,
      }),
      'utf8',
    );
    if (items.length >= maxItems || estimatedBytes + size > maxBytes) {
      gaps.push('activation_budget');
      continue;
    }
    items.push(item);
    seenFamilies.add(familyKey);
    seenContents.add(contentKey);
    estimatedBytes += size;
  }

  return {
    schemaVersion: 1,
    query: query.slice(0, 8_192),
    generatedAt: nowText,
    items,
    gaps: [...new Set(gaps)],
    truncated: gaps.includes('activation_budget') || candidates.size >= maxCandidates,
    inspectedCandidates: candidates.size,
    estimatedBytes,
  };
}
