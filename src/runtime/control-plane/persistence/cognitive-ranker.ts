import { createHash } from 'node:crypto';
import {
  associationFeatures,
  rankDelta,
  RANK_SCHEMA,
  type MemoryUnit,
} from '../../../../packages/kernel/cognition/api/index';
import type { ScopeRef } from '../../../../packages/kernel/identity/api/index';
import {
  readControlPlaneRecordWithinTransaction,
  withControlPlaneReadDatabase,
  withControlPlaneTransaction,
  writeControlPlaneRecordWithinTransaction,
  type SqliteDatabase,
} from './sqlite-store';

const namespace = 'cognition.rank';
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const scopeKey = (scope: ScopeRef) => JSON.stringify([scope.kind, scope.id]);

interface Head {
  schema: string;
  weights: number[];
  trainingDigest: string;
  version: string;
}
interface Slot {
  current?: Head;
  previous?: Head;
}
export interface RankComparison {
  source: string;
  context: string;
  evidence: string;
  positive: { features: number[]; baseline: number };
  negative: { features: number[]; baseline: number };
}

function preload(head: Head) {
  if (
    head.schema !== RANK_SCHEMA ||
    !Array.isArray(head.weights) ||
    head.weights.length !== 6 ||
    !head.weights.every((x) => Number.isFinite(x) && Math.abs(x) <= 2) ||
    digest([head.schema, head.weights, head.trainingDigest]) !== head.version
  )
    throw new Error('COGNITION_HEAD_INVALID');
  rankDelta([1, 0, 0, 0, 0, 0], head.weights);
  return Object.freeze([...head.weights]);
}

function read(db: SqliteDatabase, scope: ScopeRef) {
  return readControlPlaneRecordWithinTransaction<Slot>(db, namespace, scopeKey(scope), 'active');
}

export function trainingBase(home: string, scope: ScopeRef) {
  return withControlPlaneReadDatabase(home, (db) => {
    const record = read(db, scope);
    const head = record?.value.current;
    return {
      revision: record?.revision ?? null,
      weights: head ? preload(head) : [0, 0, 0, 0, 0, 0],
      digest: head?.trainingDigest,
    };
  });
}

// Resolve once per activation, never per candidate. No device, worker or network dependency.
export function snapshotRanker(db: SqliteDatabase, scopes: readonly ScopeRef[], query: string) {
  const heads = new Map<string, readonly number[]>();
  for (const scope of scopes) {
    try {
      const slot = read(db, scope)?.value;
      if (!slot?.current) continue;
      try {
        heads.set(scopeKey(scope), preload(slot.current));
      } catch {
        if (slot.previous) heads.set(scopeKey(scope), preload(slot.previous));
      }
    } catch {
      /* Corrupt optional state cannot block ordinary recall. */
    }
  }
  if (!heads.size) return undefined;
  return (memory: MemoryUnit) => {
    const weights = heads.get(scopeKey(memory.scope));
    return weights ? rankDelta(associationFeatures(query, memory), weights) : 0;
  };
}

// The worker supplies only numbers. The owner supplies the disjoint, independently evidenced holdout.
export function promoteRanker(
  home: string,
  scope: ScopeRef,
  expectedRevision: number | null,
  candidate: { schema: string; weights: number[] },
  training: readonly RankComparison[],
  holdout: readonly RankComparison[],
) {
  const head = { schema: candidate.schema, weights: candidate.weights, trainingDigest: digest(training), version: '' };
  head.version = digest([head.schema, head.weights, head.trainingDigest]);
  const weights = preload(head);
  const contexts = new Set<string>(),
    sources = new Set<string>(),
    evidence = new Set<string>();
  for (const row of [...training, ...holdout]) {
    if (!row.source.trim() || !row.context.trim() || !row.evidence.trim()) throw new Error('COGNITION_HEAD_EVIDENCE');
    for (const item of [row.positive, row.negative]) {
      if (
        !Number.isFinite(item.baseline) ||
        item.features.length !== 6 ||
        !item.features.every((x) => Number.isFinite(x) && x >= 0 && x <= 1)
      )
        throw new Error('COGNITION_HEAD_FEATURES');
    }
  }
  for (const row of training) {
    contexts.add(row.context);
    sources.add(row.source);
    evidence.add(row.evidence);
  }
  if (Math.min(contexts.size, sources.size, evidence.size) < 8 || holdout.length < 16)
    throw new Error('COGNITION_HEAD_SPARSE');
  for (const row of holdout) {
    if (contexts.has(row.context) || sources.has(row.source) || evidence.has(row.evidence))
      throw new Error('COGNITION_HEAD_LEAKAGE');
    contexts.add(row.context);
    sources.add(row.source);
    evidence.add(row.evidence);
  }
  return withControlPlaneTransaction(home, (db) => {
    const current = read(db, scope)?.value.current;
    const incumbent = current && preload(current);
    let wins = 0;
    for (const { positive, negative } of holdout) {
      const margin = (w?: readonly number[]) =>
        positive.baseline -
        negative.baseline +
        (w ? rankDelta(positive.features, w) - rankDelta(negative.features, w) : 0);
      const best = Math.max(margin(), margin(incumbent));
      if (best > 0 && margin(weights) <= 0) throw new Error('COGNITION_HEAD_REGRESSION');
      if (best <= 0 && margin(weights) > 0) wins++;
    }
    if (wins < 5) throw new Error('COGNITION_HEAD_NO_GAIN');
    return writeControlPlaneRecordWithinTransaction(db, {
      namespace,
      scope: scopeKey(scope),
      key: 'active',
      schemaVersion: 1,
      expectedRevision,
      value: { current: head, previous: current },
      action: 'cognition.rank.promote',
    });
  });
}

export function rollbackRanker(home: string, scope: ScopeRef, expectedRevision: number) {
  return withControlPlaneTransaction(home, (db) => {
    const slot = read(db, scope)?.value;
    if (!slot?.current) throw new Error('COGNITION_HEAD_ABSENT');
    if (slot.previous) preload(slot.previous);
    return writeControlPlaneRecordWithinTransaction(db, {
      namespace,
      scope: scopeKey(scope),
      key: 'active',
      schemaVersion: 1,
      expectedRevision,
      value: { current: slot.previous },
      action: 'cognition.rank.rollback',
    });
  });
}
