import { ensureSchema, statement, type Statement } from './cognition-schema';
import { createHash, randomUUID } from 'node:crypto';
import { snapshotRanker } from './cognitive-ranker';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ScopeRef } from '../../../../packages/kernel/identity/api/index';
import {
  activateMemory,
  associationFeatures,
  RANK_SCHEMA,
  cognitiveTerms,
  memoryAddressKey,
  validateMemoryEdge,
  validateMemoryPayloadRef,
  validateMemoryUnit,
  type ActivationOptions,
  type ActivationPack,
  type CognitiveMemoryStorePort,
  type CognitiveReadPort,
  type CognitiveUsageFeedback,
  type MemoryAddress,
  type MemoryEdge,
  type MemoryPayloadRef,
  type MemoryUnit,
} from '../../../../packages/kernel/cognition/api/index';
import {
  controlPlaneDatabasePath,
  withControlPlaneReadDatabase,
  withControlPlaneTransaction,
  type SqliteDatabase,
} from './sqlite-store';
import {
  exportCognitionBackupSnapshotWithDeps,
  restoreCognitionBackupSnapshotWithDeps,
  type CognitionBackupSnapshot,
  type CognitiveUsageDecision,
  type CognitiveUsageObservation,
  type CognitiveUsageRejectionKind,
} from './cognition-store-backup';

export const COGNITION_STORE_SCHEMA_VERSION = 1 as const;
const MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;
const CANONICAL_TABLES = ['cognition_memory_units', 'cognition_memory_evidence', 'cognition_memory_edges'] as const;
const CONCEPT_INDEX_TABLE = 'cognition_concept_index' as const;
const TERM_INDEX_TABLE = 'cognition_term_index' as const;

function scopeKey(scope: ScopeRef): [string, string] {
  return [scope.kind, scope.id];
}

function tablesAvailable(database: SqliteDatabase, tables: readonly string[]): boolean {
  const placeholders = tables.map(() => '?').join(',');
  const row = statement(
    database,
    `SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name IN (${placeholders})`,
    (prepared) => prepared.get(...tables) as { count?: number } | undefined,
  );
  return Number(row?.count ?? 0) === tables.length;
}

function canonicalSchemaAvailable(database: SqliteDatabase): boolean {
  return tablesAvailable(database, CANONICAL_TABLES);
}

function conceptIndexAvailable(database: SqliteDatabase): boolean {
  return tablesAvailable(database, [CONCEPT_INDEX_TABLE]);
}

function termIndexAvailable(database: SqliteDatabase): boolean {
  return tablesAvailable(database, [TERM_INDEX_TABLE]);
}

function derivedIndexesHealthy(database: SqliteDatabase): boolean {
  if (!conceptIndexAvailable(database) || !termIndexAvailable(database)) return false;
  try {
    statement(
      database,
      'SELECT scope_kind, scope_id, concept_id, memory_id FROM cognition_concept_index LIMIT 1',
      (prepared) => prepared.get(),
    );
    statement(database, 'SELECT scope_kind, scope_id, term, memory_id FROM cognition_term_index LIMIT 1', (prepared) =>
      prepared.get(),
    );
    return true;
  } catch {
    return false;
  }
}

function rowToMemory(row: Record<string, unknown>, evidenceRefs: string[], counterEvidenceRefs: string[]): MemoryUnit {
  const payloadDigest = row.payload_digest as string | null;
  const payloadRef: MemoryPayloadRef | undefined = payloadDigest
    ? validateMemoryPayloadRef({
        algorithm: 'sha256',
        digest: payloadDigest,
        mediaType: row.payload_media_type as string,
        bytes: Number(row.payload_bytes),
      })
    : undefined;
  return validateMemoryUnit({
    schemaVersion: 1,
    id: row.memory_id as string,
    revision: Number(row.revision),
    scope: { schemaVersion: 1, kind: row.scope_kind as ScopeRef['kind'], id: row.scope_id as string },
    facets: JSON.parse(row.facets_json as string) as string[],
    canonicalText: row.canonical_text as string,
    concepts: JSON.parse(row.concepts_json as string) as string[],
    ...(payloadRef ? { payloadRef } : {}),
    provenance: {
      sourceKind: row.source_kind as MemoryUnit['provenance']['sourceKind'],
      ...(row.source_id ? { sourceId: row.source_id as string } : {}),
      recordedAt: row.recorded_at as string,
      evidenceRefs,
    },
    confidence: Number(row.confidence),
    utility: Number(row.utility),
    tier: row.tier as MemoryUnit['tier'],
    validFrom: row.valid_from as string,
    ...(row.expires_at ? { expiresAt: row.expires_at as string } : {}),
    ...(row.supersedes_id ? { supersedesId: row.supersedes_id as string } : {}),
    counterEvidenceRefs,
    ...(row.retracted_at
      ? { retractedAt: row.retracted_at as string, retractionReason: row.retraction_reason as string }
      : {}),
  });
}

function evidenceFor(
  database: SqliteDatabase,
  scope: ScopeRef,
  memoryId: string,
): { evidence: string[]; counter: string[] } {
  const [kind, id] = scopeKey(scope);
  const rows = statement(
    database,
    `SELECT evidence_ref, evidence_kind FROM cognition_memory_evidence
     WHERE scope_kind = ? AND scope_id = ? AND memory_id = ?
     ORDER BY evidence_kind, evidence_ref`,
    (prepared) => prepared.all(kind, id, memoryId) as Array<{ evidence_ref: string; evidence_kind: string }>,
  );
  return {
    evidence: rows.filter((row) => row.evidence_kind === 'support').map((row) => row.evidence_ref),
    counter: rows.filter((row) => row.evidence_kind === 'counter').map((row) => row.evidence_ref),
  };
}

function readMemory(database: SqliteDatabase, scope: ScopeRef, memoryId: string): MemoryUnit | undefined {
  if (!canonicalSchemaAvailable(database)) return undefined;
  const [kind, id] = scopeKey(scope);
  const row = statement(
    database,
    `SELECT * FROM cognition_memory_units WHERE scope_kind = ? AND scope_id = ? AND memory_id = ?`,
    (prepared) => prepared.get(kind, id, memoryId) as Record<string, unknown> | undefined,
  );
  if (!row) return undefined;
  const refs = evidenceFor(database, scope, memoryId);
  return rowToMemory(row, refs.evidence, refs.counter);
}

function readAddresses(database: SqliteDatabase, addresses: readonly MemoryAddress[]): MemoryUnit[] {
  if (!addresses.length || !canonicalSchemaAvailable(database)) return [];
  const unique = [...new Map(addresses.map((address) => [memoryAddressKey(address), address])).values()].slice(0, 512);
  const predicate = unique.map(() => '(scope_kind = ? AND scope_id = ? AND memory_id = ?)').join(' OR ');
  const params = unique.flatMap((address) => [address.scope.kind, address.scope.id, address.id]);
  const rows = statement(
    database,
    `SELECT * FROM cognition_memory_units WHERE ${predicate}`,
    (prepared) => prepared.all(...params) as Array<Record<string, unknown>>,
  );
  // One indexed evidence read for the batch instead of an N+1 SELECT loop.
  // Preserve evidenceFor() ordering for stable provenance.
  if (!rows.length) return [];
  const keys = rows.map((row) => [row.scope_kind, row.scope_id, row.memory_id]);
  const evidenceRows = statement(
    database,
    `
    SELECT scope_kind, scope_id, memory_id, evidence_ref, evidence_kind
    FROM cognition_memory_evidence
    WHERE (scope_kind, scope_id, memory_id) IN (VALUES ${keys.map(() => '(?, ?, ?)').join(', ')})
    ORDER BY evidence_kind, evidence_ref
  `,
    (prepared) =>
      prepared.all(...keys.flat()) as Array<{
        scope_kind: string;
        scope_id: string;
        memory_id: string;
        evidence_ref: string;
        evidence_kind: string;
      }>,
  );
  const evidenceByMemory = new Map<string, { evidence: string[]; counter: string[] }>();
  const addressKey = (kind: string, scopeId: string, memoryId: string) => JSON.stringify([kind, scopeId, memoryId]);
  for (const row of evidenceRows) {
    const key = addressKey(row.scope_kind, row.scope_id, row.memory_id);
    let refs = evidenceByMemory.get(key);
    if (!refs) {
      refs = { evidence: [], counter: [] };
      evidenceByMemory.set(key, refs);
    }
    if (row.evidence_kind === 'support') refs.evidence.push(row.evidence_ref);
    if (row.evidence_kind === 'counter') refs.counter.push(row.evidence_ref);
  }
  return rows.map((row) => {
    const refs = evidenceByMemory.get(
      addressKey(row.scope_kind as string, row.scope_id as string, row.memory_id as string),
    );
    return rowToMemory(row, refs?.evidence ?? [], refs?.counter ?? []);
  });
}

function readByIds(database: SqliteDatabase, scopes: readonly ScopeRef[], ids: readonly string[]): MemoryUnit[] {
  const addresses = scopes.flatMap((scope) => [...new Set(ids)].slice(0, 512).map((id) => ({ scope, id })));
  return readAddresses(database, addresses);
}

function deleteDerivedIndexesForMemory(
  database: SqliteDatabase,
  scopeKind: string,
  scopeId: string,
  memoryId: string,
): number {
  const conceptDeleted = statement(
    database,
    `DELETE FROM cognition_concept_index WHERE scope_kind = ? AND scope_id = ? AND memory_id = ?`,
    (prepared) => prepared.run(scopeKind, scopeId, memoryId) as { changes?: number },
  );
  const termDeleted = statement(
    database,
    `DELETE FROM cognition_term_index WHERE scope_kind = ? AND scope_id = ? AND memory_id = ?`,
    (prepared) => prepared.run(scopeKind, scopeId, memoryId) as { changes?: number },
  );
  return (conceptDeleted?.changes ?? 0) + (termDeleted?.changes ?? 0);
}

function replaceDerivedIndexes(database: SqliteDatabase, memory: MemoryUnit): void {
  const [kind, id] = scopeKey(memory.scope);
  deleteDerivedIndexesForMemory(database, kind, id, memory.id);
  // Retracted units stay auditable in cognition_memory_units but must not bloat active lookup indexes.
  if (memory.retractedAt) return;
  // When a newer memory supersedes an older one, drop the superseded entry from active lookup indexes.
  if (memory.supersedesId) {
    deleteDerivedIndexesForMemory(database, kind, id, memory.supersedesId);
  }

  const concepts = database.prepare(
    `INSERT OR IGNORE INTO cognition_concept_index (scope_kind, scope_id, concept_id, memory_id) VALUES (?, ?, ?, ?)`,
  ) as Statement;
  const terms = database.prepare(
    `INSERT OR IGNORE INTO cognition_term_index (scope_kind, scope_id, term, memory_id) VALUES (?, ?, ?, ?)`,
  ) as Statement;
  try {
    for (const concept of memory.concepts) concepts.run(kind, id, concept, memory.id);
    for (const term of cognitiveTerms(
      `${memory.canonicalText}\n${memory.concepts.join(' ')}\n${memory.facets.join(' ')}`,
    )) {
      terms.run(kind, id, term, memory.id);
    }
  } finally {
    concepts.finalize?.();
    terms.finalize?.();
  }
}

function writeCognitiveMemoryUnitWithinTransaction(
  database: SqliteDatabase,
  memory: MemoryUnit,
  expectedRevision?: number | null,
): MemoryUnit {
  ensureSchema(database);
  validateMemoryUnit(memory);
  const existing = readMemory(database, memory.scope, memory.id);
  if (expectedRevision !== undefined) {
    const matches = expectedRevision === null ? existing === undefined : existing?.revision === expectedRevision;
    if (!matches) throw new Error('COGNITION_MEMORY_REVISION_CONFLICT');
  }
  const requiredRevision = (existing?.revision ?? 0) + 1;
  if (memory.revision !== requiredRevision) throw new Error('COGNITION_MEMORY_REVISION_INVALID');

  const [kind, id] = scopeKey(memory.scope);
  statement(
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
        memory.id,
        memory.schemaVersion,
        memory.revision,
        memory.canonicalText,
        JSON.stringify(memory.facets),
        JSON.stringify(memory.concepts),
        memory.confidence,
        memory.utility,
        memory.tier,
        memory.payloadRef?.digest ?? null,
        memory.payloadRef?.mediaType ?? null,
        memory.payloadRef?.bytes ?? null,
        memory.provenance.sourceKind,
        memory.provenance.sourceId ?? null,
        memory.provenance.recordedAt,
        memory.validFrom,
        memory.expiresAt ?? null,
        memory.supersedesId ?? null,
        memory.retractedAt ?? null,
        memory.retractionReason ?? null,
      ),
  );

  statement(
    database,
    `DELETE FROM cognition_memory_evidence WHERE scope_kind = ? AND scope_id = ? AND memory_id = ?`,
    (prepared) => prepared.run(kind, id, memory.id),
  );
  const evidence = database.prepare(
    `INSERT OR IGNORE INTO cognition_memory_evidence (scope_kind, scope_id, memory_id, evidence_ref, evidence_kind)
     VALUES (?, ?, ?, ?, ?)`,
  ) as Statement;
  try {
    for (const ref of memory.provenance.evidenceRefs) evidence.run(kind, id, memory.id, ref, 'support');
    for (const ref of memory.counterEvidenceRefs) evidence.run(kind, id, memory.id, ref, 'counter');
  } finally {
    evidence.finalize?.();
  }
  replaceDerivedIndexes(database, memory);
  return memory;
}

function writeCognitiveMemoryEdgeWithinTransaction(database: SqliteDatabase, edge: MemoryEdge): MemoryEdge {
  ensureSchema(database);
  validateMemoryEdge(edge);
  if (!readMemory(database, edge.scope, edge.fromId) || !readMemory(database, edge.scope, edge.toId)) {
    throw new Error('COGNITION_EDGE_ENDPOINT_MISSING');
  }
  const [kind, id] = scopeKey(edge.scope);
  statement(
    database,
    `
    INSERT INTO cognition_memory_edges (
      scope_kind, scope_id, edge_id, from_memory_id, to_memory_id, relation, weight, evidence_json,
      recorded_at, expires_at, retracted_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(scope_kind, scope_id, edge_id) DO UPDATE SET
      from_memory_id=excluded.from_memory_id, to_memory_id=excluded.to_memory_id,
      relation=excluded.relation, weight=excluded.weight, evidence_json=excluded.evidence_json,
      recorded_at=excluded.recorded_at, expires_at=excluded.expires_at, retracted_at=excluded.retracted_at`,
    (prepared) =>
      prepared.run(
        kind,
        id,
        edge.id,
        edge.fromId,
        edge.toId,
        edge.relation,
        edge.weight,
        JSON.stringify(edge.evidenceRefs),
        edge.recordedAt,
        edge.expiresAt ?? null,
        edge.retractedAt ?? null,
      ),
  );
  return edge;
}

/** Trusted persistence port. Callers still require a CognitiveWriteAuthorityPort. */
import type { RankSnapshot } from './cognitive-usage';
export type { CognitiveUsageObservation, CognitiveUsageDecision, CognitiveUsageRejectionKind };
export type { RankSnapshot };

export function recordCognitiveUsageObservation(
  controllerHome: string,
  input: CognitiveUsageObservation,
  context?: { query: string; identity: string; evidenceRefs: string[]; snapshot?: RankSnapshot },
): CognitiveUsageObservation {
  const observationId = input.observationId.trim();
  const actorId = input.actorId.trim();
  const reason = input.reason.trim();
  if (!observationId || observationId.length > 512) throw new Error('COGNITION_USAGE_OBSERVATION_ID_INVALID');
  if (!actorId || actorId.length > 512) throw new Error('COGNITION_USAGE_ACTOR_INVALID');
  if (!reason || reason.length > 1_000) throw new Error('COGNITION_USAGE_REASON_INVALID');
  if (!['used', 'rejected'].includes(input.decision)) throw new Error('COGNITION_USAGE_DECISION_INVALID');
  if (input.decision === 'rejected' && !['irrelevant', 'stale', 'contradicted'].includes(input.rejectionKind ?? '')) {
    throw new Error('COGNITION_USAGE_REJECTION_KIND_REQUIRED');
  }
  if (input.decision === 'used' && input.rejectionKind !== undefined)
    throw new Error('COGNITION_USAGE_REJECTION_KIND_UNEXPECTED');
  if (!Number.isFinite(Date.parse(input.observedAt))) throw new Error('COGNITION_USAGE_TIME_INVALID');
  memoryAddressKey(input.address);

  return withControlPlaneTransaction(controllerHome, (database) => {
    ensureSchema(database);
    const memory = readMemory(database, input.address.scope, input.address.id);
    if (!memory) throw new Error('COGNITION_USAGE_MEMORY_NOT_FOUND');
    const hash = (text: string) => createHash('sha256').update(text).digest('hex');
    const association = context?.query.trim()
      ? {
          schema: RANK_SCHEMA,
          ...(context.snapshot?.revision === memory.revision ? { snapshot: context.snapshot } : {}),
          revision: memory.revision,
          context: hash(JSON.stringify([actorId, context.identity, context.query])),
          features: associationFeatures(context.query.slice(0, 8192), memory),
          evidence: [...new Set(context.evidenceRefs.filter((ref) => ref.trim()).map(hash))].sort().slice(0, 32),
        }
      : undefined;
    const [kind, id] = scopeKey(input.address.scope);
    statement(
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
          input.address.id,
          observationId,
          actorId,
          input.decision,
          input.rejectionKind ?? null,
          reason,
          input.observedAt,
          association ? JSON.stringify(association) : null,
        ),
    );
    return {
      ...input,
      ...(association ? { association } : {}),
      observationId,
      actorId,
      reason,
    };
  });
}

export function readCognitiveUsageFeedback(
  controllerHome: string,
  scopes: readonly ScopeRef[],
): CognitiveUsageFeedback[] {
  const uniqueScopes = [...new Map(scopes.map((scope) => [`${scope.kind}:${scope.id}`, scope])).values()].slice(0, 32);
  if (!uniqueScopes.length) return [];
  return withControlPlaneReadDatabase(controllerHome, (database) => {
    if (!tablesAvailable(database, ['cognition_memory_usage'])) return [];
    const predicate = scopePredicate(uniqueScopes);
    const rows = statement(
      database,
      `
      SELECT scope_kind, scope_id, memory_id,
        SUM(CASE WHEN decision = 'used' THEN 1 ELSE 0 END) AS used_count,
        SUM(CASE WHEN decision = 'rejected' THEN 1 ELSE 0 END) AS rejected_count,
        SUM(CASE WHEN rejection_kind = 'contradicted' THEN 1 ELSE 0 END) AS conflict_count,
        SUM(CASE WHEN rejection_kind = 'stale' THEN 1 ELSE 0 END) AS stale_count
      FROM cognition_memory_usage
      WHERE ${predicate.sql}
      GROUP BY scope_kind, scope_id, memory_id
      ORDER BY scope_kind ASC, scope_id ASC, memory_id ASC
      LIMIT 512`,
      (prepared) =>
        prepared.all(...predicate.params) as Array<{
          scope_kind: ScopeRef['kind'];
          scope_id: string;
          memory_id: string;
          used_count: number;
          rejected_count: number;
          conflict_count: number;
          stale_count: number;
        }>,
    );
    return rows.map((row) => ({
      address: {
        scope: { schemaVersion: 1, kind: row.scope_kind, id: row.scope_id },
        id: row.memory_id,
      },
      usedCount: Number(row.used_count),
      rejectedCount: Number(row.rejected_count),
      conflictCount: Number(row.conflict_count),
      staleCount: Number(row.stale_count),
    }));
  });
}

export function cognitionMemoryStore(controllerHome: string): CognitiveMemoryStorePort {
  let transaction: SqliteDatabase | undefined;
  return {
    transaction(operation) {
      if (transaction) return operation();
      return withControlPlaneTransaction(controllerHome, (database) => {
        transaction = database;
        try {
          return operation();
        } finally {
          transaction = undefined;
        }
      });
    },
    read(scope, id) {
      if (transaction) return readMemory(transaction, scope, id);
      return withControlPlaneReadDatabase(controllerHome, (database) => readMemory(database, scope, id));
    },
    write(memory, expectedRevision) {
      if (!transaction) throw new Error('COGNITION_TRANSACTION_REQUIRED');
      return writeCognitiveMemoryUnitWithinTransaction(transaction, memory, expectedRevision);
    },
    writeEdge(edge) {
      if (!transaction) throw new Error('COGNITION_TRANSACTION_REQUIRED');
      return writeCognitiveMemoryEdgeWithinTransaction(transaction, edge);
    },
  };
}

export function cognitionCasRoot(controllerHome: string): string {
  return join(dirname(controlPlaneDatabasePath(controllerHome)), 'cognition-cas', 'sha256');
}

function casRoot(controllerHome: string): string {
  return cognitionCasRoot(controllerHome);
}

export function putCognitivePayload(
  controllerHome: string,
  payload: Uint8Array | string,
  mediaType = 'text/plain; charset=utf-8',
): MemoryPayloadRef {
  const bytes = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : Buffer.from(payload);
  if (bytes.byteLength > MAX_PAYLOAD_BYTES) throw new Error('COGNITION_PAYLOAD_TOO_LARGE');
  const ref = validateMemoryPayloadRef({
    algorithm: 'sha256',
    digest: createHash('sha256').update(bytes).digest('hex'),
    mediaType,
    bytes: bytes.byteLength,
  });
  const root = casRoot(controllerHome);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const target = join(root, ref.digest);
  if (!existsSync(target)) {
    const temp = `${target}.${process.pid}.${randomUUID()}.tmp`;
    try { writeFileSync(temp, bytes, { flag: 'wx', mode: 0o600 }); renameSync(temp, target); }
    catch (error) { try { if (existsSync(temp)) unlinkSync(temp); } catch {} if (!existsSync(target)) throw error; }
  }
  return ref;
}

export function readCognitivePayload(controllerHome: string, input: MemoryPayloadRef): Buffer {
  const ref = validateMemoryPayloadRef(input);
  const bytes = readFileSync(join(casRoot(controllerHome), ref.digest));
  if (bytes.byteLength !== ref.bytes || createHash('sha256').update(bytes).digest('hex') !== ref.digest) {
    throw new Error('COGNITION_PAYLOAD_CORRUPT');
  }
  return bytes;
}

function scopePredicate(scopes: readonly ScopeRef[]): { sql: string; params: unknown[] } {
  if (!scopes.length) return { sql: '0', params: [] };
  return {
    sql: scopes.map(() => '(scope_kind = ? AND scope_id = ?)').join(' OR '),
    params: scopes.flatMap((scope) => [scope.kind, scope.id]),
  };
}

function readPortForDatabase(database: SqliteDatabase): CognitiveReadPort {
  return {
    readByIds(scopes, ids) {
      return readByIds(database, scopes, [...new Set(ids)].slice(0, 512));
    },
    readByAddresses(addresses) {
      return readAddresses(database, addresses);
    },
    exactByConcept(scopes, concepts, limit, activeAt = new Date().toISOString()) {
      if (!conceptIndexAvailable(database) || !scopes.length || !concepts.length) return [];
      const scope = scopePredicate(scopes);
      const uniqueConcepts = [...new Set(concepts)].slice(0, 128);
      const placeholders = uniqueConcepts.map(() => '?').join(',');
      const rows = statement(
        database,
        `
        SELECT scope_kind, scope_id, memory_id, COUNT(*) AS hits
        FROM cognition_concept_index c
        WHERE (${scope.sql}) AND concept_id IN (${placeholders})
          AND EXISTS (
            SELECT 1 FROM cognition_memory_units m
            WHERE m.scope_kind = c.scope_kind AND m.scope_id = c.scope_id AND m.memory_id = c.memory_id
              AND m.retracted_at IS NULL AND m.valid_from <= ? AND (m.expires_at IS NULL OR m.expires_at > ?)
              AND NOT EXISTS (
                SELECT 1 FROM cognition_memory_units s
                WHERE s.scope_kind = m.scope_kind AND s.scope_id = m.scope_id
                  AND s.supersedes_id = m.memory_id AND s.retracted_at IS NULL
              )
          )
        GROUP BY scope_kind, scope_id, memory_id
        ORDER BY hits DESC, scope_kind ASC, scope_id ASC, memory_id ASC
        LIMIT ?`,
        (prepared) =>
          prepared.all(...scope.params, ...uniqueConcepts, activeAt, activeAt, limit) as Array<{
            scope_kind: ScopeRef['kind'];
            scope_id: string;
            memory_id: string;
          }>,
      );
      return readAddresses(
        database,
        rows.map((row) => ({ scope: { schemaVersion: 1, kind: row.scope_kind, id: row.scope_id }, id: row.memory_id })),
      );
    },
    lexical(scopes, terms, limit, activeAt = new Date().toISOString()) {
      if (!termIndexAvailable(database) || !scopes.length || !terms.length) return [];
      const scope = scopePredicate(scopes);
      const uniqueTerms = [...new Set(terms)].slice(0, 128);
      const placeholders = uniqueTerms.map(() => '?').join(',');
      const rows = statement(
        database,
        `
        SELECT scope_kind, scope_id, memory_id, COUNT(*) AS hits
        FROM cognition_term_index t
        WHERE (${scope.sql}) AND term IN (${placeholders})
          AND EXISTS (
            SELECT 1 FROM cognition_memory_units m
            WHERE m.scope_kind = t.scope_kind AND m.scope_id = t.scope_id AND m.memory_id = t.memory_id
              AND m.retracted_at IS NULL AND m.valid_from <= ? AND (m.expires_at IS NULL OR m.expires_at > ?)
              AND NOT EXISTS (
                SELECT 1 FROM cognition_memory_units s
                WHERE s.scope_kind = m.scope_kind AND s.scope_id = m.scope_id
                  AND s.supersedes_id = m.memory_id AND s.retracted_at IS NULL
              )
          )
        GROUP BY scope_kind, scope_id, memory_id
        ORDER BY hits DESC, scope_kind ASC, scope_id ASC, memory_id ASC
        LIMIT ?`,
        (prepared) =>
          prepared.all(...scope.params, ...uniqueTerms, activeAt, activeAt, limit) as Array<{
            scope_kind: ScopeRef['kind'];
            scope_id: string;
            memory_id: string;
          }>,
      );
      return readAddresses(
        database,
        rows.map((row) => ({ scope: { schemaVersion: 1, kind: row.scope_kind, id: row.scope_id }, id: row.memory_id })),
      );
    },
    neighbors(seeds, limit, activeAt = new Date().toISOString()) {
      if (!canonicalSchemaAvailable(database) || !seeds.length) return [];
      const uniqueSeeds = [...new Map(seeds.map((seed) => [memoryAddressKey(seed), seed])).values()].slice(0, 128);
      const seedValues = uniqueSeeds.map(() => '(?, ?, ?)').join(',');
      const seedParams = uniqueSeeds.flatMap((seed) => [seed.scope.kind, seed.scope.id, seed.id]);
      const rows = statement(
        database,
        `
        WITH seeds(scope_kind, scope_id, memory_id) AS (VALUES ${seedValues})
        SELECT * FROM (
          SELECT e.*, s.memory_id AS seed_memory_id, e.to_memory_id AS target_memory_id
          FROM seeds s
          JOIN cognition_memory_edges e
            ON e.scope_kind = s.scope_kind AND e.scope_id = s.scope_id AND e.from_memory_id = s.memory_id
          JOIN cognition_memory_units m
            ON m.scope_kind = e.scope_kind AND m.scope_id = e.scope_id AND m.memory_id = e.to_memory_id
          WHERE e.retracted_at IS NULL AND (e.expires_at IS NULL OR e.expires_at > ?)
            AND m.retracted_at IS NULL AND m.valid_from <= ? AND (m.expires_at IS NULL OR m.expires_at > ?)
          UNION ALL
          SELECT e.*, s.memory_id AS seed_memory_id, e.from_memory_id AS target_memory_id
          FROM seeds s
          JOIN cognition_memory_edges e
            ON e.scope_kind = s.scope_kind AND e.scope_id = s.scope_id AND e.to_memory_id = s.memory_id
          JOIN cognition_memory_units m
            ON m.scope_kind = e.scope_kind AND m.scope_id = e.scope_id AND m.memory_id = e.from_memory_id
          WHERE e.retracted_at IS NULL AND (e.expires_at IS NULL OR e.expires_at > ?)
            AND m.retracted_at IS NULL AND m.valid_from <= ? AND (m.expires_at IS NULL OR m.expires_at > ?)
        ) AS combined
        ORDER BY weight DESC, recorded_at DESC, scope_kind ASC, scope_id ASC, edge_id ASC, seed_memory_id ASC
        LIMIT ?`,
        (prepared) =>
          prepared.all(...seedParams, activeAt, activeAt, activeAt, activeAt, activeAt, activeAt, limit) as Array<
            Record<string, unknown>
          >,
      );
      const seedKeys = new Map(uniqueSeeds.map((seed) => [memoryAddressKey(seed), seed]));
      const expansions: Array<{ edge: MemoryEdge; from: MemoryAddress; target: MemoryAddress }> = [];
      for (const row of rows) {
        const scope = {
          schemaVersion: 1 as const,
          kind: row.scope_kind as ScopeRef['kind'],
          id: row.scope_id as string,
        };
        const seed = seedKeys.get(memoryAddressKey({ scope, id: row.seed_memory_id as string }));
        if (!seed) continue;
        const target = { scope, id: row.target_memory_id as string };
        const edge = validateMemoryEdge({
          schemaVersion: 1,
          id: row.edge_id as string,
          scope,
          fromId: row.from_memory_id as string,
          toId: row.to_memory_id as string,
          relation: row.relation as string,
          weight: Number(row.weight),
          evidenceRefs: JSON.parse(row.evidence_json as string) as string[],
          recordedAt: row.recorded_at as string,
          ...(row.expires_at ? { expiresAt: row.expires_at as string } : {}),
          ...(row.retracted_at ? { retractedAt: row.retracted_at as string } : {}),
        });
        expansions.push({ edge, from: seed, target });
      }
      const memoryByAddress = new Map(
        readAddresses(
          database,
          expansions.map((item) => item.target),
        ).map((memory) => [memoryAddressKey({ scope: memory.scope, id: memory.id }), memory]),
      );
      return expansions.flatMap((item) => {
        const memory = memoryByAddress.get(memoryAddressKey(item.target));
        return memory ? [{ edge: item.edge, from: item.from, memory }] : [];
      });
    },
  };
}

export interface CognitiveAuditQuery {
  scopes: readonly ScopeRef[];
  allScopes?: boolean;
  scopeKind?: ScopeRef['kind'];
  scopeId?: string;
  query?: string;
  memoryId?: string;
  concept?: string;
  facet?: string;
  sourceKind?: MemoryUnit['provenance']['sourceKind'];
  memoryFilter?: (memory: MemoryUnit) => boolean;
  includeRetracted?: boolean;
  collapseDerived?: boolean;
  offset?: number;
  limit?: number;
}

export interface CognitiveAuditEntry {
  memory: MemoryUnit;
  relations: MemoryEdge[];
  derivedCount?: number;
  derivedIds?: string[];
}

export interface CognitiveAuditResult {
  items: CognitiveAuditEntry[];
  inspected: number;
  totalCount: number;
  offset: number;
  hasMore: boolean;
  truncated: boolean;
}

function auditEdgeFromRow(row: Record<string, unknown>): MemoryEdge {
  return validateMemoryEdge({
    schemaVersion: 1,
    id: row.edge_id as string,
    scope: { schemaVersion: 1, kind: row.scope_kind as ScopeRef['kind'], id: row.scope_id as string },
    fromId: row.from_memory_id as string,
    toId: row.to_memory_id as string,
    relation: row.relation as string,
    weight: Number(row.weight),
    evidenceRefs: JSON.parse(row.evidence_json as string) as string[],
    recordedAt: row.recorded_at as string,
    ...(row.expires_at ? { expiresAt: row.expires_at as string } : {}),
    ...(row.retracted_at ? { retractedAt: row.retracted_at as string } : {}),
  });
}

export function auditCognitiveMemory(controllerHome: string, input: CognitiveAuditQuery): CognitiveAuditResult {
  const limit = Math.max(1, Math.min(Math.trunc(input.limit ?? 24), 100));
  const offset = Math.max(0, Math.trunc(input.offset ?? 0));
  const uniqueScopes = [...new Map(input.scopes.map((scope) => [`${scope.kind}:${scope.id}`, scope])).values()].slice(
    0,
    64,
  );
  if (!input.allScopes && !uniqueScopes.length) {
    return { items: [], inspected: 0, totalCount: 0, offset, hasMore: false, truncated: false };
  }
  return withControlPlaneReadDatabase(controllerHome, (database) => {
    if (!canonicalSchemaAvailable(database)) {
      return { items: [], inspected: 0, totalCount: 0, offset, hasMore: false, truncated: false };
    }
    const params: unknown[] = [];
    const clauses: string[] = [];
    if (uniqueScopes.length > 0) {
      clauses.push(`(${uniqueScopes.map(() => '(scope_kind = ? AND scope_id = ?)').join(' OR ')})`);
      params.push(...uniqueScopes.flatMap((scope) => [scope.kind, scope.id]));
    } else if (input.allScopes) {
      if (input.scopeKind) {
        clauses.push('scope_kind = ?');
        params.push(input.scopeKind);
      }
      if (input.scopeId?.trim()) {
        clauses.push('scope_id = ?');
        params.push(input.scopeId.trim());
      }
    }
    if (!input.includeRetracted) {
      clauses.push('retracted_at IS NULL');
    }
    if (input.memoryId?.trim()) {
      clauses.push('memory_id = ?');
      params.push(input.memoryId.trim());
    }
    if (input.sourceKind) {
      clauses.push('source_kind = ?');
      params.push(input.sourceKind);
    }
    const whereClause = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const scanLimit = Math.min(2_000, Math.max((offset + limit) * 4, 512));
    const rows = statement(
      database,
      `
      SELECT * FROM cognition_memory_units
      ${whereClause}
      ORDER BY utility DESC, confidence DESC, recorded_at DESC, scope_kind ASC, scope_id ASC, memory_id ASC
      LIMIT ?`,
      (prepared) => prepared.all(...params, scanLimit) as Array<Record<string, unknown>>,
    );
    const exactMemoryId = input.memoryId?.trim();
    const queryTerms = cognitiveTerms(input.query?.slice(0, 8_192) ?? '');
    const concept = input.concept?.trim();
    const facet = input.facet?.trim();
    const filteredMemories = rows
      .map((row) => {
        const scope = {
          schemaVersion: 1 as const,
          kind: row.scope_kind as ScopeRef['kind'],
          id: row.scope_id as string,
        };
        const refs = evidenceFor(database, scope, row.memory_id as string);
        return rowToMemory(row, refs.evidence, refs.counter);
      })
      .filter((memory) => !concept || memory.concepts.includes(concept))
      .filter((memory) => !facet || memory.facets.includes(facet))
      .filter((memory) => !input.memoryFilter || input.memoryFilter(memory))
      .filter((memory) => {
        if (!queryTerms.size || exactMemoryId === memory.id) return true;
        const terms = cognitiveTerms(
          [
            memory.id,
            memory.canonicalText,
            ...memory.concepts,
            ...memory.facets,
            memory.provenance.sourceId ?? '',
          ].join('\n'),
        );
        for (const term of queryTerms) if (terms.has(term)) return true;
        return false;
      });

    const derivedByParent = new Map<string, string[]>();
    const foldedChildAddresses = new Set<string>();
    if (input.collapseDerived && filteredMemories.length > 0) {
      const candidateAddresses = new Set(
        filteredMemories.map((memory) => memoryAddressKey({ scope: memory.scope, id: memory.id })),
      );
      const derivedRows = statement(
        database,
        `
        SELECT scope_kind, scope_id, from_memory_id, to_memory_id
        FROM cognition_memory_edges
        WHERE relation = 'derived_from' AND retracted_at IS NULL
        LIMIT 4000`,
        (prepared) =>
          prepared.all() as Array<{
            scope_kind: ScopeRef['kind'];
            scope_id: string;
            from_memory_id: string;
            to_memory_id: string;
          }>,
      );
      for (const edgeRow of derivedRows) {
        const scope: ScopeRef = { schemaVersion: 1, kind: edgeRow.scope_kind, id: edgeRow.scope_id };
        const parentAddr = memoryAddressKey({ scope, id: edgeRow.from_memory_id });
        const childAddr = memoryAddressKey({ scope, id: edgeRow.to_memory_id });
        if (!candidateAddresses.has(parentAddr) || !candidateAddresses.has(childAddr)) continue;
        if (parentAddr === childAddr) continue;
        const children = derivedByParent.get(parentAddr) ?? [];
        if (!children.includes(edgeRow.to_memory_id)) {
          children.push(edgeRow.to_memory_id);
          derivedByParent.set(parentAddr, children);
        }
        foldedChildAddresses.add(childAddr);
      }
    }

    const visibleMemories = foldedChildAddresses.size
      ? filteredMemories.filter(
          (memory) => !foldedChildAddresses.has(memoryAddressKey({ scope: memory.scope, id: memory.id })),
        )
      : filteredMemories;
    const totalCount = visibleMemories.length;
    const selected = visibleMemories.slice(offset, offset + limit);
    const relationRows = selected.length
      ? statement(
          database,
          `
      SELECT * FROM cognition_memory_edges
      WHERE ${selected.map(() => '(scope_kind = ? AND scope_id = ? AND (from_memory_id = ? OR to_memory_id = ?))').join(' OR ')}
      ORDER BY recorded_at DESC, weight DESC, edge_id ASC
      LIMIT 512`,
          (prepared) =>
            prepared.all(
              ...selected.flatMap((memory) => [memory.scope.kind, memory.scope.id, memory.id, memory.id]),
            ) as Array<Record<string, unknown>>,
        )
      : [];
    const relations = relationRows.map(auditEdgeFromRow);
    const hasMore = offset + selected.length < totalCount || rows.length >= scanLimit;
    return {
      items: selected.map((memory) => {
        const addr = memoryAddressKey({ scope: memory.scope, id: memory.id });
        const derivedIds = derivedByParent.get(addr);
        return {
          memory,
          relations: relations
            .filter(
              (edge) =>
                edge.scope.kind === memory.scope.kind &&
                edge.scope.id === memory.scope.id &&
                (edge.fromId === memory.id || edge.toId === memory.id),
            )
            .slice(0, 32),
          ...(derivedIds && derivedIds.length > 0
            ? { derivedCount: derivedIds.length, derivedIds: derivedIds.slice(0, 32) }
            : {}),
        };
      }),
      inspected: rows.length,
      totalCount,
      offset,
      hasMore,
      truncated: hasMore,
    };
  });
}

export function cognitionReadPort(controllerHome: string): CognitiveReadPort {
  return {
    readByIds: (scopes, ids) =>
      withControlPlaneReadDatabase(controllerHome, (database) => readPortForDatabase(database).readByIds(scopes, ids)),
    readByAddresses: (addresses) =>
      withControlPlaneReadDatabase(controllerHome, (database) =>
        readPortForDatabase(database).readByAddresses(addresses),
      ),
    exactByConcept: (scopes, concepts, limit, activeAt) =>
      withControlPlaneReadDatabase(controllerHome, (database) =>
        readPortForDatabase(database).exactByConcept(scopes, concepts, limit, activeAt),
      ),
    lexical: (scopes, terms, limit, activeAt) =>
      withControlPlaneReadDatabase(controllerHome, (database) =>
        readPortForDatabase(database).lexical(scopes, terms, limit, activeAt),
      ),
    neighbors: (seeds, limit, activeAt) =>
      withControlPlaneReadDatabase(controllerHome, (database) =>
        readPortForDatabase(database).neighbors(seeds, limit, activeAt),
      ),
  };
}

export function activateCognitiveMemory(
  controllerHome: string,
  scopes: readonly ScopeRef[],
  query: string,
  options: ActivationOptions = {},
): ActivationPack {
  const derivedState = withControlPlaneReadDatabase(controllerHome, (database) => {
    if (!canonicalSchemaAvailable(database)) return 'empty' as const;
    return derivedIndexesHealthy(database) ? ('ready' as const) : ('degraded' as const);
  });
  let rebuilt = false;
  if (derivedState === 'degraded') {
    try {
      rebuildCognitionDerivedIndexes(controllerHome);
      rebuilt = true;
    } catch (error) {
      throw new Error(
        `COGNITION_DERIVED_INDEX_RECOVERY_FAILED:${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  const pack = withControlPlaneReadDatabase(controllerHome, (database) =>
    activateMemory(readPortForDatabase(database), scopes, query, {
      ...options,
      rankAdjustment: snapshotRanker(database, scopes, query),
    }),
  );
  return rebuilt ? { ...pack, gaps: [...new Set([...pack.gaps, 'derived_index_rebuilt'])] } : pack;
}

export function rebuildCognitionDerivedIndexes(controllerHome: string): number {
  return withControlPlaneTransaction(controllerHome, (database) => {
    database.exec(`
      DROP INDEX IF EXISTS cognition_concept_lookup;
      DROP INDEX IF EXISTS cognition_term_lookup;
      DROP TABLE IF EXISTS cognition_concept_index;
      DROP TABLE IF EXISTS cognition_term_index;
    `);
    ensureSchema(database);
    const rows = statement(
      database,
      'SELECT * FROM cognition_memory_units ORDER BY scope_kind, scope_id, memory_id',
      (prepared) => prepared.all() as Array<Record<string, unknown>>,
    );
    for (const row of rows) {
      const scope = { schemaVersion: 1 as const, kind: row.scope_kind as ScopeRef['kind'], id: row.scope_id as string };
      const refs = evidenceFor(database, scope, row.memory_id as string);
      replaceDerivedIndexes(database, rowToMemory(row, refs.evidence, refs.counter));
    }
    return rows.length;
  });
}

/**
 * Soft-retracts expired cognitive memory units and removes their derived concept/term
 * index entries so active lookup indexes stay compact without losing provenance.
 */
export function pruneExpiredCognitiveMemoryIndexes(
  controllerHome: string,
  nowIso: string = new Date().toISOString(),
  maxRows = 64,
): { retractedCount: number; prunedIndexEntries: number } {
  const limit = Math.max(1, Math.min(256, Math.trunc(maxRows)));
  return withControlPlaneTransaction(controllerHome, (database) => {
    if (!canonicalSchemaAvailable(database)) {
      return { retractedCount: 0, prunedIndexEntries: 0 };
    }
    const expired = statement(
      database,
      `SELECT scope_kind, scope_id, memory_id
       FROM cognition_memory_units
       WHERE retracted_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?
       ORDER BY expires_at ASC
       LIMIT ?`,
      (prepared) => prepared.all(nowIso, limit) as Array<{ scope_kind: string; scope_id: string; memory_id: string }>,
    );
    if (expired.length === 0) {
      return { retractedCount: 0, prunedIndexEntries: 0 };
    }
    let prunedIndexEntries = 0;
    for (const row of expired) {
      statement(
        database,
        `UPDATE cognition_memory_units
         SET retracted_at = ?, retraction_reason = 'expired', revision = revision + 1
         WHERE scope_kind = ? AND scope_id = ? AND memory_id = ? AND retracted_at IS NULL`,
        (prepared) => prepared.run(nowIso, row.scope_kind, row.scope_id, row.memory_id),
      );
      const pruned = deleteDerivedIndexesForMemory(database, row.scope_kind, row.scope_id, row.memory_id);
      prunedIndexEntries += pruned;
    }
    return { retractedCount: expired.length, prunedIndexEntries };
  });
}

export type { CognitionBackupSnapshot };

const backupStoreDeps = {
  canonicalSchemaAvailable,
  tablesAvailable,
  statement,
  evidenceFor,
  rowToMemory,
  auditEdgeFromRow,
  scopeKey,
  replaceDerivedIndexes,
  ensureSchema,
  writeCognitiveMemoryEdgeWithinTransaction,
};

export function exportCognitionBackupSnapshot(controllerHome: string): CognitionBackupSnapshot {
  return exportCognitionBackupSnapshotWithDeps(controllerHome, backupStoreDeps);
}

export function restoreCognitionBackupSnapshot(
  controllerHome: string,
  snapshot: CognitionBackupSnapshot,
): { restoredMemories: number; restoredEdges: number; restoredUsageObservations: number } {
  return restoreCognitionBackupSnapshotWithDeps(controllerHome, snapshot, backupStoreDeps);
}
