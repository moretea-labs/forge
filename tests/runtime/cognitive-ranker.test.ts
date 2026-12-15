import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureControllerHome } from '../../src/effects/controller-home';
import { withControlPlaneReadDatabase } from '../../src/runtime/control-plane/persistence/sqlite-store';
import {
  promoteRanker,
  rollbackRanker,
  snapshotRanker,
} from '../../src/runtime/control-plane/persistence/cognitive-ranker';
import {
  activateCognitiveMemory,
  cognitionMemoryStore,
  exportCognitionBackupSnapshot,
  recordCognitiveUsageObservation,
} from '../../src/runtime/control-plane/persistence/cognition-store';
import { recordCognitiveMemory, RANK_SCHEMA } from '../../packages/kernel/cognition/api/index';

test('scoped activation snapshots survive promotion, stale publishers and rollback; feedback retains only aggregate features', () => {
  const home = mkdtempSync(join(tmpdir(), 'forge-rank-'));
  try {
    ensureControllerHome(home);
    const scope = { schemaVersion: 1, kind: 'project', id: 'p' } as const;
    const now = new Date().toISOString();
    const memory = recordCognitiveMemory(
      cognitionMemoryStore(home),
      {
        assertMemoryWrite() {},
        assertEdgeWrite() {},
        evidenceAvailable: () => true,
      },
      {
        id: 'a',
        scope,
        facets: ['knowledge'],
        canonicalText: 'publication and commit',
        concepts: ['publication'],
        provenance: { sourceKind: 'external', sourceId: 'source', recordedAt: now, evidenceRefs: ['e'] },
        confidence: 0.8,
        utility: 0.8,
        tier: 'warm',
        validFrom: now,
        counterEvidenceRefs: [],
      },
    );
    const get = () => activateCognitiveMemory(home, [scope], 'publication', { now }).items[0]!.score;
    const initial = get();
    const rows = Array.from({ length: 24 }, (_, i) => ({
      source: 's' + i,
      context: 'c' + i,
      evidence: 'e' + i,
      positive: { features: [1, 0, 0, 0, 0, 0], baseline: 0.9 },
      negative: { features: [0, 0, 0, 0, 0, 0], baseline: 1 },
    }));
    const training = rows.slice(0, 8),
      holdout = rows.slice(8);
    const candidate = { schema: RANK_SCHEMA, weights: [1, 0, 0, 0, 0, 0] };
    const promote = () => promoteRanker(home, scope, null, candidate, training, holdout);
    expect(() => promoteRanker(home, scope, null, candidate, training, rows)).toThrow('LEAKAGE');
    expect(() => promoteRanker(home, scope, null, candidate, training, [])).toThrow('SPARSE');
    expect(() => promoteRanker(home, scope, null, { ...candidate, weights: [NaN] }, training, holdout)).toThrow(
      'INVALID',
    );
    expect(() =>
      promoteRanker(home, scope, null, { ...candidate, weights: [-1, 0, 0, 0, 0, 0] }, training, holdout),
    ).toThrow('NO_GAIN');
    expect(get()).toBe(initial);
    const revision = promote().revision;
    expect(get()).toBeGreaterThan(initial);
    const held = withControlPlaneReadDatabase(home, (db) => snapshotRanker(db, [scope], 'publication'))!;
    expect(held({ ...memory, scope: { ...scope, id: 'other' } })).toBe(0);
    expect(() => rollbackRanker(home, scope, revision + 1)).toThrow();
    rollbackRanker(home, scope, revision);
    expect(get()).toBe(initial);
    expect(held(memory)).toBeGreaterThan(0);
    const obs = {
      observationId: 'obs',
      address: { scope, id: 'a' },
      actorId: 'owner',
      decision: 'used',
      reason: 'guided review',
      observedAt: now,
    } as const;
    for (let i = 0; i < 2; i++)
      recordCognitiveUsageObservation(home, obs, {
        query: 'publication private',
        identity: 'private',
        evidenceRefs: ['private'],
      });
    const feedback = exportCognitionBackupSnapshot(home).usageObservations;
    expect(feedback).toHaveLength(1);
    expect(feedback[0]?.association?.revision).toBe(memory.revision);
    expect(JSON.stringify(feedback[0]?.association)).not.toContain('private');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
