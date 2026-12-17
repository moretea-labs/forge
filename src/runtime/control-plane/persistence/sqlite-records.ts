import { createHash } from 'node:crypto';
import {
  AUDIT_FLOOR_TABLE,
  AUDIT_RECORD_CURSOR_TABLE,
  type ControlPlaneRecord,
  ensureAuditRecordCursorTable,
  now,
  type SqliteDatabase,
  type StoredRecordRow,
  tableExists,
  withControlPlaneTransaction,
  withDatabaseForRead,
  writeAuditFloor,
} from './sqlite-connection';
import { ControlPlaneSqliteError, scalar, withSqliteStatement } from './sqlite-errors';

function rowToRecord<T>(row: StoredRecordRow): ControlPlaneRecord<T> {
  let value: T;
  try {
    value = JSON.parse(row.payload) as T;
  } catch {
    throw new ControlPlaneSqliteError(
      'CONTROL_PLANE_RECORD_CORRUPT',
      `CONTROL_PLANE_RECORD_CORRUPT: ${row.namespace}/${row.scope}/${row.record_key}`,
    );
  }
  return {
    namespace: row.namespace,
    scope: row.scope,
    key: row.record_key,
    schemaVersion: row.schema_version,
    revision: row.revision,
    value,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function selectRecord<T>(
  database: SqliteDatabase,
  namespace: string,
  scope: string,
  key: string,
): ControlPlaneRecord<T> | undefined {
  const row = withSqliteStatement(
    database,
    `
      SELECT namespace, scope, record_key, schema_version, revision, payload, created_at, updated_at
      FROM control_plane_records
      WHERE namespace = ? AND scope = ? AND record_key = ?
    `,
    (statement) => statement.get(namespace, scope, key) as StoredRecordRow | undefined,
  );
  return row ? rowToRecord<T>(row) : undefined;
}

function writeRecord<T>(
  database: SqliteDatabase,
  input: { namespace: string; scope: string; key: string; schemaVersion: number; value: T; action: string },
  existing?: ControlPlaneRecord<T>,
): ControlPlaneRecord<T> {
  const at = now();
  const previousAuditRevision = Number(
    withSqliteStatement(
      database,
      `
      SELECT MAX(revision) AS revision FROM control_plane_audit
      WHERE namespace = ? AND scope = ? AND record_key = ?
    `,
      (statement) => scalar(statement.get(input.namespace, input.scope, input.key)),
    ) ?? 0,
  );
  const revision = existing
    ? existing.revision + 1
    : Math.max(0, Number.isSafeInteger(previousAuditRevision) ? previousAuditRevision : 0) + 1;
  if (!existing) {
    // A recreated key can legitimately start above revision 1 only when its
    // orphan history was retention-pruned. Record the actual retained floor so
    // inspection remains an exact contiguous-chain check.
    const minimumAuditRevision = Number(
      withSqliteStatement(
        database,
        `
        SELECT MIN(revision) AS revision FROM control_plane_audit
        WHERE namespace = ? AND scope = ? AND record_key = ?
      `,
        (statement) => scalar(statement.get(input.namespace, input.scope, input.key)),
      ),
    );
    if (Number.isSafeInteger(minimumAuditRevision) && minimumAuditRevision > 1) {
      writeAuditFloor(database, input.namespace, input.scope, input.key, minimumAuditRevision);
    }
  }
  const createdAt = existing?.createdAt ?? at;
  withSqliteStatement(
    database,
    `
      INSERT INTO control_plane_records (
        namespace, scope, record_key, schema_version, revision, payload, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(namespace, scope, record_key) DO UPDATE SET
        schema_version = excluded.schema_version,
        revision = excluded.revision,
        payload = excluded.payload,
        updated_at = excluded.updated_at
    `,
    (statement) =>
      statement.run(
        input.namespace,
        input.scope,
        input.key,
        input.schemaVersion,
        revision,
        JSON.stringify(input.value),
        createdAt,
        at,
      ),
  );
  withSqliteStatement(
    database,
    `
      INSERT INTO control_plane_audit (namespace, scope, record_key, action, revision, occurred_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `,
    (statement) => statement.run(input.namespace, input.scope, input.key, input.action, revision, at),
  );
  return {
    namespace: input.namespace,
    scope: input.scope,
    key: input.key,
    schemaVersion: input.schemaVersion,
    revision,
    value: input.value,
    createdAt,
    updatedAt: at,
  };
}

export function readControlPlaneRecordWithinTransaction<T>(
  database: SqliteDatabase,
  namespace: string,
  scope: string,
  key: string,
): ControlPlaneRecord<T> | undefined {
  return selectRecord<T>(database, namespace, scope, key);
}

export function writeControlPlaneRecordWithinTransaction<T>(
  database: SqliteDatabase,
  input: {
    namespace: string;
    scope: string;
    key: string;
    schemaVersion: number;
    value: T;
    action?: string;
    expectedRevision?: number | null;
  },
): ControlPlaneRecord<T> {
  const existing = selectRecord<T>(database, input.namespace, input.scope, input.key);
  if (input.expectedRevision !== undefined) {
    const matches =
      input.expectedRevision === null ? existing === undefined : existing?.revision === input.expectedRevision;
    if (!matches) {
      throw new ControlPlaneConflictError(
        input.namespace,
        input.scope,
        input.key,
        input.expectedRevision,
        existing?.revision,
      );
    }
  }
  return writeRecord(database, { ...input, action: input.action ?? 'write' }, existing);
}

export function readControlPlaneRecord<T>(
  controllerHome: string,
  namespace: string,
  scope: string,
  key: string,
): ControlPlaneRecord<T> | undefined {
  return withDatabaseForRead(controllerHome, (database) => selectRecord<T>(database, namespace, scope, key));
}

export function listControlPlaneRecordKeys(
  controllerHome: string,
  input: { namespace: string; scope: string; limit?: number },
): string[] {
  const limit = Math.max(1, Math.min(Math.trunc(input.limit ?? 5_000), 5_000));
  return withDatabaseForRead(controllerHome, (database) =>
    withSqliteStatement(
      database,
      `
      SELECT record_key
      FROM control_plane_records
      WHERE namespace = ? AND scope = ?
      ORDER BY record_key ASC
      LIMIT ?
    `,
      (statement) =>
        (statement.all(input.namespace, input.scope, limit) as Array<{ record_key: string }>).map(
          (row) => row.record_key,
        ),
    ),
  );
}

export function writeControlPlaneRecord<T>(
  controllerHome: string,
  input: {
    namespace: string;
    scope: string;
    key: string;
    schemaVersion: number;
    value: T;
    action?: string;
    expectedRevision?: number | null;
  },
): ControlPlaneRecord<T> {
  return withControlPlaneTransaction(controllerHome, (database) =>
    writeControlPlaneRecordWithinTransaction(database, input),
  );
}

export function deleteControlPlaneRecordWithinTransaction(
  database: SqliteDatabase,
  input: { namespace: string; scope: string; key: string; action?: string; expectedRevision?: number },
): boolean {
  const existing = selectRecord(database, input.namespace, input.scope, input.key);
  if (input.expectedRevision !== undefined && existing?.revision !== input.expectedRevision) {
    throw new ControlPlaneConflictError(
      input.namespace,
      input.scope,
      input.key,
      input.expectedRevision,
      existing?.revision,
    );
  }
  if (!existing) return false;
  const revision = existing.revision + 1;
  const at = now();
  withSqliteStatement(
    database,
    `
      DELETE FROM control_plane_records
      WHERE namespace = ? AND scope = ? AND record_key = ?
    `,
    (statement) => statement.run(input.namespace, input.scope, input.key),
  );
  withSqliteStatement(
    database,
    `
      INSERT INTO control_plane_audit (namespace, scope, record_key, action, revision, occurred_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `,
    (statement) => statement.run(input.namespace, input.scope, input.key, input.action ?? 'delete', revision, at),
  );
  return true;
}

export function deleteControlPlaneRecord(
  controllerHome: string,
  input: { namespace: string; scope: string; key: string; action?: string; expectedRevision?: number },
): boolean {
  return withControlPlaneTransaction(controllerHome, (database) =>
    deleteControlPlaneRecordWithinTransaction(database, input),
  );
}

const PHYSICALLY_PURGEABLE_REBUILDABLE_NAMESPACES = new Set(['process_request_binding', 'process_handle_index']);

/**
 * Physically purge expired rebuildable mechanics after their domain retention
 * checks have already proven the row is no longer authority. This deliberately
 * does not append a delete audit event: doing so would turn GC itself into a
 * new unbounded history source. The allowlist is intentionally tiny so
 * semantic namespaces can never use this path.
 */
export function purgeExpiredRebuildableControlPlaneRecord(
  controllerHome: string,
  input: { namespace: string; scope: string; key: string; expectedRevision: number },
): boolean {
  if (!PHYSICALLY_PURGEABLE_REBUILDABLE_NAMESPACES.has(input.namespace)) {
    throw new ControlPlaneSqliteError(
      'CONTROL_PLANE_PHYSICAL_PURGE_NAMESPACE_DENIED',
      `CONTROL_PLANE_PHYSICAL_PURGE_NAMESPACE_DENIED: ${input.namespace}`,
    );
  }
  return withControlPlaneTransaction(controllerHome, (database) => {
    const existing = selectRecord(database, input.namespace, input.scope, input.key);
    if (!existing) return false;
    if (existing.revision !== input.expectedRevision) {
      throw new ControlPlaneConflictError(
        input.namespace,
        input.scope,
        input.key,
        input.expectedRevision,
        existing.revision,
      );
    }
    withSqliteStatement(
      database,
      'DELETE FROM control_plane_records WHERE namespace = ? AND scope = ? AND record_key = ?',
      (statement) => statement.run(input.namespace, input.scope, input.key),
    );
    withSqliteStatement(
      database,
      'DELETE FROM control_plane_audit WHERE namespace = ? AND scope = ? AND record_key = ?',
      (statement) => statement.run(input.namespace, input.scope, input.key),
    );
    if (tableExists(database, AUDIT_FLOOR_TABLE)) {
      withSqliteStatement(
        database,
        `DELETE FROM ${AUDIT_FLOOR_TABLE} WHERE namespace = ? AND scope = ? AND record_key = ?`,
        (statement) => statement.run(input.namespace, input.scope, input.key),
      );
    }
    return true;
  });
}

export function deleteControlPlaneRecordsWithinTransaction(
  database: SqliteDatabase,
  input: { namespace: string; scope: string; action?: string },
): number {
  const rows = withSqliteStatement(
    database,
    `
      SELECT record_key, revision
      FROM control_plane_records
      WHERE namespace = ? AND scope = ?
      ORDER BY record_key ASC
    `,
    (statement) => statement.all(input.namespace, input.scope) as Array<{ record_key: string; revision: number }>,
  );
  if (rows.length === 0) return 0;

  const at = now();
  withSqliteStatement(
    database,
    `
      DELETE FROM control_plane_records
      WHERE namespace = ? AND scope = ? AND record_key = ?
    `,
    (remove) =>
      withSqliteStatement(
        database,
        `
      INSERT INTO control_plane_audit (namespace, scope, record_key, action, revision, occurred_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `,
        (audit) => {
          for (const row of rows) {
            remove.run(input.namespace, input.scope, row.record_key);
            audit.run(
              input.namespace,
              input.scope,
              row.record_key,
              input.action ?? 'delete_scope',
              row.revision + 1,
              at,
            );
          }
        },
      ),
  );
  return rows.length;
}

export function deleteControlPlaneRecords(
  controllerHome: string,
  input: { namespace: string; scope: string; action?: string },
): number {
  return withControlPlaneTransaction(controllerHome, (database) =>
    deleteControlPlaneRecordsWithinTransaction(database, input),
  );
}

export class ControlPlaneConflictError extends Error {
  readonly expectedRevision: number | null;
  readonly actualRevision: number | undefined;

  constructor(
    namespace: string,
    scope: string,
    key: string,
    expectedRevision: number | null,
    actualRevision: number | undefined,
  ) {
    super(
      `CONTROL_PLANE_REVISION_CONFLICT: ${namespace}/${scope}/${key} expected=${expectedRevision ?? 'absent'} actual=${actualRevision ?? 'absent'}`,
    );
    this.name = 'ControlPlaneConflictError';
    this.expectedRevision = expectedRevision;
    this.actualRevision = actualRevision;
  }
}

export function listControlPlaneRecordsWithinTransaction<T>(
  database: SqliteDatabase,
  input: { namespace: string; scope?: string; limit?: number },
): ControlPlaneRecord<T>[] {
  const limit = Math.max(1, Math.min(Math.trunc(input.limit ?? 1000), 5000));
  const rows =
    input.scope === undefined
      ? withSqliteStatement(
          database,
          `
        SELECT namespace, scope, record_key, schema_version, revision, payload, created_at, updated_at
        FROM control_plane_records
        WHERE namespace = ?
        ORDER BY updated_at ASC, record_key ASC
        LIMIT ?
      `,
          (statement) => statement.all(input.namespace, limit),
        )
      : withSqliteStatement(
          database,
          `
        SELECT namespace, scope, record_key, schema_version, revision, payload, created_at, updated_at
        FROM control_plane_records
        WHERE namespace = ? AND scope = ?
        ORDER BY updated_at ASC, record_key ASC
        LIMIT ?
      `,
          (statement) => statement.all(input.namespace, input.scope, limit),
        );
  return (rows as StoredRecordRow[]).map((row) => rowToRecord<T>(row));
}

export function listControlPlaneRecords<T>(
  controllerHome: string,
  input: { namespace: string; scope?: string; limit?: number },
): ControlPlaneRecord<T>[] {
  return withDatabaseForRead(controllerHome, (database) =>
    listControlPlaneRecordsWithinTransaction<T>(database, input),
  );
}

/**
 * Persistently page through one current-record namespace for bounded maintenance.
 * The cursor is deliberately outside control_plane_records/audit so advancing a
 * cleanup scan never creates the history it is trying to bound.
 */
export function scanControlPlaneRecordsWithMaintenanceCursor<T>(
  controllerHome: string,
  input: { namespace: string; cursorName: string; limit?: number },
): ControlPlaneRecord<T>[] {
  const namespace = input.namespace.trim();
  const cursorName = input.cursorName.trim();
  if (!namespace)
    throw new ControlPlaneSqliteError(
      'CONTROL_PLANE_MAINTENANCE_NAMESPACE_REQUIRED',
      'CONTROL_PLANE_MAINTENANCE_NAMESPACE_REQUIRED',
    );
  if (!cursorName || cursorName.length > 128)
    throw new ControlPlaneSqliteError(
      'CONTROL_PLANE_MAINTENANCE_CURSOR_INVALID',
      'CONTROL_PLANE_MAINTENANCE_CURSOR_INVALID',
    );
  const limit = Math.max(1, Math.min(Math.trunc(input.limit ?? 1_000), 5_000));
  return withControlPlaneTransaction(controllerHome, (database) => {
    ensureAuditRecordCursorTable(database);
    const cursor = withSqliteStatement(
      database,
      `SELECT scope, record_key FROM ${AUDIT_RECORD_CURSOR_TABLE} WHERE name = ?`,
      (statement) => statement.get(cursorName) as { scope?: string; record_key?: string } | undefined,
    );
    const cursorScope = cursor?.scope ?? '';
    const cursorKey = cursor?.record_key ?? '';
    const scanAfter = (scope: string, key: string): StoredRecordRow[] =>
      withSqliteStatement(
        database,
        `
          SELECT namespace, scope, record_key, schema_version, revision, payload, created_at, updated_at
          FROM control_plane_records
          WHERE namespace = ?
            AND (scope > ? OR (scope = ? AND record_key > ?))
          ORDER BY scope ASC, record_key ASC
          LIMIT ?
        `,
        (statement) => statement.all(namespace, scope, scope, key, limit),
      ) as StoredRecordRow[];
    let rows = scanAfter(cursorScope, cursorKey);
    if (rows.length === 0 && (cursorScope || cursorKey)) {
      // End of one durable sweep: wrap immediately instead of burning a
      // maintenance tick only to reset the cursor.
      rows = scanAfter('', '');
    }

    const last = rows.at(-1);
    const nextScope = last?.scope ?? '';
    const nextKey = last?.record_key ?? '';
    withSqliteStatement(
      database,
      `
        INSERT INTO ${AUDIT_RECORD_CURSOR_TABLE} (name, namespace, scope, record_key, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(name) DO UPDATE SET
          namespace = excluded.namespace,
          scope = excluded.scope,
          record_key = excluded.record_key,
          updated_at = excluded.updated_at
      `,
      (statement) => statement.run(cursorName, namespace, nextScope, nextKey, now()),
    );
    return rows.map((row) => rowToRecord<T>(row));
  });
}

export interface ControlPlaneAuditEvent {
  eventId: number;
  action: string;
  revision: number;
  occurredAt: string;
}

export function listControlPlaneAuditEvents(
  controllerHome: string,
  input: { namespace: string; scope: string; key: string; limit?: number },
): ControlPlaneAuditEvent[] {
  const limit = Math.max(1, Math.min(Math.trunc(input.limit ?? 100), 1_000));
  return withDatabaseForRead(controllerHome, (database) =>
    withSqliteStatement(
      database,
      `
      SELECT event_id, action, revision, occurred_at
      FROM control_plane_audit
      WHERE namespace = ? AND scope = ? AND record_key = ?
      ORDER BY revision DESC, event_id DESC
      LIMIT ?
    `,
      (statement) =>
        (
          statement.all(input.namespace, input.scope, input.key, limit) as Array<{
            event_id: number;
            action: string;
            revision: number;
            occurred_at: string;
          }>
        ).map((row) => ({
          eventId: row.event_id,
          action: row.action,
          revision: row.revision,
          occurredAt: row.occurred_at,
        })),
    ),
  );
}

/** Exact stable-key lookup across scopes. This is a read of the existing Control Plane authority, not a second id registry. */
export function findControlPlaneRecordsByKey<T>(
  controllerHome: string,
  input: { namespace: string; key: string; limit?: number },
): ControlPlaneRecord<T>[] {
  const limit = Math.max(1, Math.min(Math.trunc(input.limit ?? 2), 100));
  return withDatabaseForRead(controllerHome, (database) => {
    const rows = withSqliteStatement(
      database,
      `
      SELECT namespace, scope, record_key, schema_version, revision, payload, created_at, updated_at
      FROM control_plane_records
      WHERE namespace = ? AND record_key = ?
      ORDER BY scope ASC
      LIMIT ?
    `,
      (statement) => statement.all(input.namespace, input.key, limit),
    );
    return (rows as StoredRecordRow[]).map((row) => rowToRecord<T>(row));
  });
}

/**
 * Candidate-only read optimization for top-level JSON text fields. This never
 * establishes domain authority: missing/null/non-text values remain candidates,
 * and callers must still run their canonical semantic validation.
 */
export interface PayloadTextExclusion {
  namespace: string;
  field: string;
  excludedValues: readonly string[];
}

function payloadTextExclusionPredicate(input: PayloadTextExclusion): string {
  const field = input.field.trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(field)) {
    throw new ControlPlaneSqliteError(
      'CONTROL_PLANE_JSON_FIELD_INVALID',
      `CONTROL_PLANE_JSON_FIELD_INVALID: ${input.field}`,
    );
  }
  const values = [...new Set(input.excludedValues.map((value) => value.trim()).filter(Boolean))].sort();
  if (values.length > 32)
    throw new ControlPlaneSqliteError(
      'CONTROL_PLANE_JSON_EXCLUSION_LIMIT_EXCEEDED',
      'CONTROL_PLANE_JSON_EXCLUSION_LIMIT_EXCEEDED',
    );
  // These literals are escaped here, never supplied as SQL by a domain caller.
  // SQLite must see identical literals in the query and partial-index predicate.
  const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;
  const namespace = `namespace = ${literal(input.namespace)}`;
  if (values.length === 0) return namespace;
  const extraction = `json_extract(payload, ${literal(`$.${field}`)})`;
  return `${namespace} AND (${extraction} IS NULL OR ${extraction} NOT IN (${values.map(literal).join(', ')}))`;
}

function payloadTextExclusionIndexName(
  input: PayloadTextExclusion,
  predicate = payloadTextExclusionPredicate(input),
): string {
  const prefix = `control_plane_candidate_${createHash('sha256').update(`${input.namespace}/${input.field}`).digest('hex').slice(0, 16)}_`;
  return `${prefix}${createHash('sha256').update(predicate).digest('hex').slice(0, 16)}`;
}

/** Explicit startup DDL. JSON remains authority; SQLite maintains the derived index in every write transaction. */
export function initializeControlPlanePayloadTextExclusionIndex(
  controllerHome: string,
  input: PayloadTextExclusion,
): void {
  const predicate = payloadTextExclusionPredicate(input);
  const prefix = `control_plane_candidate_${createHash('sha256').update(`${input.namespace}/${input.field}`).digest('hex').slice(0, 16)}_`;
  const name = payloadTextExclusionIndexName(input, predicate);
  withControlPlaneTransaction(controllerHome, (database) => {
    database.exec(
      `CREATE INDEX IF NOT EXISTS ${name} ON control_plane_records (scope, updated_at, record_key) WHERE ${predicate}`,
    );
    // Retire obsolete predicates for this domain field in the same transaction.
    const old = withSqliteStatement(
      database,
      "SELECT name FROM sqlite_master WHERE type = 'index' AND substr(name, 1, ?) = ?",
      (statement) => statement.all(prefix.length, prefix),
    ) as Array<{ name: string }>;
    for (const index of old) {
      if (index.name !== name && /^control_plane_candidate_[a-f0-9]{16}_[a-f0-9]{16}$/.test(index.name)) {
        database.exec(`DROP INDEX ${index.name}`);
      }
    }
  });
}

export function listControlPlaneRecordsExcludingPayloadTextValues<T>(
  controllerHome: string,
  input: PayloadTextExclusion & { scope: string; limit?: number },
): ControlPlaneRecord<T>[] {
  const predicate = payloadTextExclusionPredicate(input);
  const candidateIndex = payloadTextExclusionIndexName(input, predicate);
  const limit = Math.max(1, Math.min(Math.trunc(input.limit ?? 1_000), 5_000));
  return withDatabaseForRead(controllerHome, (database) => {
    const candidateIndexExists = withSqliteStatement(
      database,
      "SELECT 1 AS present FROM sqlite_master WHERE type = 'index' AND name = ? LIMIT 1",
      (statement) => statement.get(candidateIndex) != null,
    );
    const indexHint = candidateIndexExists ? ` INDEXED BY ${candidateIndex}` : '';
    const rows = withSqliteStatement(
      database,
      `
      SELECT namespace, scope, record_key, schema_version, revision, payload, created_at, updated_at
      FROM control_plane_records${indexHint}
      WHERE ${predicate} AND scope = ?
      ORDER BY updated_at ASC, record_key ASC
      LIMIT ?
    `,
      (statement) => statement.all(input.scope, limit),
    );
    return (rows as StoredRecordRow[]).map((row) => rowToRecord<T>(row));
  });
}

/**
 * Internal correctness surface for authorities that must observe every durable
 * fact in a namespace/scope. User-facing and diagnostic list APIs should keep
 * using listControlPlaneRecords so their output remains bounded.
 */
export function listAllControlPlaneRecordsWithinTransaction<T>(
  database: SqliteDatabase,
  input: { namespace: string; scope?: string },
): ControlPlaneRecord<T>[] {
  const rows =
    input.scope === undefined
      ? withSqliteStatement(
          database,
          `
        SELECT namespace, scope, record_key, schema_version, revision, payload, created_at, updated_at
        FROM control_plane_records
        WHERE namespace = ?
        ORDER BY updated_at ASC, record_key ASC
      `,
          (statement) => statement.all(input.namespace),
        )
      : withSqliteStatement(
          database,
          `
        SELECT namespace, scope, record_key, schema_version, revision, payload, created_at, updated_at
        FROM control_plane_records
        WHERE namespace = ? AND scope = ?
        ORDER BY updated_at ASC, record_key ASC
      `,
          (statement) => statement.all(input.namespace, input.scope),
        );
  return (rows as StoredRecordRow[]).map((row) => rowToRecord<T>(row));
}

export function listAllControlPlaneRecords<T>(
  controllerHome: string,
  input: { namespace: string; scope?: string },
): ControlPlaneRecord<T>[] {
  return withDatabaseForRead(controllerHome, (database) =>
    listAllControlPlaneRecordsWithinTransaction<T>(database, input),
  );
}

/**
 * Imports a legacy JSON record once and only when SQLite has no authoritative
 * row. A failed import never modifies either source. Afterwards callers write
 * only SQLite, preventing a long-lived dual source of truth.
 */
export function readOrImportControlPlaneRecord<T>(
  controllerHome: string,
  input: { namespace: string; scope: string; key: string; schemaVersion: number; readLegacy: () => T | undefined },
): ControlPlaneRecord<T> | undefined {
  const existing = readControlPlaneRecord<T>(controllerHome, input.namespace, input.scope, input.key);
  if (existing) return existing;
  return withControlPlaneTransaction(controllerHome, (database) => {
    const current = selectRecord<T>(database, input.namespace, input.scope, input.key);
    if (current) return current;
    const legacy = input.readLegacy();
    if (legacy === undefined) return undefined;
    return writeRecord(database, { ...input, value: legacy, action: 'legacy_import' });
  });
}

export function mutateControlPlaneRecord<T>(
  controllerHome: string,
  input: {
    namespace: string;
    scope: string;
    key: string;
    schemaVersion: number;
    readLegacy?: () => T | undefined;
    action: string;
    mutate: (current: ControlPlaneRecord<T> | undefined) => T;
    /** Preserve the current revision when mutate explicitly returns the current value object. */
    skipWriteWhenMutationReturnsCurrent?: boolean;
  },
): ControlPlaneRecord<T> {
  return withControlPlaneTransaction(controllerHome, (database) => {
    let current = selectRecord<T>(database, input.namespace, input.scope, input.key);
    if (!current && input.readLegacy) {
      const legacy = input.readLegacy();
      if (legacy !== undefined) {
        current = writeRecord(database, {
          namespace: input.namespace,
          scope: input.scope,
          key: input.key,
          schemaVersion: input.schemaVersion,
          value: legacy,
          action: 'legacy_import',
        });
      }
    }
    const next = input.mutate(current);
    if (
      input.skipWriteWhenMutationReturnsCurrent === true &&
      current?.schemaVersion === input.schemaVersion &&
      next === current.value
    ) {
      return current;
    }
    return writeRecord(
      database,
      {
        namespace: input.namespace,
        scope: input.scope,
        key: input.key,
        schemaVersion: input.schemaVersion,
        value: next,
        action: input.action,
      },
      current,
    );
  });
}
