import {
  ControlPlaneSqliteError,
  openRawDatabase,
  scalar,
  sqliteBusyError,
  withSqliteStatement,
} from './sqlite-errors';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readSync, statSync } from 'fs';
import { join } from 'path';
import { durableControllerHome } from '../../../effects/controller-home';

/**
 * Small, dependency-free SQLite boundary for controller-owned runtime facts.
 *
 * Bun is the normal runtime, while the package launcher can fall back to Node
 * 22. Both provide a synchronous SQLite binding, but expose it under a
 * different module/class name. Keeping the adapter here avoids leaking either
 * runtime API into persistence callers or adding a native npm dependency.
 */
export interface SqliteStatement {
  get(...parameters: unknown[]): unknown;
  all(...parameters: unknown[]): unknown[];
  run(...parameters: unknown[]): unknown;
  /** Bun statements retain native resources until finalized; Node's StatementSync does not expose this method. */
  finalize?(): void;
}

export interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

interface SqliteModule {
  Database?: new (path: string) => SqliteDatabase;
  DatabaseSync?: new (path: string) => SqliteDatabase;
}

export interface StoredRecordRow {
  namespace: string;
  scope: string;
  record_key: string;
  schema_version: number;
  revision: number;
  payload: string;
  created_at: string;
  updated_at: string;
}

export interface ControlPlaneRecord<T> {
  namespace: string;
  scope: string;
  key: string;
  schemaVersion: number;
  revision: number;
  value: T;
  createdAt: string;
  updatedAt: string;
}

export interface ControlPlaneDatabaseInspection {
  path: string;
  integrity: 'ok';
  schemaVersion: number;
  recordCount: number;
  auditEventCount: number;
  orphanRecordCount: number;
}

/**
 * Ephemeral database-wide change fence. SQLite data_version changes whenever a
 * different connection commits to the same database, including domain tables
 * that do not participate in control_plane_audit.
 */
export interface ControlPlaneDatabaseChangeObserver {
  path: string;
  dataVersion(): number;
  close(): void;
}

const CONTROL_PLANE_DATABASE_HASH_CHUNK_BYTES = 1024 * 1024;

/** Full snapshot identity without allocating the whole SQLite file. */
export function sha256ControlPlaneDatabaseFile(path: string): string {
  const descriptor = openSync(path, 'r');
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(CONTROL_PLANE_DATABASE_HASH_CHUNK_BYTES);
  try {
    for (;;) {
      const bytesRead = readSync(descriptor, buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
    return hash.digest('hex');
  } finally {
    closeSync(descriptor);
  }
}

export const CONTROL_PLANE_SCHEMA_VERSION = 1;
const DATABASE_FILE = 'control-plane.sqlite';

interface ReusableReadDatabase {
  database: SqliteDatabase;
  fileIdentity: string;
}

const reusableReadDatabasePaths = new Set<string>();
const reusableReadDatabases = new Map<string, ReusableReadDatabase>();

function databaseFileIdentity(path: string): string | undefined {
  try {
    const stat = statSync(path);
    // Content changes must not invalidate a WAL reader. Identity changes only
    // when the live database file itself is replaced.
    return stat.ino ? `${stat.dev}:${stat.ino}` : `${stat.dev}:birth:${stat.birthtimeMs}`;
  } catch {
    return undefined;
  }
}

export function closeReusableReadDatabase(path: string): void {
  const cached = reusableReadDatabases.get(path);
  if (!cached) return;
  reusableReadDatabases.delete(path);
  cached.database.close();
}

/**
 * Opt in only for the long-lived Canonical Runtime. CLI, tests, and short-lived
 * workers retain one-open-per-operation semantics so process exit and temporary
 * Controller Home cleanup never depend on hidden SQLite handles.
 */
export function enableControlPlaneReadConnectionReuse(controllerHome: string): void {
  reusableReadDatabasePaths.add(controlPlaneDatabasePath(controllerHome));
}

export function disableControlPlaneReadConnectionReuse(controllerHome: string): void {
  const path = controlPlaneDatabasePath(controllerHome);
  reusableReadDatabasePaths.delete(path);
  closeReusableReadDatabase(path);
}

export function now(): string {
  return new Date().toISOString();
}

export function assertDatabaseIntegrity(database: SqliteDatabase, path: string): void {
  try {
    const result = withSqliteStatement(database, 'PRAGMA quick_check', (statement) => scalar(statement.get()));
    if (result !== 'ok') throw new Error(String(result ?? 'missing quick_check result'));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof ControlPlaneSqliteError && error.code === 'CONTROL_PLANE_SQLITE_CORRUPT') throw error;
    throw new ControlPlaneSqliteError(
      'CONTROL_PLANE_SQLITE_CORRUPT',
      `CONTROL_PLANE_SQLITE_CORRUPT: ${path}: ${message}`,
    );
  }
}

export function tableExists(database: SqliteDatabase, table: string): boolean {
  const row = withSqliteStatement(
    database,
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
    (statement) => statement.get(table) as { name?: string } | undefined,
  );
  return row?.name === table;
}

export const AUDIT_FLOOR_TABLE = 'control_plane_audit_floor';
export const AUDIT_CURSOR_TABLE = 'control_plane_audit_cursor';

/** Additive migration for existing schema-v1 databases; old releases ignore the table. */
export function ensureAuditFloorTable(database: SqliteDatabase): void {
  if (tableExists(database, AUDIT_FLOOR_TABLE)) return;
  database.exec(`
    CREATE TABLE IF NOT EXISTS ${AUDIT_FLOOR_TABLE} (
      namespace TEXT NOT NULL,
      scope TEXT NOT NULL,
      record_key TEXT NOT NULL,
      floor_revision INTEGER NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (namespace, scope, record_key)
    );
  `);
}

/** Bounded scan checkpoint for rebuildable audit retention. */
export function ensureAuditCursorTable(database: SqliteDatabase): void {
  if (tableExists(database, AUDIT_CURSOR_TABLE)) return;
  database.exec(`
    CREATE TABLE IF NOT EXISTS ${AUDIT_CURSOR_TABLE} (
      name TEXT PRIMARY KEY,
      last_event_id INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
}

export const AUDIT_RECORD_CURSOR_TABLE = 'control_plane_audit_record_cursor';

/** Bounded record-scan checkpoint for rebuildable current-record retention. */
export function ensureAuditRecordCursorTable(database: SqliteDatabase): void {
  if (tableExists(database, AUDIT_RECORD_CURSOR_TABLE)) return;
  database.exec(`
    CREATE TABLE IF NOT EXISTS ${AUDIT_RECORD_CURSOR_TABLE} (
      name TEXT PRIMARY KEY,
      namespace TEXT NOT NULL,
      scope TEXT NOT NULL,
      record_key TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
}

/** Raise (never lower) the contiguous audit floor for one record. */
export function writeAuditFloor(
  database: SqliteDatabase,
  namespace: string,
  scope: string,
  key: string,
  floor: number,
): void {
  if (!Number.isSafeInteger(floor) || floor < 2) return;
  ensureAuditFloorTable(database);
  withSqliteStatement(
    database,
    `
      INSERT INTO ${AUDIT_FLOOR_TABLE} (namespace, scope, record_key, floor_revision, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(namespace, scope, record_key) DO UPDATE SET
        floor_revision = MAX(${AUDIT_FLOOR_TABLE}.floor_revision, excluded.floor_revision),
        updated_at = excluded.updated_at
    `,
    (statement) => statement.run(namespace, scope, key, floor, now()),
  );
}

function currentSchemaVersion(database: SqliteDatabase): number | undefined {
  if (!tableExists(database, 'control_plane_schema')) return undefined;
  const value = withSqliteStatement(database, 'SELECT MAX(version) AS version FROM control_plane_schema', (statement) =>
    scalar(statement.get()),
  );
  return typeof value === 'number' && Number.isInteger(value) ? value : undefined;
}

export function assertSupportedSchema(
  database: SqliteDatabase,
  path: string,
  requireSchema = false,
): number | undefined {
  const version = currentSchemaVersion(database);
  if (version === undefined) {
    if (requireSchema)
      throw new ControlPlaneSqliteError(
        'CONTROL_PLANE_BACKUP_INVALID',
        `CONTROL_PLANE_BACKUP_INVALID: ${path}: control_plane_schema is missing`,
      );
    return undefined;
  }
  if (version !== CONTROL_PLANE_SCHEMA_VERSION) {
    throw new ControlPlaneSqliteError(
      'CONTROL_PLANE_SCHEMA_VERSION_UNSUPPORTED',
      `CONTROL_PLANE_SCHEMA_VERSION_UNSUPPORTED: ${path} required=${version} supported=${CONTROL_PLANE_SCHEMA_VERSION}`,
    );
  }
  return version;
}

function initializeSchema(database: SqliteDatabase): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS control_plane_schema (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS control_plane_records (
      namespace TEXT NOT NULL,
      scope TEXT NOT NULL,
      record_key TEXT NOT NULL,
      schema_version INTEGER NOT NULL,
      revision INTEGER NOT NULL,
      payload TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (namespace, scope, record_key)
    );
    CREATE INDEX IF NOT EXISTS control_plane_records_scope_updated
      ON control_plane_records (namespace, scope, updated_at DESC);
    CREATE TABLE IF NOT EXISTS control_plane_audit (
      event_id INTEGER PRIMARY KEY AUTOINCREMENT,
      namespace TEXT NOT NULL,
      scope TEXT NOT NULL,
      record_key TEXT NOT NULL,
      action TEXT NOT NULL,
      revision INTEGER NOT NULL,
      occurred_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS control_plane_audit_lookup
      ON control_plane_audit (namespace, scope, record_key, revision);
    CREATE TABLE IF NOT EXISTS control_plane_audit_floor (
      namespace TEXT NOT NULL,
      scope TEXT NOT NULL,
      record_key TEXT NOT NULL,
      floor_revision INTEGER NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (namespace, scope, record_key)
    );
    CREATE TABLE IF NOT EXISTS control_plane_audit_cursor (
      name TEXT PRIMARY KEY,
      last_event_id INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS control_plane_audit_record_cursor (
      name TEXT PRIMARY KEY,
      namespace TEXT NOT NULL,
      scope TEXT NOT NULL,
      record_key TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  withSqliteStatement(
    database,
    'INSERT OR IGNORE INTO control_plane_schema (version, applied_at) VALUES (?, ?)',
    (statement) => statement.run(CONTROL_PLANE_SCHEMA_VERSION, now()),
  );
}

export interface ControlPlaneSqliteContentionStats {
  transactionCount: number;
  busyErrorCount: number;
  rollbackErrorCount: number;
  maxBeginWaitMs: number;
  totalBeginWaitMs: number;
  walModeCheckCount: number;
  walModeSwitchCount: number;
  lastBusyAt?: string;
  lastBusyMessage?: string;
}

const sqliteContentionStats: ControlPlaneSqliteContentionStats = {
  transactionCount: 0,
  busyErrorCount: 0,
  rollbackErrorCount: 0,
  maxBeginWaitMs: 0,
  totalBeginWaitMs: 0,
  walModeCheckCount: 0,
  walModeSwitchCount: 0,
};

export function readControlPlaneSqliteContentionStats(): ControlPlaneSqliteContentionStats {
  return { ...sqliteContentionStats };
}

export function resetControlPlaneSqliteContentionStats(): void {
  sqliteContentionStats.transactionCount = 0;
  sqliteContentionStats.busyErrorCount = 0;
  sqliteContentionStats.rollbackErrorCount = 0;
  sqliteContentionStats.maxBeginWaitMs = 0;
  sqliteContentionStats.totalBeginWaitMs = 0;
  sqliteContentionStats.walModeCheckCount = 0;
  sqliteContentionStats.walModeSwitchCount = 0;
  delete sqliteContentionStats.lastBusyAt;
  delete sqliteContentionStats.lastBusyMessage;
}

function recordSqliteBusyEvent(error: ControlPlaneSqliteError): void {
  sqliteContentionStats.busyErrorCount += 1;
  sqliteContentionStats.lastBusyAt = now();
  sqliteContentionStats.lastBusyMessage = error.message;
}

function ensureWalJournalMode(database: SqliteDatabase): void {
  sqliteContentionStats.walModeCheckCount += 1;
  const currentMode = String(
    withSqliteStatement(database, 'PRAGMA journal_mode;', (statement) => scalar(statement.get())) ?? '',
  ).toLowerCase();
  if (currentMode === 'wal') return;
  sqliteContentionStats.walModeSwitchCount += 1;
  database.exec('PRAGMA journal_mode = WAL;');
}

export function controlPlaneDatabasePath(controllerHome: string): string {
  const home = durableControllerHome(controllerHome);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  return join(home, DATABASE_FILE);
}

export function openDatabase(controllerHome: string): SqliteDatabase {
  const path = controlPlaneDatabasePath(controllerHome);
  const existed = existsSync(path);
  const database = openRawDatabase(path);
  try {
    // Configure waiting before the first schema read. A concurrent Runtime
    // writer is normal; it must not be reclassified as database corruption.
    database.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
    // Ordinary control-plane reads/writes reopen SQLite frequently. A PRAGMA
    // quick_check here turns every bounded metadata access into a full B-tree
    // scan. Runtime startup and explicit backup/restore inspection already call
    // inspectOpenDatabase(), which is the authoritative integrity boundary.
    // Keep schema fail-closed on every open, but reserve the full integrity scan
    // for those lifecycle/inspection boundaries.
    let schemaVersion: number | undefined;
    if (existed) {
      try {
        schemaVersion = assertSupportedSchema(database, path);
      } catch (error) {
        const busy = sqliteBusyError(path, error);
        if (busy) throw busy;
        const message = error instanceof Error ? error.message : String(error);
        if (error instanceof ControlPlaneSqliteError) throw error;
        throw new ControlPlaneSqliteError(
          'CONTROL_PLANE_SQLITE_CORRUPT',
          `CONTROL_PLANE_SQLITE_CORRUPT: ${path}: ${message}`,
        );
      }
    }
    ensureWalJournalMode(database);
    // Schema DDL is bootstrap work, not transaction work. Existing supported
    // databases have already crossed the fail-closed schema boundary above;
    // rerunning CREATE INDEX/TABLE + INSERT OR IGNORE on every write only burns
    // allocations/SQLite preparation and then validates the same schema twice.
    if (schemaVersion === undefined) {
      initializeSchema(database);
      assertSupportedSchema(database, path, true);
    }
    return database;
  } catch (error) {
    database.close();
    const busy = sqliteBusyError(path, error);
    if (busy) {
      recordSqliteBusyEvent(busy);
      throw busy;
    }
    throw error;
  }
}

/**
 * Open an already initialized authority for SELECT-only callers without
 * re-running WAL/schema setup. In WAL mode a reader can coexist with a writer
 * holding BEGIN IMMEDIATE; forcing PRAGMA journal_mode/DDL on every read turns
 * that harmless writer reservation into a synchronous busy_timeout on the
 * Canonical Runtime event loop.
 */
export function openDatabaseForRead(controllerHome: string): SqliteDatabase {
  const path = controlPlaneDatabasePath(controllerHome);
  if (!existsSync(path)) return openDatabase(controllerHome);

  const database = openRawDatabase(path);
  try {
    database.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
    const schemaVersion = assertSupportedSchema(database, path);
    if (schemaVersion !== undefined) return database;
  } catch (error) {
    database.close();
    const busy = sqliteBusyError(path, error);
    if (busy) throw busy;
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof ControlPlaneSqliteError) throw error;
    throw new ControlPlaneSqliteError(
      'CONTROL_PLANE_SQLITE_CORRUPT',
      `CONTROL_PLANE_SQLITE_CORRUPT: ${path}: ${message}`,
    );
  }

  // Preserve first-use/partially initialized compatibility: only a database
  // with no schema authority falls back to the initializer/writer path.
  database.close();
  return openDatabase(controllerHome);
}

export function openControlPlaneDatabaseChangeObserver(controllerHome: string): ControlPlaneDatabaseChangeObserver {
  const path = controlPlaneDatabasePath(controllerHome);
  const database = openDatabaseForRead(controllerHome);
  let closed = false;
  const dataVersion = () => {
    if (closed)
      throw new ControlPlaneSqliteError(
        'CONTROL_PLANE_DATABASE_CHANGE_OBSERVER_CLOSED',
        'CONTROL_PLANE_DATABASE_CHANGE_OBSERVER_CLOSED',
      );
    return integerPragma(database, 'PRAGMA data_version', 'data_version');
  };
  // Prime the connection before returning it so the first caller observation
  // is relative to an established SQLite connection, not connection startup.
  dataVersion();
  return {
    path,
    dataVersion,
    close() {
      if (closed) return;
      closed = true;
      database.close();
    },
  };
}

export function withDatabaseForRead<T>(controllerHome: string, operation: (database: SqliteDatabase) => T): T {
  const path = controlPlaneDatabasePath(controllerHome);
  if (!reusableReadDatabasePaths.has(path)) {
    const database = openDatabaseForRead(controllerHome);
    try {
      return operation(database);
    } finally {
      database.close();
    }
  }

  const liveIdentity = databaseFileIdentity(path);
  const cached = reusableReadDatabases.get(path);
  if (cached && liveIdentity && cached.fileIdentity === liveIdentity) {
    return operation(cached.database);
  }
  if (cached) closeReusableReadDatabase(path);

  const database = openDatabaseForRead(controllerHome);
  const openedIdentity = databaseFileIdentity(path);
  if (!openedIdentity) {
    database.close();
    throw new ControlPlaneSqliteError('CONTROL_PLANE_SQLITE_MISSING', `CONTROL_PLANE_SQLITE_MISSING: ${path}`);
  }
  reusableReadDatabases.set(path, { database, fileIdentity: openedIdentity });
  try {
    return operation(database);
  } catch (error) {
    // Do not retain a reader that failed while evaluating a query/schema. The
    // next operation gets a clean connection and repeats the fail-closed checks.
    closeReusableReadDatabase(path);
    throw error;
  }
}

/**
 * Offline-only storage compaction after destructive domain retirement. Runtime
 * callers must stop before this is invoked; VACUUM cannot run in a write
 * transaction and is never part of an ordinary hot-path read or write.
 */
export function compactControlPlaneDatabaseOffline(controllerHome: string): void {
  const database = openDatabase(controllerHome);
  try {
    database.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    database.exec('VACUUM;');
    database.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  } finally {
    database.close();
  }
}

/** Read-only snapshot boundary for domain stores that need several indexed lookups in one hot-path operation. */
export function withControlPlaneReadDatabase<T>(controllerHome: string, operation: (database: SqliteDatabase) => T): T {
  return withDatabaseForRead(controllerHome, operation);
}

export function integerPragma(database: SqliteDatabase, sql: string, label: string): number {
  const value = Number(withSqliteStatement(database, sql, (statement) => scalar(statement.get())));
  if (!Number.isFinite(value) || value < 0)
    throw new ControlPlaneSqliteError(
      'CONTROL_PLANE_SQLITE_PRAGMA_INVALID',
      `CONTROL_PLANE_SQLITE_PRAGMA_INVALID: ${label}`,
    );
  return Math.floor(value);
}

/** Execute a read/modify/write sequence under SQLite's cross-process write lock. */
export function withControlPlaneTransaction<T>(controllerHome: string, operation: (database: SqliteDatabase) => T): T {
  const path = controlPlaneDatabasePath(controllerHome);
  let database: SqliteDatabase | undefined;
  let transactionOpen = false;
  try {
    database = openDatabase(controllerHome);
    const beginStartedAt = Date.now();
    try {
      database.exec('BEGIN IMMEDIATE');
      transactionOpen = true;
    } finally {
      const waitMs = Math.max(0, Date.now() - beginStartedAt);
      sqliteContentionStats.totalBeginWaitMs += waitMs;
      if (waitMs > sqliteContentionStats.maxBeginWaitMs) {
        sqliteContentionStats.maxBeginWaitMs = waitMs;
      }
    }
    sqliteContentionStats.transactionCount += 1;
    try {
      const result = operation(database);
      database.exec('COMMIT');
      transactionOpen = false;
      return result;
    } catch (error) {
      if (transactionOpen) {
        try {
          database.exec('ROLLBACK');
        } catch {
          sqliteContentionStats.rollbackErrorCount += 1;
          /* preserve the original error when SQLite already rolled back */
        }
        transactionOpen = false;
      }
      throw error;
    }
  } catch (error) {
    const busy = sqliteBusyError(path, error);
    if (busy) {
      if (error !== busy) {
        recordSqliteBusyEvent(busy);
      }
      throw busy;
    }
    throw error;
  } finally {
    database?.close();
  }
}
