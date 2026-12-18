import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureControllerHome } from '../../src/effects/controller-home';
import {
  activateCognitiveMemory,
  cognitionMemoryStore,
  recordCognitiveUsageObservation,
} from '../../src/runtime/control-plane/persistence/cognition-store';
import { recordCognitiveMemory, RANK_SCHEMA } from '../../packages/kernel/cognition/api/index';
import {
  incrementRanker,
  trainCognitiveHeadLocally,
  trainLocally,
} from '../../src/runtime/context/rank-increment';
import { runMaintenanceConsolidationSweep } from '../../src/runtime/context/automatic-learning';
import { createHash } from 'node:crypto';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');

test('pure TS cognitive head trainer lowers pairwise loss without Python toolchain', async () => {
  const home = mkdtempSync(join(tmpdir(), 'forge-p2-trainer-'));
  try {
    ensureControllerHome(home);
    const training = Array.from({ length: 12 }, (_, i) => ({
      source: `s_${i}`,
      context: `c_${i}`,
      evidence: `e_${i}`,
      positive: { features: [0.9, 0.8, 0.7, 0.6, 0.5, 0.4], baseline: 0.5 },
      negative: { features: [0.1, 0.1, 0.1, 0.1, 0.1, 0.1], baseline: 0.6 },
    }));

    const local = trainCognitiveHeadLocally(training, [0, 0, 0, 0, 0, 0]);
    expect(local.schema).toBe(RANK_SCHEMA);
    expect(local.weights).toHaveLength(6);
    expect(local.after).toBeLessThan(local.before);
    expect(local.weights.every((w) => Number.isFinite(w) && w > 0 && Math.abs(w) <= 2)).toBe(true);

    // No Python toolchain exists in temp home; trainLocally must fall back cleanly to pure TS.
    const candidate = await trainLocally(home, training, [0, 0, 0, 0, 0, 0]);
    expect(candidate.schema).toBe(RANK_SCHEMA);
    expect(candidate.weights).toEqual(local.weights);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('incrementRanker promotes learned ranker for workspace scope and adjusts activation score', async () => {
  const home = mkdtempSync(join(tmpdir(), 'forge-p2-ws-rank-'));
  try {
    ensureControllerHome(home);
    const scope = { schemaVersion: 1, kind: 'workspace', id: 'ws-global' } as const;
    const now = new Date().toISOString();
    const store = cognitionMemoryStore(home);
    const authority = {
      assertMemoryWrite() {},
      assertEdgeWrite() {},
      evidenceAvailable: () => true,
    };

    const probe = recordCognitiveMemory(store, authority, {
      id: 'probe_ws',
      scope,
      facets: ['knowledge', 'portability.portable'],
      canonicalText: 'always prefer concise structured feedback',
      concepts: ['feedback', 'structured'],
      provenance: { sourceKind: 'controller', sourceId: 'src_probe', recordedAt: now, evidenceRefs: ['ev_probe'] },
      confidence: 0.8,
      utility: 0.8,
      tier: 'warm',
      validFrom: now,
      counterEvidenceRefs: [],
    });

    const initialScore = activateCognitiveMemory(home, [scope], 'concise structured feedback', { now }).items.find(
      (item) => item.memory.id === probe.id,
    )!.score;

    // Seed 24 disjoint comparison pairs (8 train + 16 holdout) where baseline slightly favors negative.
    for (let i = 0; i < 24; i += 1) {
      const pos = recordCognitiveMemory(store, authority, {
        id: `pos_${i}`,
        scope,
        facets: ['knowledge', 'portability.portable'],
        canonicalText: `positive alpha topic_${i} match`,
        concepts: [`topic_${i}`, 'alpha'],
        provenance: { sourceKind: 'controller', sourceId: `src_pos_${i}`, recordedAt: now, evidenceRefs: [`ev_${i}`] },
        confidence: 0.8,
        utility: 0.8,
        tier: 'warm',
        validFrom: now,
        counterEvidenceRefs: [],
      });
      const neg = recordCognitiveMemory(store, authority, {
        id: `neg_${i}`,
        scope,
        facets: ['knowledge', 'portability.portable'],
        canonicalText: `negative beta unrelated_${i}`,
        concepts: [`unrelated_${i}`, 'beta'],
        provenance: { sourceKind: 'controller', sourceId: `src_neg_${i}`, recordedAt: now, evidenceRefs: [`evn_${i}`] },
        confidence: 0.8,
        utility: 0.8,
        tier: 'warm',
        validFrom: now,
        counterEvidenceRefs: [],
      });

      const query = `alpha topic_${i} match`;
      const identity = `ctx_${i}`;
      const evidence = hash(`ev_${i}`);
      recordCognitiveUsageObservation(
        home,
        {
          observationId: `obs_pos_${i}`,
          address: { scope, id: pos.id },
          actorId: 'owner',
          decision: 'used',
          reason: 'helped solve task',
          observedAt: now,
        },
        {
          query,
          identity,
          evidenceRefs: [`ev_${i}`],
          snapshot: { revision: pos.revision, baseline: 0.9, source: hash(`src_pos_${i}`), query: hash(query), evidence },
        },
      );
      recordCognitiveUsageObservation(
        home,
        {
          observationId: `obs_neg_${i}`,
          address: { scope, id: neg.id },
          actorId: 'owner',
          decision: 'rejected',
          rejectionKind: 'irrelevant',
          reason: 'not relevant',
          observedAt: now,
        },
        {
          query,
          identity,
          evidenceRefs: [`ev_${i}`],
          snapshot: { revision: neg.revision, baseline: 0.95, source: hash(`src_neg_${i}`), query: hash(query) },
        },
      );
    }

    const status = await incrementRanker(home, scope, 'owner');
    expect(status).toBe('promoted');

    const afterScore = activateCognitiveMemory(home, [scope], 'concise structured feedback', { now }).items.find(
      (item) => item.memory.id === probe.id,
    )!.score;
    expect(afterScore).toBeGreaterThan(initialScore);

    // Repeating with unchanged training set must skip retraining.
    expect(await incrementRanker(home, scope, 'owner')).toBe('unchanged');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('runMaintenanceConsolidationSweep associates and consolidates learning memories', () => {
  const home = mkdtempSync(join(tmpdir(), 'forge-p2-sweep-'));
  try {
    ensureControllerHome(home);
    const scope = { schemaVersion: 1, kind: 'workspace', id: 'ws-sweep' } as const;
    const now = new Date().toISOString();
    const store = cognitionMemoryStore(home);
    const authority = {
      assertMemoryWrite() {},
      assertEdgeWrite() {},
      evidenceAvailable: () => true,
    };

    const m1 = recordCognitiveMemory(store, authority, {
      id: 'learn_1',
      scope,
      facets: ['learning', 'portability.portable'],
      canonicalText: 'always verify swiftui builds before reporting completion',
      concepts: ['swiftui', 'build', 'verify'],
      provenance: { sourceKind: 'controller', sourceId: 'src_1', recordedAt: now, evidenceRefs: ['ev_1'] },
      confidence: 0.7,
      utility: 0.7,
      tier: 'warm',
      validFrom: now,
      counterEvidenceRefs: [],
    });
    const m2 = recordCognitiveMemory(store, authority, {
      id: 'learn_2',
      scope,
      facets: ['learning', 'portability.portable'],
      canonicalText: 'verify swiftui builds cleanly before reporting completion',
      concepts: ['swiftui', 'build', 'verify'],
      provenance: { sourceKind: 'controller', sourceId: 'src_2', recordedAt: now, evidenceRefs: ['ev_2'] },
      confidence: 0.75,
      utility: 0.75,
      tier: 'warm',
      validFrom: now,
      counterEvidenceRefs: [],
    });

    const result = runMaintenanceConsolidationSweep({
      controllerHome: home,
      scope,
      memories: [m1, m2],
      now,
    });
    expect(result.scannedCount).toBe(2);
    expect(result.associatedEdgeCount).toBeGreaterThanOrEqual(1);
    expect(result.consolidatedMemoryIds.length).toBeGreaterThanOrEqual(1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
