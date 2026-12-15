import { createHash } from 'node:crypto';
import { RANK_SCHEMA, type MemoryAddress } from '../../../../packages/kernel/cognition/api/index';
import type { ScopeRef } from '../../../../packages/kernel/identity/api/index';
import type { RankComparison } from './cognitive-ranker';
import { withControlPlaneReadDatabase } from './sqlite-store';
import { statement } from './cognition-schema';
const hash = (s: string) => createHash('sha256').update(s).digest('hex');

/** Trusted persistence port. Callers still require a CognitiveWriteAuthorityPort. */
export type CognitiveUsageDecision = 'used' | 'rejected';
export type CognitiveUsageRejectionKind = 'irrelevant' | 'stale' | 'contradicted';

export interface RankSnapshot {
  revision: number;
  baseline: number;
  evidence?: string;
  source: string;
  query: string;
}

export interface CognitiveUsageObservation {
  observationId: string;
  association?: {
    schema: string;
    revision: number;
    context: string;
    features: number[];
    evidence: string[];
    snapshot?: RankSnapshot;
  };
  address: MemoryAddress;
  actorId: string;
  decision: CognitiveUsageDecision;
  reason: string;
  rejectionKind?: CognitiveUsageRejectionKind;
  observedAt: string;
}

interface Candidate {
  id: string;
  decision: string;
  context: string;
  features: number[];
  snapshot: RankSnapshot;
}
export function comparisons(rows: readonly Candidate[]): RankComparison[] {
  const groups = new Map<string, Candidate[]>();
  for (const row of rows) {
    if (!groups.has(row.context)) groups.set(row.context, []);
    groups.get(row.context)!.push(row);
  }
  const output: RankComparison[] = [];
  const seen = new Set<string>();
  for (const group of groups.values()) {
    const positive = group.find((r) => r.decision === 'used' && r.snapshot.evidence);
    if (!positive) continue;
    const negative = group.find(
      (r) => r.decision === 'rejected' && r.id !== positive.id && r.snapshot.query === positive.snapshot.query,
    );
    if (
      !negative ||
      group.some(
        (r) => (r.id === positive.id && r.decision !== 'used') || (r.id === negative.id && r.decision !== 'rejected'),
      )
    )
      continue;
    const { source, query: context, evidence } = positive.snapshot;
    const identities = [source, context, evidence!, negative.snapshot.source, hash(positive.id), hash(negative.id)];
    if (identities.some((id) => !id || seen.has(id))) continue;
    for (const id of identities) seen.add(id);
    const item = (r: Candidate) => ({ features: r.features, baseline: r.snapshot.baseline });
    output.push({ source, context, evidence: evidence!, positive: item(positive), negative: item(negative) });
  }
  return output;
}

export function readComparisons(home: string, scope: ScopeRef, actor: string, now: string) {
  const rows = withControlPlaneReadDatabase(home, (db) =>
    statement(
      db,
      `
    SELECT u.memory_id AS id,u.decision,u.association_json AS sample
    FROM cognition_memory_usage u JOIN cognition_memory_units m USING(scope_kind,scope_id,memory_id)
    WHERE u.scope_kind=? AND u.scope_id=? AND u.actor_id=? AND u.association_json IS NOT NULL
      AND m.retracted_at IS NULL AND m.valid_from<=? AND (m.expires_at IS NULL OR m.expires_at>?)
      AND m.revision=json_extract(u.association_json,'$.revision')
      AND json_extract(u.association_json,'$.schema')=?
      AND json_extract(u.association_json,'$.snapshot') IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM cognition_memory_usage v WHERE v.scope_kind=u.scope_kind AND v.scope_id=u.scope_id AND v.memory_id=u.memory_id AND v.rejection_kind IN ('stale','contradicted'))
      AND NOT EXISTS (SELECT 1 FROM cognition_memory_units v WHERE v.scope_kind=u.scope_kind AND v.scope_id=u.scope_id AND v.supersedes_id=u.memory_id)
    ORDER BY u.observed_at DESC,u.observation_id DESC LIMIT 1024`,
      (p) =>
        p.all(scope.kind, scope.id, actor, now, now, RANK_SCHEMA) as { id: string; decision: string; sample: string }[],
    ),
  );
  return comparisons(rows.map(({ id, decision, sample }) => ({ ...JSON.parse(sample), id, decision })).reverse());
}
