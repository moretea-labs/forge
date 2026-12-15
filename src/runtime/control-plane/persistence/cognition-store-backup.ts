import type { ScopeRef } from '../../../../packages/kernel/identity/api/index';
import { validateMemoryUnit, type MemoryEdge, type MemoryUnit } from '../../../../packages/kernel/cognition/api/index';
import { withControlPlaneReadDatabase, withControlPlaneTransaction, type SqliteDatabase } from './sqlite-store';
import type { CognitiveUsageDecision, CognitiveUsageObservation, CognitiveUsageRejectionKind } from './cognitive-usage';
export type { CognitiveUsageDecision, CognitiveUsageObservation, CognitiveUsageRejectionKind };

interface Statement {
  get(...parameters: unknown[]): unknown;
  all(...parameters: unknown[]): unknown[];
  run(...parameters: unknown[]): unknown;
  finalize?(): void;
}

export interface CognitionBackupSnapshot {
  schemaVersion: 1;
  memories: MemoryUnit[];
  edges: MemoryEdge[];
  usageObservations: CognitiveUsageObservation[];
}

export interface CognitionBackupStoreDeps {
  canonicalSchemaAvailable(database: SqliteDatabase): boolean;
  tablesAvailable(database: SqliteDatabase, tables: readonly string[]): boolean;
  statement<T>(database: SqliteDatabase, sql: string, operation: (prepared: Statement) => T): T;
  evidenceFor(database: SqliteDatabase, scope: ScopeRef, memoryId: string): { evidence: string[]; counter: string[] };
  rowToMemory(row: Record<string, unknown>, evidenceRefs: string[], counterEvidenceRefs: string[]): MemoryUnit;
  auditEdgeFromRow(row: Record<string, unknown>): MemoryEdge;
  scopeKey(scope: ScopeRef): [string, string];
  replaceDerivedIndexes(database: SqliteDatabase, memory: MemoryUnit): void;
  ensureSchema(database: SqliteDatabase): void;
  writeCognitiveMemoryEdgeWithinTransaction(database: SqliteDatabase, edge: MemoryEdge): MemoryEdge;
}

export function exportCognitionBackupSnapshotWithDeps(
  controllerHome: string,
  deps: CognitionBackupStoreDeps,
): CognitionBackupSnapshot {
  return withControlPlaneReadDatabase(controllerHome, (database) => {
    if (!deps.canonicalSchemaAvailable(database)) {
      return { schemaVersion: 1, memories: [], edges: [], usageObservations: [] };
    }
    const unitRows = deps.statement(
      database,
      'SELECT * FROM cognition_memory_units ORDER BY scope_kind ASC, scope_id ASC, memory_id ASC',
      (prepared) => prepared.all() as Array<Record<string, unknown>>,
    );
    const memories = unitRows.map((row) => {
      const scope = {
        schemaVersion: 1 as const,
        kind: row.scope_kind as ScopeRef['kind'],
        id: row.scope_id as string,
      };
      const refs = deps.evidenceFor(database, scope, row.memory_id as string);
      return deps.rowToMemory(row, refs.evidence, refs.counter);
    });
    const edgeRows = deps.statement(
      database,
      'SELECT * FROM cognition_memory_edges ORDER BY scope_kind ASC, scope_id ASC, edge_id ASC',
      (prepared) => prepared.all() as Array<Record<string, unknown>>,
    );
    const edges = edgeRows.map(deps.auditEdgeFromRow);
    const usageObservations: CognitiveUsageObservation[] = deps.tablesAvailable(database, ['cognition_memory_usage'])
      ? deps
          .statement(
            database,
            'SELECT * FROM cognition_memory_usage ORDER BY scope_kind ASC, scope_id ASC, memory_id ASC, observation_id ASC',
            (prepared) => prepared.all() as Array<Record<string, unknown>>,
          )
          .map((row) => ({
            observationId: row.observation_id as string,
            ...(row.association_json ? { association: JSON.parse(String(row.association_json)) } : {}),
            address: {
              scope: {
                schemaVersion: 1 as const,
                kind: row.scope_kind as ScopeRef['kind'],
                id: row.scope_id as string,
              },
              id: row.memory_id as string,
            },
            actorId: row.actor_id as string,
            decision: row.decision as CognitiveUsageDecision,
            ...(row.rejection_kind ? { rejectionKind: row.rejection_kind as CognitiveUsageRejectionKind } : {}),
            reason: row.reason as string,
            observedAt: row.observed_at as string,
          }))
      : [];
    return { schemaVersion: 1, memories, edges, usageObservations };
  });
}

function upsertBackupMemoryUnit(database: SqliteDatabase, memory: MemoryUnit, deps: CognitionBackupStoreDeps): void {
  const valid = validateMemoryUnit(memory);
  const [kind, id] = deps.scopeKey(valid.scope);
  deps.statement(
    database,
    `
    INSERT INTO cognition_memory_units (
      scope_kind, scope_id, memory_id, schema_version, revision, canonical_text, facets_json, concepts_json,
      confidence, utility, tier, payload_digest, payload_media_type, payload_bytes, source_kind, source_id,
      recorded_at, valid_from, expires_at, supersedes_id, retracted_at, retraction_reason
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(scope_kind, scope_id, memory_id) DO UPDATE SET
      schema_version=excluded.schema_version, revision=excluded.revision, canonical_text=excluded.canonical_text,
      facets_json=excluded.facets_json, concepts_json=excluded.concepts_json, confidence=excluded.confidence,
      utility=excluded.utility, tier=excluded.tier, payload_digest=excluded.payload_digest,
      payload_media_type=excluded.payload_media_type, payload_bytes=excluded.payload_bytes,
      source_kind=excluded.source_kind, source_id=excluded.source_id,
      recorded_at=excluded.recorded_at, valid_from=excluded.valid_from,
      expires_at=excluded.expires_at, supersedes_id=excluded.supersedes_id, retracted_at=excluded.retracted_at,
      retraction_reason=excluded.retraction_reason`,
    (prepared) =>
      prepared.run(
        kind,
        id,
        valid.id,
        valid.schemaVersion,
        valid.revision,
        valid.canonicalText,
        JSON.stringify(valid.facets),
        JSON.stringify(valid.concepts),
        valid.confidence,
        valid.utility,
        valid.tier,
        valid.payloadRef?.digest ?? null,
        valid.payloadRef?.mediaType ?? null,
        valid.payloadRef?.bytes ?? null,
        valid.provenance.sourceKind,
        valid.provenance.sourceId ?? null,
        valid.provenance.recordedAt,
        valid.validFrom,
        valid.expiresAt ?? null,
        valid.supersedesId ?? null,
        valid.retractedAt ?? null,
        valid.retractionReason ?? null,
      ),
  );
  deps.statement(
    database,
    'DELETE FROM cognition_memory_evidence WHERE scope_kind = ? AND scope_id = ? AND memory_id = ?',
    (prepared) => prepared.run(kind, id, valid.id),
  );
  const evidence = database.prepare(
    'INSERT OR IGNORE INTO cognition_memory_evidence (scope_kind, scope_id, memory_id, evidence_ref, evidence_kind) VALUES (?, ?, ?, ?, ?)',
  ) as Statement;
  try {
    for (const ref of valid.provenance.evidenceRefs) evidence.run(kind, id, valid.id, ref, 'support');
    for (const ref of valid.counterEvidenceRefs) evidence.run(kind, id, valid.id, ref, 'counter');
  } finally {
    evidence.finalize?.();
  }
  deps.replaceDerivedIndexes(database, valid);
}

export function restoreCognitionBackupSnapshotWithDeps(
  controllerHome: string,
  snapshot: CognitionBackupSnapshot,
  deps: CognitionBackupStoreDeps,
): { restoredMemories: number; restoredEdges: number; restoredUsageObservations: number } {
  return withControlPlaneTransaction(controllerHome, (database) => {
    deps.ensureSchema(database);
    for (const memory of snapshot.memories) {
      upsertBackupMemoryUnit(database, memory, deps);
    }
    let restoredEdges = 0;
    for (const edge of snapshot.edges) {
      deps.writeCognitiveMemoryEdgeWithinTransaction(database, edge);
      restoredEdges += 1;
    }
    let restoredUsageObservations = 0;
    for (const obs of snapshot.usageObservations) {
      const [kind, id] = deps.scopeKey(obs.address.scope);
      deps.statement(
        database,
        `
        INSERT OR IGNORE INTO cognition_memory_usage (
          scope_kind, scope_id, memory_id, observation_id, actor_id, decision,
          rejection_kind, reason, observed_at, association_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        (prepared) =>
          prepared.run(
            kind,
            id,
            obs.address.id,
            obs.observationId,
            obs.actorId,
            obs.decision,
            obs.rejectionKind ?? null,
            obs.reason,
            obs.observedAt,
            obs.association ? JSON.stringify(obs.association) : null,
          ),
      );
      restoredUsageObservations += 1;
    }
    return {
      restoredMemories: snapshot.memories.length,
      restoredEdges,
      restoredUsageObservations,
    };
  });
}
