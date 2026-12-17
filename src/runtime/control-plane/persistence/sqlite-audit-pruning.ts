import {
  AUDIT_CURSOR_TABLE,
  AUDIT_FLOOR_TABLE,
  AUDIT_RECORD_CURSOR_TABLE,
  ensureAuditCursorTable,
  ensureAuditFloorTable,
  ensureAuditRecordCursorTable,
  now,
  type SqliteDatabase,
  tableExists,
  writeAuditFloor,
} from './sqlite-connection';
import {
  ControlPlaneSqliteError,
  scalar,
  withSqliteStatement,
} from './sqlite-errors';
export interface PruneOrphanedAuditOptions {
  /** Delete only orphaned history older than this age. A negative value is test-only. */
  olderThanMs: number;
  /** Bound one maintenance pass so a large history converges without a long lock. */
  maxRows?: number;
  /** Bound the audited event-id range scanned per pass; the cursor persists. */
  scanWindow?: number;
  nowMs?: number;
  namespaces?: readonly string[];
}

export interface PruneRebuildableRecordAuditOptions {
  /** Prune current-record rows older than this age. A negative value is test-only. */
  olderThanMs: number;
  /** Always retain this many newest revisions for a current record. */
  keepTail?: number;
  /** Bound one maintenance pass so a large history converges without a long lock. */
  maxRows?: number;
  /** Bound the number of current records selected per pass; the cursor persists. */
  maxRecords?: number;
  nowMs?: number;
  namespaces?: readonly string[];
}

/** Keep each retention write transaction far below the Runtime scheduler's 5s busy timeout. */
const AUDIT_RETENTION_CHUNK_ROWS = 500;
/**
 * Bound deleted-record audit history for rebuildable projection namespaces.
 *
 * The continuity invariant applies to a current record's revision chain, not to
 * a record that no longer exists. This keeps the newest audit row for each
 * orphaned key so a later recreation still advances monotonically from the
 * historical max revision, and never touches canonical records, active Work,
 * authorization, release or effect evidence namespaces.
 */
export function pruneOrphanedAuditRows(
  database: SqliteDatabase,
  options: PruneOrphanedAuditOptions,
  defaultNamespaces: readonly string[],
): number {
  const namespaces = [...new Set(options.namespaces ?? defaultNamespaces)].filter(
    (namespace) => typeof namespace === 'string' && namespace.trim(),
  );
  if (namespaces.length === 0) return 0;
  if (!Number.isFinite(options.olderThanMs))
    throw new ControlPlaneSqliteError(
      'CONTROL_PLANE_ORPHAN_AUDIT_AGE_INVALID',
      'CONTROL_PLANE_ORPHAN_AUDIT_AGE_INVALID',
    );
  const scanWindow = Math.max(1, Math.min(Math.trunc(options.scanWindow ?? 50_000), 500_000));
  const maxRows = Math.max(1, Math.min(Math.trunc(options.maxRows ?? 20_000), scanWindow));
  const cutoff = new Date((options.nowMs ?? Date.now()) - options.olderThanMs).toISOString();
  const placeholders = namespaces.map(() => '?').join(',');
  ensureAuditCursorTable(database);
  const maxEventId = Number(
    withSqliteStatement(database, 'SELECT MAX(event_id) AS event_id FROM control_plane_audit', (statement) =>
      scalar(statement.get()),
    ) ?? 0,
  );
  const persistedCursor = withSqliteStatement(
    database,
    `SELECT last_event_id FROM ${AUDIT_CURSOR_TABLE} WHERE name = 'orphan'`,
    (statement) => scalar(statement.get()),
  );
  let cursor = Number(persistedCursor);
  if (persistedCursor == null) {
    // First run: seek directly to the first eligible event id instead of
    // scanning every semantic audit row from 1. This is a one-time read.
    const firstEligible = Number(
      withSqliteStatement(
        database,
        `
        SELECT MIN(audit.event_id) AS event_id
        FROM control_plane_audit audit
        WHERE audit.namespace IN (${placeholders})
          AND audit.occurred_at < ?
          AND NOT EXISTS (
            SELECT 1 FROM control_plane_records record
            WHERE record.namespace = audit.namespace
              AND record.scope = audit.scope
              AND record.record_key = audit.record_key
          )
      `,
        (statement) => scalar(statement.get(...namespaces, cutoff)),
      ),
    );
    cursor = Number.isSafeInteger(firstEligible) && firstEligible > 0 ? firstEligible - 1 : 0;
    withSqliteStatement(
      database,
      `
        INSERT INTO ${AUDIT_CURSOR_TABLE} (name, last_event_id, updated_at)
        VALUES ('orphan', ?, ?)
      `,
      (statement) => statement.run(cursor, now()),
    );
  }
  if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor >= maxEventId) cursor = 0;
  const scanEnd = Math.min(maxEventId, cursor + scanWindow);
  if (scanEnd <= cursor) return 0;
  let deleted = 0;
  const rows = withSqliteStatement(
    database,
    `
      SELECT audit.event_id, audit.namespace, audit.scope, audit.record_key
      FROM control_plane_audit audit
      WHERE audit.event_id > ? AND audit.event_id <= ?
        AND audit.namespace IN (${placeholders})
        AND audit.occurred_at < ?
        AND NOT EXISTS (
          SELECT 1 FROM control_plane_records record
          WHERE record.namespace = audit.namespace
            AND record.scope = audit.scope
            AND record.record_key = audit.record_key
        )
        AND audit.revision < (
          SELECT MAX(latest.revision)
          FROM control_plane_audit latest
          WHERE latest.namespace = audit.namespace
            AND latest.scope = audit.scope
            AND latest.record_key = audit.record_key
        )
      ORDER BY audit.event_id ASC
      LIMIT ?
    `,
    (statement) => statement.all(cursor, scanEnd, ...namespaces, cutoff, maxRows),
  ) as Array<{
    event_id: number;
    namespace: string;
    scope: string;
    record_key: string;
  }>;
  // Keep each write transaction far below the scheduler's 5s busy budget. A
  // 10k-row delete + floor update in one transaction was observed to stall the
  // live scheduler; the cursor makes a re-scan after a crash harmless.
  for (let offset = 0; offset < rows.length; offset += AUDIT_RETENTION_CHUNK_ROWS) {
    const chunk = rows.slice(offset, offset + AUDIT_RETENTION_CHUNK_ROWS);
    const ids = chunk.map((row) => row.event_id);
    const idPlaceholders = ids.map(() => '?').join(',');
    database.exec('BEGIN IMMEDIATE');
    try {
      withSqliteStatement(
        database,
        `DELETE FROM control_plane_audit WHERE event_id IN (${idPlaceholders})`,
        (statement) => statement.run(...ids),
      );
      const chunkDeleted = Number(
        withSqliteStatement(database, 'SELECT changes() AS count', (statement) => scalar(statement.get())) ?? 0,
      );
      if (chunkDeleted > 0) {
        ensureAuditFloorTable(database);
        const keys = new Map<string, { namespace: string; scope: string; record_key: string }>();
        for (const row of chunk) keys.set(`${row.namespace}\0${row.scope}\0${row.record_key}`, row);
        for (const key of keys.values()) {
          const minimumRetained = Number(
            withSqliteStatement(
              database,
              `
              SELECT MIN(revision) AS revision FROM control_plane_audit
              WHERE namespace = ? AND scope = ? AND record_key = ?
            `,
              (statement) => scalar(statement.get(key.namespace, key.scope, key.record_key)),
            ),
          );
          if (Number.isSafeInteger(minimumRetained) && minimumRetained > 1) {
            writeAuditFloor(database, key.namespace, key.scope, key.record_key, minimumRetained);
          }
        }
        deleted += chunkDeleted;
      }
      database.exec('COMMIT');
    } catch (error) {
      try {
        database.exec('ROLLBACK');
      } catch {
        /* preserve the original error */
      }
      throw error;
    }
  }
  const nextCursor = rows.length >= maxRows ? rows[rows.length - 1]!.event_id : scanEnd;
  const wrappedCursor = nextCursor >= maxEventId ? 0 : nextCursor;
  database.exec('BEGIN IMMEDIATE');
  try {
    withSqliteStatement(
      database,
      `
        INSERT INTO ${AUDIT_CURSOR_TABLE} (name, last_event_id, updated_at)
        VALUES ('orphan', ?, ?)
        ON CONFLICT(name) DO UPDATE SET
          last_event_id = excluded.last_event_id,
          updated_at = excluded.updated_at
      `,
      (statement) => statement.run(wrappedCursor, now()),
    );
    database.exec('COMMIT');
  } catch (error) {
    try {
      database.exec('ROLLBACK');
    } catch {
      /* preserve the original error */
    }
    throw error;
  }
  return deleted;
}

/**
 * Bound current-record history only for explicitly approved namespaces. The
 * newest `keepTail` revisions always remain, and every prune advances the
 * record's audit floor so inspection still proves an exact contiguous chain.
 * Mutable semantic domains remain excluded.
 */
export function pruneRebuildableRecordAuditRows(
  database: SqliteDatabase,
  options: PruneRebuildableRecordAuditOptions,
  defaultNamespaces: readonly string[],
): number {
  const namespaces = [...new Set(options.namespaces ?? defaultNamespaces)].filter(
    (namespace) => typeof namespace === 'string' && namespace.trim(),
  );
  if (namespaces.length === 0) return 0;
  if (!Number.isFinite(options.olderThanMs))
    throw new ControlPlaneSqliteError(
      'CONTROL_PLANE_CURRENT_AUDIT_AGE_INVALID',
      'CONTROL_PLANE_CURRENT_AUDIT_AGE_INVALID',
    );
  const keepTail = Math.max(1, Math.min(Math.trunc(options.keepTail ?? 50), 1_000));
  const maxRows = Math.max(1, Math.min(Math.trunc(options.maxRows ?? 250_000), 500_000));
  const maxRecords = Math.max(1, Math.min(Math.trunc(options.maxRecords ?? 100), 1_000));
  const cutoff = new Date((options.nowMs ?? Date.now()) - options.olderThanMs).toISOString();
  const placeholders = namespaces.map(() => '?').join(',');
  ensureAuditFloorTable(database);
  ensureAuditRecordCursorTable(database);
  const persisted = withSqliteStatement(
    database,
    `
      SELECT namespace, scope, record_key FROM ${AUDIT_RECORD_CURSOR_TABLE} WHERE name = 'current'
    `,
    (statement) => statement.get() as { namespace?: string; scope?: string; record_key?: string } | undefined,
  );
  const cursorNamespace = persisted?.namespace ?? '';
  const cursorScope = persisted?.scope ?? '';
  const cursorKey = persisted?.record_key ?? '';
  // Depth-first selection: reclaim the fattest retained chains first. A
  // lexicographic cursor alone can park on already-bounded rows and fail to
  // revisit newly allowlisted process_recovery_index tails (#377).
  // Floor advances make the same record reappear until keepTail is reached, so
  // no lexicographic resume cursor is required for correctness.
  void cursorNamespace;
  void cursorScope;
  void cursorKey;
  const candidates = withSqliteStatement(
    database,
    `
      SELECT record.namespace, record.scope, record.record_key, record.revision,
        COALESCE((
          SELECT retained.floor_revision
          FROM ${AUDIT_FLOOR_TABLE} retained
          WHERE retained.namespace = record.namespace
            AND retained.scope = record.scope
            AND retained.record_key = record.record_key
        ), 1) AS floor_revision,
        (
          SELECT MAX(audit.revision)
          FROM control_plane_audit audit
          WHERE audit.namespace = record.namespace
            AND audit.scope = record.scope
            AND audit.record_key = record.record_key
            AND audit.occurred_at < ?
        ) AS old_max
      FROM control_plane_records record
      WHERE record.namespace IN (${placeholders})
        AND (
          record.revision - COALESCE((
            SELECT retained.floor_revision
            FROM ${AUDIT_FLOOR_TABLE} retained
            WHERE retained.namespace = record.namespace
              AND retained.scope = record.scope
              AND retained.record_key = record.record_key
          ), 1) + 1
        ) > ?
      ORDER BY
        (record.revision - COALESCE((
          SELECT retained.floor_revision
          FROM ${AUDIT_FLOOR_TABLE} retained
          WHERE retained.namespace = record.namespace
            AND retained.scope = record.scope
            AND retained.record_key = record.record_key
        ), 1)) DESC,
        record.namespace ASC, record.scope ASC, record.record_key ASC
      LIMIT ?
    `,
    (statement) => statement.all(cutoff, ...namespaces, keepTail, maxRecords),
  ) as Array<{
    namespace: string;
    scope: string;
    record_key: string;
    revision: number;
    floor_revision: number;
    old_max: number | null;
  }>;
  let total = 0;
  for (const candidate of candidates) {
    if (total >= maxRows) break;
    const floor = Number.isSafeInteger(Number(candidate.floor_revision)) ? Number(candidate.floor_revision) : 1;
    const oldMax = Number(candidate.old_max);
    if (!Number.isSafeInteger(oldMax)) continue;
    const pruneThrough = Math.min(oldMax, Number(candidate.revision) - keepTail);
    let cursorRevision = floor;
    while (cursorRevision <= pruneThrough && total < maxRows) {
      const end = Math.min(
        pruneThrough,
        cursorRevision + AUDIT_RETENTION_CHUNK_ROWS - 1,
        cursorRevision + (maxRows - total) - 1,
      );
      database.exec('BEGIN IMMEDIATE');
      try {
        withSqliteStatement(
          database,
          `
            DELETE FROM control_plane_audit
            WHERE namespace = ? AND scope = ? AND record_key = ? AND revision BETWEEN ? AND ?
          `,
          (statement) => statement.run(candidate.namespace, candidate.scope, candidate.record_key, cursorRevision, end),
        );
        const deleted = Number(
          withSqliteStatement(database, 'SELECT changes() AS count', (statement) => scalar(statement.get())) ?? 0,
        );
        if (deleted > 0) {
          writeAuditFloor(database, candidate.namespace, candidate.scope, candidate.record_key, end + 1);
          total += deleted;
        }
        database.exec('COMMIT');
      } catch (error) {
        try {
          database.exec('ROLLBACK');
        } catch {
          /* preserve the original error */
        }
        throw error;
      }
      cursorRevision = end + 1;
    }
  }
  // Clear any legacy lexicographic cursor so older Runtime builds cannot park
  // future scans away from newly allowlisted namespaces.
  database.exec('BEGIN IMMEDIATE');
  try {
    withSqliteStatement(
      database,
      `
        INSERT INTO ${AUDIT_RECORD_CURSOR_TABLE} (name, namespace, scope, record_key, updated_at)
        VALUES ('current', '', '', '', ?)
        ON CONFLICT(name) DO UPDATE SET
          namespace = excluded.namespace,
          scope = excluded.scope,
          record_key = excluded.record_key,
          updated_at = excluded.updated_at
      `,
      (statement) => statement.run(now()),
    );
    database.exec('COMMIT');
  } catch (error) {
    try {
      database.exec('ROLLBACK');
    } catch {
      /* preserve the original error */
    }
    throw error;
  }
  return total;
}

