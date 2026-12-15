import type { SqliteDatabase } from './sqlite-store';

export interface Statement {
  get(...parameters: unknown[]): unknown;
  all(...parameters: unknown[]): unknown[];
  run(...parameters: unknown[]): unknown;
  finalize?(): void;
}

export function statement<T>(database: SqliteDatabase, sql: string, operation: (prepared: Statement) => T): T {
  const prepared = database.prepare(sql) as Statement;
  try {
    return operation(prepared);
  } finally {
    prepared.finalize?.();
  }
}

export function ensureSchema(database: SqliteDatabase): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS cognition_memory_units (
      scope_kind TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      memory_id TEXT NOT NULL,
      schema_version INTEGER NOT NULL,
      revision INTEGER NOT NULL,
      canonical_text TEXT NOT NULL,
      facets_json TEXT NOT NULL,
      concepts_json TEXT NOT NULL,
      confidence REAL NOT NULL,
      utility REAL NOT NULL,
      tier TEXT NOT NULL,
      payload_digest TEXT,
      payload_media_type TEXT,
      payload_bytes INTEGER,
      source_kind TEXT NOT NULL,
      source_id TEXT,
      recorded_at TEXT NOT NULL,
      valid_from TEXT NOT NULL,
      expires_at TEXT,
      supersedes_id TEXT,
      retracted_at TEXT,
      retraction_reason TEXT,
      PRIMARY KEY (scope_kind, scope_id, memory_id)
    );
    CREATE INDEX IF NOT EXISTS cognition_memory_units_rank
      ON cognition_memory_units (scope_kind, scope_id, tier, utility DESC, confidence DESC, recorded_at DESC);

    CREATE TABLE IF NOT EXISTS cognition_memory_evidence (
      scope_kind TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      memory_id TEXT NOT NULL,
      evidence_ref TEXT NOT NULL,
      evidence_kind TEXT NOT NULL,
      PRIMARY KEY (scope_kind, scope_id, memory_id, evidence_ref, evidence_kind),
      FOREIGN KEY (scope_kind, scope_id, memory_id)
        REFERENCES cognition_memory_units(scope_kind, scope_id, memory_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS cognition_memory_evidence_ref ON cognition_memory_evidence (evidence_ref);

    CREATE TABLE IF NOT EXISTS cognition_memory_edges (
      scope_kind TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      edge_id TEXT NOT NULL,
      from_memory_id TEXT NOT NULL,
      to_memory_id TEXT NOT NULL,
      relation TEXT NOT NULL,
      weight REAL NOT NULL,
      evidence_json TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      expires_at TEXT,
      retracted_at TEXT,
      PRIMARY KEY (scope_kind, scope_id, edge_id)
    );
    CREATE INDEX IF NOT EXISTS cognition_memory_edges_from
      ON cognition_memory_edges (scope_kind, scope_id, from_memory_id);
    CREATE INDEX IF NOT EXISTS cognition_memory_edges_to
      ON cognition_memory_edges (scope_kind, scope_id, to_memory_id);

    CREATE TABLE IF NOT EXISTS cognition_memory_usage (
      scope_kind TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      memory_id TEXT NOT NULL,
      observation_id TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      decision TEXT NOT NULL,
      rejection_kind TEXT,
      reason TEXT NOT NULL,
      observed_at TEXT NOT NULL,
      association_json TEXT,
      PRIMARY KEY (scope_kind, scope_id, memory_id, observation_id),
      FOREIGN KEY (scope_kind, scope_id, memory_id)
        REFERENCES cognition_memory_units(scope_kind, scope_id, memory_id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS cognition_memory_usage_rank
      ON cognition_memory_usage (scope_kind, scope_id, memory_id, observed_at DESC);

    CREATE TABLE IF NOT EXISTS cognition_concept_index (
      scope_kind TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      concept_id TEXT NOT NULL,
      memory_id TEXT NOT NULL,
      PRIMARY KEY (scope_kind, scope_id, concept_id, memory_id)
    );
    CREATE INDEX IF NOT EXISTS cognition_concept_lookup
      ON cognition_concept_index (scope_kind, scope_id, concept_id);

    CREATE TABLE IF NOT EXISTS cognition_term_index (
      scope_kind TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      term TEXT NOT NULL,
      memory_id TEXT NOT NULL,
      PRIMARY KEY (scope_kind, scope_id, term, memory_id)
    );
    CREATE INDEX IF NOT EXISTS cognition_term_lookup
      ON cognition_term_index (scope_kind, scope_id, term);
  `);
  if (
    !statement(
      database,
      "SELECT 1 FROM pragma_table_info('cognition_memory_usage') WHERE name='association_json'",
      (p) => p.get(),
    )
  ) {
    database.exec('ALTER TABLE cognition_memory_usage ADD COLUMN association_json TEXT');
  }
}
