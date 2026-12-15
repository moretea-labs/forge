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

import { incrementRanker } from '../../src/runtime/context/rank-increment';
import { readComparisons } from '../../src/runtime/control-plane/persistence/cognitive-usage';
import { captureRankContext } from '../../src/runtime/context/rank-samples';
import { cognitionReadPort } from '../../src/runtime/control-plane/persistence/cognition-store';
import { memoryAddressKey } from '../../packages/kernel/cognition/api/index';
import { pluginActionReceiptPath } from '../../src/runtime/plugins/action-receipt-store';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { runBoundedProcess } from '../../src/runtime/shared/bounded-process';
import type { Requirement } from '../../src/runtime/control-plane/persistence/requirement-store';

test('accepted project effect and explicit paired feedback are both necessary; duplicate and other actor are excluded', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rank-pair-'));
  try {
    ensureControllerHome(home);
    const scope = { schemaVersion: 1, kind: 'project', id: 'p' } as const;
    const now = new Date().toISOString(),
      repo = 'repo_a';
    const path = pluginActionReceiptPath(home, repo, 'proof');
    mkdirSync(dirname(path), { recursive: true });
    const store = cognitionMemoryStore(home);
    const memories = ['one', 'two'].map((id) =>
      recordCognitiveMemory(
        store,
        { assertMemoryWrite() {}, assertEdgeWrite() {}, evidenceAvailable: () => true },
        {
          id,
          scope,
          facets: ['knowledge'],
          canonicalText: 'publication ' + id,
          concepts: ['publication', id],
          provenance: {
            sourceKind: 'external',
            sourceId: id,
            recordedAt: now,
            evidenceRefs: [id === 'one' ? 'proof' : 'other'],
          },
          confidence: 0.8,
          utility: 0.7,
          tier: 'warm',
          validFrom: now,
          counterEvidenceRefs: [],
        },
      ),
    );
    const addresses = memories.map(memoryAddressKey);
    const snapshot = (repoId = repo) =>
      captureRankContext(
        home,
        repo,
        scope,
        { repoId, acceptedEvidenceRefs: ['proof'] } as Requirement,
        'publication',
        cognitionReadPort(home),
        addresses,
        now,
      );
    const receipt = { scopeKey: repo, repoId: repo, receiptId: 'proof', status: 'succeeded', createdAt: now };
    writeFileSync(path, JSON.stringify({ ...receipt, observationOnly: true }));
    expect(snapshot().get(addresses[0]!)?.evidence).toBeUndefined();
    writeFileSync(path, JSON.stringify(receipt));
    expect(snapshot('different').size).toBe(0);
    const snapshots = snapshot();
    expect(snapshots.get(addresses[0]!)?.evidence).toHaveLength(64);
    for (const identity of ['first', 'again']) {
      for (const [i, m] of memories.entries()) {
        recordCognitiveUsageObservation(
          home,
          {
            address: { scope, id: m.id },
            actorId: 'a',
            observedAt: now,
            reason: 'feedback',
            observationId: identity + i,
            decision: i ? 'rejected' : 'used',
            ...(i ? { rejectionKind: 'irrelevant' as const } : {}),
          },
          { identity, query: 'publication', evidenceRefs: ['proof'], snapshot: snapshots.get(addresses[i]!) },
        );
        if (i === 0 && identity === 'first') expect(readComparisons(home, scope, 'a', now)).toHaveLength(0);
      }
    }
    expect(readComparisons(home, scope, 'a', now)).toHaveLength(1);
    expect(readComparisons(home, scope, 'b', now)).toHaveLength(0);
    expect(
      await incrementRanker(home, scope, 'a', async () => {
        throw Error('unexpected training');
      }),
    ).toBe('sparse');
    const result = await runBoundedProcess(process.execPath, ['-e', 'console.log(await Bun.stdin.text())'], {
      cwd: home,
      input: '[0.1,0.2]',
      maxOutputBytes: 1024,
      timeoutMs: 3000,
    });
    expect(result.stdout.trim()).toBe('[0.1,0.2]');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

import { createProcessRecord } from '../../src/runtime/execution/process-runtime/store';
import { verifiedLearningCheck, checkIdentity } from '../../src/runtime/control-plane/persistence/learning-check';

test('check evidence resolves by exact checkout and principal, never by PASS text', () => {
  const home = mkdtempSync(join(tmpdir(), 'rank-check-'));
  try {
    ensureControllerHome(home);
    const now = new Date().toISOString();
    const ref = 'process:proc_cognitive_1:PASS';
    const lookup = (id: string, actor = 'tester', checkout = 'checkout_test') =>
      verifiedLearningCheck(home, 'repo_test', checkout, actor, id, now);
    expect(lookup(ref)).toBeUndefined();
    for (const [i, exitCode] of [0, 1].entries()) {
      createProcessRecord({
        schemaVersion: 1,
        controllerHome: home,
        repoId: 'repo_test',
        checkoutId: 'checkout_test',
        principalId: 'tester',
        processId: 'proc_cognitive_' + (i + 1),
        status: 'succeeded',
        terminalWritten: true,
        route: 'direct',
        interactiveWaitMs: 1000,
        timeoutMs: 30000,
        maxOutputBytes: 65536,
        exitCode,
        command: { kind: 'argv', executable: 'bun', args: ['test'], cwd: home },
        origin: { surface: 'check', checkId: 'test', requestId: 'test_' + i },
        startedAt: now,
        finishedAt: now,
        updatedAt: now,
        resourceClaims: [],
        leaseRefs: [],
        terminalFenceToken: 1,
      });
    }
    expect(lookup(ref)).toBe('proc_cognitive_1');
    expect(lookup('forge:process:proc_cognitive_1')).toBe(checkIdentity(ref));
    expect(lookup(ref, 'other')).toBeUndefined();
    expect(lookup(ref, 'tester', 'other')).toBeUndefined();
    expect(lookup('process:proc_cognitive_2:PASS')).toBeUndefined();
    expect(lookup('process:proc_../../escape')).toBeUndefined();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
