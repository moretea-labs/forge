import { createHash } from 'node:crypto';
import type { MemoryUnit } from '../../../packages/kernel/cognition/api/index';
import type { ScopeRef } from '../../../packages/kernel/identity/api/index';
import { auditCognitiveMemory } from '../control-plane/persistence/cognition-store';
import {
  readControlPlaneRecordWithinTransaction,
  withControlPlaneReadDatabase,
  withControlPlaneTransaction,
  writeControlPlaneRecordWithinTransaction,
} from '../control-plane/persistence/sqlite-store';

const SYNTHESIS_NAMESPACE = 'cognition.synthesis';
const SYNTHESIS_KEY = 'overview';
const MAX_SYNTHESIS_MEMORIES = 128;
const MAX_THEMES = 6;

export interface MemoryOverviewTheme {
  themeId: string;
  title: string;
  summary: string;
  sourceMemoryIds: string[];
  layerMix: { memory: number; knowledge: number };
  latestRecordedAt?: string;
}

export interface MemoryOverviewSnapshot {
  schemaVersion: 1;
  scopeKey: string;
  sourceDigest: string;
  synthesizedBy: 'model' | 'deterministic';
  summary: string;
  themes: MemoryOverviewTheme[];
  attentionNotes: string[];
  memoryCount: number;
  consolidatedCount: number;
  updatedAt: string;
  cached: boolean;
}

export interface MemorySynthesisPromptInput {
  scopeKey: string;
  memories: Array<{
    id: string;
    scopeKind: ScopeRef['kind'];
    layer: 'memory' | 'knowledge';
    text: string;
    concepts: string[];
    facets: string[];
    confidence: number;
    utility: number;
    recordedAt: string;
  }>;
}

export interface MemorySynthesisDraft {
  summary: string;
  themes: Array<{
    title: string;
    summary: string;
    sourceMemoryIds: string[];
  }>;
  attentionNotes?: string[];
}

export type MemoryOverviewSynthesizer = (input: MemorySynthesisPromptInput) => Promise<MemorySynthesisDraft>;

function normalizeScopeKey(scope?: ScopeRef): string {
  return scope ? `${scope.kind}:${scope.id}` : 'global';
}

function classifySimpleLayer(memory: MemoryUnit): 'memory' | 'knowledge' {
  if (memory.facets.some((f) => f === 'knowledge' || f.startsWith('knowledge.') || f === 'domain_knowledge')) {
    return 'knowledge';
  }
  return 'memory';
}

function computeSourceDigest(memories: readonly MemoryUnit[]): string {
  const payload = memories
    .map((m) => [m.scope.kind, m.scope.id, m.id, m.revision, m.confidence, m.utility, m.retractedAt ?? ''])
    .sort((a, b) => a.join(':').localeCompare(b.join(':')));
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function buildDeterministicOverview(
  scopeKey: string,
  sourceDigest: string,
  memories: readonly MemoryUnit[],
  now: string,
): Omit<MemoryOverviewSnapshot, 'cached'> {
  const consolidatedCount = memories.filter((m) => m.id.startsWith('consolidated:')).length;
  if (memories.length === 0) {
    return {
      schemaVersion: 1,
      scopeKey,
      sourceDigest,
      synthesizedBy: 'deterministic',
      summary: 'No active memories or knowledge items yet.',
      themes: [],
      attentionNotes: [],
      memoryCount: 0,
      consolidatedCount: 0,
      updatedAt: now,
    };
  }

  // Group by emergent concepts actually present in the memories (no rigid static taxonomy).
  const conceptCounts = new Map<string, number>();
  for (const memory of memories) {
    const seen = new Set<string>();
    for (const rawConcept of memory.concepts) {
      const c = rawConcept.trim().toLowerCase();
      if (!c || c === 'portability.portable' || seen.has(c)) continue;
      seen.add(c);
      conceptCounts.set(c, (conceptCounts.get(c) ?? 0) + 1);
    }
  }

  const rankedConcepts = [...conceptCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, MAX_THEMES)
    .map(([concept]) => concept);

  const assigned = new Set<string>();
  const themes: MemoryOverviewTheme[] = [];

  for (const concept of rankedConcepts) {
    const group = memories.filter(
      (m) =>
        !assigned.has(m.id) &&
        m.concepts.some((raw) => raw.trim().toLowerCase() === concept),
    );
    if (group.length === 0) continue;
    for (const m of group) assigned.add(m.id);

    const sorted = [...group].sort((a, b) => b.utility - a.utility || b.confidence - a.confidence);
    const layerMix = { memory: 0, knowledge: 0 };
    for (const m of group) layerMix[classifySimpleLayer(m)] += 1;
    const latestRecordedAt = group
      .map((m) => m.provenance.recordedAt)
      .filter(Boolean)
      .sort()
      .at(-1);
    const lead = sorted[0]!;
    themes.push({
      themeId: `theme:${createHash('sha256').update(`${scopeKey}:${concept}`).digest('hex').slice(0, 12)}`,
      title: concept,
      summary: `${group.length} item${group.length === 1 ? '' : 's'} — ${lead.canonicalText.slice(0, 140)}`,
      sourceMemoryIds: sorted.map((m) => m.id).slice(0, 24),
      layerMix,
      ...(latestRecordedAt ? { latestRecordedAt } : {}),
    });
  }

  const unassigned = memories.filter((m) => !assigned.has(m.id));
  if (unassigned.length > 0 && themes.length < MAX_THEMES + 1) {
    const layerMix = { memory: 0, knowledge: 0 };
    for (const m of unassigned) layerMix[classifySimpleLayer(m)] += 1;
    const latestRecordedAt = unassigned
      .map((m) => m.provenance.recordedAt)
      .filter(Boolean)
      .sort()
      .at(-1);
    themes.push({
      themeId: `theme:${createHash('sha256').update(`${scopeKey}:other`).digest('hex').slice(0, 12)}`,
      title: 'other',
      summary: `${unassigned.length} additional item${unassigned.length === 1 ? '' : 's'}`,
      sourceMemoryIds: unassigned.map((m) => m.id).slice(0, 24),
      layerMix,
      ...(latestRecordedAt ? { latestRecordedAt } : {}),
    });
  }

  const attentionNotes: string[] = [];
  const lowConfidenceCount = memories.filter((m) => m.confidence < 0.5).length;
  if (lowConfidenceCount > 0) {
    attentionNotes.push(`${lowConfidenceCount} low-confidence item(s) may benefit from review.`);
  }
  const hasCounterEvidence = memories.filter((m) => m.counterEvidenceRefs.length > 0).length;
  if (hasCounterEvidence > 0) {
    attentionNotes.push(`${hasCounterEvidence} item(s) have counter-evidence recorded.`);
  }

  return {
    schemaVersion: 1,
    scopeKey,
    sourceDigest,
    synthesizedBy: 'deterministic',
    summary: `${memories.length} active items across ${themes.length} emergent topic${themes.length === 1 ? '' : 's'}${consolidatedCount > 0 ? ` (${consolidatedCount} consolidated)` : ''}.`,
    themes,
    attentionNotes,
    memoryCount: memories.length,
    consolidatedCount,
    updatedAt: now,
  };
}

function readCachedOverview(controllerHome: string, scopeKey: string): Omit<MemoryOverviewSnapshot, 'cached'> | undefined {
  try {
    return withControlPlaneReadDatabase(controllerHome, (db) => {
      const record = readControlPlaneRecordWithinTransaction<Omit<MemoryOverviewSnapshot, 'cached'>>(
        db,
        SYNTHESIS_NAMESPACE,
        scopeKey,
        SYNTHESIS_KEY,
      );
      return record?.value;
    });
  } catch {
    return undefined;
  }
}

function writeCachedOverview(controllerHome: string, snapshot: Omit<MemoryOverviewSnapshot, 'cached'>): void {
  withControlPlaneTransaction(controllerHome, (db) => {
    const existing = readControlPlaneRecordWithinTransaction<Omit<MemoryOverviewSnapshot, 'cached'>>(
      db,
      SYNTHESIS_NAMESPACE,
      snapshot.scopeKey,
      SYNTHESIS_KEY,
    );
    writeControlPlaneRecordWithinTransaction(db, {
      namespace: SYNTHESIS_NAMESPACE,
      scope: snapshot.scopeKey,
      key: SYNTHESIS_KEY,
      schemaVersion: 1,
      expectedRevision: existing?.revision ?? null,
      value: snapshot,
      action: 'cognition.synthesis.update',
    });
  });
}

/**
 * Returns a cached, evidence-traceable live memory overview for a scope or globally.
 * Automatically invalidates when the underlying active memory digest changes.
 */
export async function buildOrReadMemoryOverview(input: {
  controllerHome: string;
  scope?: ScopeRef;
  synthesizer?: MemoryOverviewSynthesizer;
  forceRefresh?: boolean;
  now?: string;
}): Promise<MemoryOverviewSnapshot> {
  const scopeKey = normalizeScopeKey(input.scope);
  const now = input.now ?? new Date().toISOString();
  const audit = auditCognitiveMemory(input.controllerHome, {
    scopes: input.scope ? [input.scope] : [],
    allScopes: !input.scope,
    includeRetracted: false,
    collapseDerived: true,
    limit: 100,
    offset: 0,
  });
  const memories = audit.items.map((entry) => entry.memory).slice(0, MAX_SYNTHESIS_MEMORIES);
  const sourceDigest = computeSourceDigest(memories);

  if (!input.forceRefresh) {
    const cached = readCachedOverview(input.controllerHome, scopeKey);
    if (cached && cached.sourceDigest === sourceDigest) {
      return { ...cached, cached: true };
    }
  }

  let snapshot: Omit<MemoryOverviewSnapshot, 'cached'>;
  if (input.synthesizer && memories.length > 0) {
    const draft = await input.synthesizer({
      scopeKey,
      memories: memories.map((m) => ({
        id: m.id,
        scopeKind: m.scope.kind,
        layer: classifySimpleLayer(m),
        text: m.canonicalText,
        concepts: m.concepts,
        facets: m.facets,
        confidence: m.confidence,
        utility: m.utility,
        recordedAt: m.provenance.recordedAt,
      })),
    });
    const validIds = new Set(memories.map((m) => m.id));
    const memoryById = new Map(memories.map((m) => [m.id, m]));
    const themes: MemoryOverviewTheme[] = draft.themes.slice(0, MAX_THEMES).map((theme, idx) => {
      const sourceMemoryIds = [...new Set(theme.sourceMemoryIds.filter((id) => validIds.has(id)))];
      const layerMix = { memory: 0, knowledge: 0 };
      let latestRecordedAt: string | undefined;
      for (const id of sourceMemoryIds) {
        const mem = memoryById.get(id);
        if (!mem) continue;
        layerMix[classifySimpleLayer(mem)] += 1;
        if (!latestRecordedAt || mem.provenance.recordedAt > latestRecordedAt) {
          latestRecordedAt = mem.provenance.recordedAt;
        }
      }
      return {
        themeId: `theme:${createHash('sha256').update(`${scopeKey}:model:${idx}:${theme.title}`).digest('hex').slice(0, 12)}`,
        title: theme.title.trim() || `Topic ${idx + 1}`,
        summary: theme.summary.trim(),
        sourceMemoryIds,
        layerMix,
        ...(latestRecordedAt ? { latestRecordedAt } : {}),
      };
    });
    snapshot = {
      schemaVersion: 1,
      scopeKey,
      sourceDigest,
      synthesizedBy: 'model',
      summary: draft.summary.trim(),
      themes,
      attentionNotes: (draft.attentionNotes ?? []).map((n) => n.trim()).filter(Boolean).slice(0, 6),
      memoryCount: memories.length,
      consolidatedCount: memories.filter((m) => m.id.startsWith('consolidated:')).length,
      updatedAt: now,
    };
  } else {
    snapshot = buildDeterministicOverview(scopeKey, sourceDigest, memories, now);
  }

  writeCachedOverview(input.controllerHome, snapshot);
  return { ...snapshot, cached: false };
}
