import { copyFileSync, existsSync, mkdirSync, renameSync, statSync, unlinkSync } from 'fs';
import { dirname, join } from 'path';
import {
  AUDIT_FLOOR_TABLE,
  assertDatabaseIntegrity,
  assertSupportedSchema,
  closeReusableReadDatabase,
  type ControlPlaneDatabaseInspection,
  controlPlaneDatabasePath,
  integerPragma,
  openDatabase,
  type SqliteDatabase,
  tableExists,
} from './sqlite-connection';
import {
  ControlPlaneSqliteError,
  openRawDatabase,
  scalar,
  sqliteBusyError,
  withSqliteStatement,
} from './sqlite-errors';
import {
  type PruneOrphanedAuditOptions,
  type PruneRebuildableRecordAuditOptions,
  pruneOrphanedAuditRows,
  pruneRebuildableRecordAuditRows,
} from './sqlite-audit-pruning';
export type { PruneOrphanedAuditOptions, PruneRebuildableRecordAuditOptions };

export const CONTROL_PLANE_SQLITE_MAINTENANCE_POLICY_VERSION = 'control-plane-sqlite-maintenance-v2' as const;
export const DEFAULT_CONTROL_PLANE_SQLITE_VACUUM_MIN_RECLAIMABLE_BYTES = 64 * 1024 * 1024;
export const DEFAULT_CONTROL_PLANE_SQLITE_VACUUM_MIN_RECLAIMABLE_RATIO = 0.2;
/** Rebuildable projection namespaces whose deleted-record history is not semantic evidence. */
export const REBUILDABLE_AUDIT_NAMESPACES = [
  'computer_interaction_target_index',
  'computer_interaction_target',
  // Process/Output handle locators are rebuildable projections. Their orphaned
  // revision tails previously grew without bound (#377) and dominated live
  // control-plane.sqlite size, slowing MCP/control-plane reads.
  'process_handle_index',
  'process_recovery_index',
  'output_handle_index',
  // Idempotency bindings keep current rows for replay safety; deleted-key
  // history is not semantic evidence and may be bounded after GC.
  'process_request_binding',
  'process_invocation_binding',
  'process_check_execution_binding',
] as const;

/** Current-record namespaces whose historical revision chain may be bounded. */
export const REBUILDABLE_RECORD_AUDIT_NAMESPACES = [
  'computer_interaction_target_index',
  // The target row is the live interaction authority. Repeated observations and
  // lease refreshes are mechanical state transitions, not permanent semantic
  // history; retain only a bounded recent audit tail.
  'computer_interaction_target',
  // One recovery-index row can accumulate 10^4–10^5 revisions; handle indexes
  // re-record on every process observation. Bound their audit tails like other
  // rebuildable locators so maintenance can converge DB size (#377).
  'process_recovery_index',
  'process_handle_index',
  'output_handle_index',
  'process_request_binding',
  'process_invocation_binding',
  'process_check_execution_binding',
] as const;

export interface ControlPlaneDatabaseMaintenanceOptions {
  minimumReclaimableBytes?: number;
  minimumReclaimableRatio?: number;
  allowVacuum?: boolean;
  /** Optional bounded retention for deleted records in rebuildable projection namespaces. */
  pruneOrphanedAudit?: PruneOrphanedAuditOptions;
  /** Optional bounded floor retention for current records in rebuildable index namespaces. */
  pruneRebuildableRecordAudit?: PruneRebuildableRecordAuditOptions;
}

export interface ControlPlaneDatabaseMaintenanceReport {
  policyVersion: typeof CONTROL_PLANE_SQLITE_MAINTENANCE_POLICY_VERSION;
  path: string;
  checkpointMode: 'passive';
  checkpointed: boolean;
  /** WAL size observed before maintenance. */
  walBytesBefore: number;
  /** WAL size observed when maintenance returns. */
  walBytesAfter: number;
  /** Whether a non-blocking TRUNCATE checkpoint was attempted. */
  walTruncateAttempted: boolean;
  /** Whether the WAL was actually reduced to zero bytes. */
  walTruncated: boolean;
  pageSize: number;
  pageCountBefore: number;
  freePageCountBefore: number;
  reclaimableBytesBefore: number;
  reclaimableRatioBefore: number;
  vacuumEligible: boolean;
  vacuumAttempted: boolean;
  vacuumed: boolean;
  pageCountAfter: number;
  freePageCountAfter: number;
  reclaimableBytesAfter: number;
  reclaimableRatioAfter: number;
  reclaimedBytes: number;
  /** Orphaned rebuildable audit rows removed before compaction. */
  prunedAuditRows?: number;
  /** Current-record rebuildable audit rows removed before compaction. */
  prunedCurrentAuditRows?: number;
  skippedReason?: 'database_missing' | 'below_threshold' | 'vacuum_disabled' | 'database_busy';
}

function inspectOpenDatabase(database: SqliteDatabase, path: string): ControlPlaneDatabaseInspection {
  assertDatabaseIntegrity(database, path);
  const schemaVersion = assertSupportedSchema(database, path, true)!;
  if (!tableExists(database, 'control_plane_records') || !tableExists(database, 'control_plane_audit')) {
    throw new ControlPlaneSqliteError(
      'CONTROL_PLANE_BACKUP_INVALID',
      `CONTROL_PLANE_BACKUP_INVALID: ${path}: required tables are missing`,
    );
  }
  const recordCount = Number(
    withSqliteStatement(database, 'SELECT COUNT(*) AS count FROM control_plane_records', (statement) =>
      scalar(statement.get()),
    ) ?? 0,
  );
  const auditEventCount = Number(
    withSqliteStatement(database, 'SELECT COUNT(*) AS count FROM control_plane_audit', (statement) =>
      scalar(statement.get()),
    ) ?? 0,
  );
  const auditFloorExpression = tableExists(database, AUDIT_FLOOR_TABLE)
    ? `COALESCE((
        SELECT floor.floor_revision
        FROM ${AUDIT_FLOOR_TABLE} floor
        WHERE floor.namespace = record.namespace
          AND floor.scope = record.scope
          AND floor.record_key = record.record_key
      ), 1)`
    : '1';
  const orphanRecordCount = Number(
    withSqliteStatement(
      database,
      `
      SELECT COUNT(*) AS count
      FROM control_plane_records record
      WHERE (
        SELECT COUNT(DISTINCT audit.revision)
        FROM control_plane_audit audit
        WHERE audit.namespace = record.namespace
          AND audit.scope = record.scope
          AND audit.record_key = record.record_key
          AND audit.revision BETWEEN ${auditFloorExpression} AND record.revision
      ) != record.revision - ${auditFloorExpression} + 1
        OR COALESCE((
          SELECT MIN(audit.revision)
          FROM control_plane_audit audit
          WHERE audit.namespace = record.namespace
            AND audit.scope = record.scope
            AND audit.record_key = record.record_key
        ), 0) != ${auditFloorExpression}
        OR COALESCE((
          SELECT MAX(audit.revision)
          FROM control_plane_audit audit
          WHERE audit.namespace = record.namespace
            AND audit.scope = record.scope
            AND audit.record_key = record.record_key
        ), 0) != record.revision
    `,
      (statement) => scalar(statement.get()),
    ) ?? 0,
  );
  if (orphanRecordCount > 0) {
    throw new ControlPlaneSqliteError(
      'CONTROL_PLANE_AUDIT_CONTINUITY_INVALID',
      `CONTROL_PLANE_AUDIT_CONTINUITY_INVALID: ${path}: discontinuous_records=${orphanRecordCount}`,
    );
  }
  return { path, integrity: 'ok', schemaVersion, recordCount, auditEventCount, orphanRecordCount };
}

export function inspectControlPlaneDatabase(controllerHome: string): ControlPlaneDatabaseInspection {
  const path = controlPlaneDatabasePath(controllerHome);
  const database = openDatabase(controllerHome);
  try {
    return inspectOpenDatabase(database, path);
  } finally {
    database.close();
  }
}

export function inspectControlPlaneDatabaseFile(path: string): ControlPlaneDatabaseInspection {
  if (!existsSync(path))
    throw new ControlPlaneSqliteError('CONTROL_PLANE_BACKUP_MISSING', `CONTROL_PLANE_BACKUP_MISSING: ${path}`);
  const database = openRawDatabase(path);
  try {
    return inspectOpenDatabase(database, path);
  } finally {
    database.close();
  }
}

interface ControlPlaneDatabasePageSnapshot {
  pageSize: number;
  pageCount: number;
  freePageCount: number;
  reclaimableBytes: number;
  reclaimableRatio: number;
}

function controlPlaneDatabasePageSnapshot(database: SqliteDatabase): ControlPlaneDatabasePageSnapshot {
  const pageSize = integerPragma(database, 'PRAGMA page_size', 'page_size');
  const pageCount = integerPragma(database, 'PRAGMA page_count', 'page_count');
  const freePageCount = integerPragma(database, 'PRAGMA freelist_count', 'freelist_count');
  const reclaimableBytes = freePageCount * pageSize;
  return {
    pageSize,
    pageCount,
    freePageCount,
    reclaimableBytes,
    reclaimableRatio: pageCount > 0 ? freePageCount / pageCount : 0,
  };
}

/**
 * SQLite lifecycle maintenance. Domain lifecycles own canonical row deletion;
 * this boundary bounds explicitly rebuildable audit history. PASSIVE checkpointing is
 * non-blocking, and VACUUM is attempted only when
 * already-reclaimable free pages exceed both configured thresholds. A live
 * writer causes a fail-closed busy skip instead of lock stealing or corruption
 * recovery.
 */
const CONTROL_PLANE_WAL_RETRY_TRUNCATE_BYTES = 64 * 1024 * 1024;

function controlPlaneWalBytes(databasePath: string): number {
  const walPath = `${databasePath}-wal`;
  try {
    return existsSync(walPath) ? statSync(walPath).size : 0;
  } catch {
    // WAL lifecycle is concurrent with readers/writers. A vanished file is
    // equivalent to an already-truncated WAL for maintenance accounting.
    return 0;
  }
}

function tryTruncateControlPlaneWal(database: SqliteDatabase, databasePath: string): boolean {
  try {
    database.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  } catch (error) {
    if (!sqliteBusyError(databasePath, error)) throw error;
  }
  return controlPlaneWalBytes(databasePath) === 0;
}

export function maintainControlPlaneDatabase(
  controllerHome: string,
  options: ControlPlaneDatabaseMaintenanceOptions = {},
): ControlPlaneDatabaseMaintenanceReport {
  const path = controlPlaneDatabasePath(controllerHome);
  const report: ControlPlaneDatabaseMaintenanceReport = {
    policyVersion: CONTROL_PLANE_SQLITE_MAINTENANCE_POLICY_VERSION,
    path,
    checkpointMode: 'passive',
    checkpointed: false,
    walBytesBefore: controlPlaneWalBytes(path),
    walBytesAfter: controlPlaneWalBytes(path),
    walTruncateAttempted: false,
    walTruncated: false,
    pageSize: 0,
    pageCountBefore: 0,
    freePageCountBefore: 0,
    reclaimableBytesBefore: 0,
    reclaimableRatioBefore: 0,
    vacuumEligible: false,
    vacuumAttempted: false,
    vacuumed: false,
    pageCountAfter: 0,
    freePageCountAfter: 0,
    reclaimableBytesAfter: 0,
    reclaimableRatioAfter: 0,
    reclaimedBytes: 0,
  };
  if (!existsSync(path)) {
    report.skippedReason = 'database_missing';
    return report;
  }

  let database: SqliteDatabase;
  try {
    database = openRawDatabase(path);
  } catch (error) {
    if (error instanceof ControlPlaneSqliteError && error.code === 'CONTROL_PLANE_SQLITE_BUSY') {
      report.skippedReason = 'database_busy';
      return report;
    }
    throw error;
  }
  try {
    database.exec('PRAGMA busy_timeout = 0; PRAGMA foreign_keys = ON;');
    assertSupportedSchema(database, path, true);
    if (options.pruneOrphanedAudit) {
      try {
        report.prunedAuditRows = pruneOrphanedAuditRows(
          database,
          options.pruneOrphanedAudit,
          REBUILDABLE_AUDIT_NAMESPACES,
        );
      } catch (error) {
        const busy = sqliteBusyError(path, error);
        if (busy) {
          report.skippedReason = 'database_busy';
          return report;
        }
        throw error;
      }
    }
    if (options.pruneRebuildableRecordAudit) {
      try {
        report.prunedCurrentAuditRows = pruneRebuildableRecordAuditRows(
          database,
          options.pruneRebuildableRecordAudit,
          REBUILDABLE_RECORD_AUDIT_NAMESPACES,
        );
      } catch (error) {
        const busy = sqliteBusyError(path, error);
        if (busy) {
          report.skippedReason = 'database_busy';
          return report;
        }
        throw error;
      }
    }
    try {
      database.exec('PRAGMA wal_checkpoint(PASSIVE);');
      report.checkpointed = true;
      // PASSIVE never shrinks the WAL file. If an earlier VACUUM or
      // backup-sized write left a large WAL, opportunistically retry a
      // zero-wait TRUNCATE before deciding that no page compaction is needed.
      if (controlPlaneWalBytes(path) >= CONTROL_PLANE_WAL_RETRY_TRUNCATE_BYTES) {
        report.walTruncateAttempted = true;
        report.walTruncated = tryTruncateControlPlaneWal(database, path);
      }
      report.walBytesAfter = controlPlaneWalBytes(path);
    } catch (error) {
      const busy = sqliteBusyError(path, error);
      if (busy) {
        report.skippedReason = 'database_busy';
        return report;
      }
      throw error;
    }

    const before = controlPlaneDatabasePageSnapshot(database);
    report.pageSize = before.pageSize;
    report.pageCountBefore = before.pageCount;
    report.freePageCountBefore = before.freePageCount;
    report.reclaimableBytesBefore = before.reclaimableBytes;
    report.reclaimableRatioBefore = before.reclaimableRatio;
    report.pageCountAfter = before.pageCount;
    report.freePageCountAfter = before.freePageCount;
    report.reclaimableBytesAfter = before.reclaimableBytes;
    report.reclaimableRatioAfter = before.reclaimableRatio;

    const minimumReclaimableBytes = Math.max(
      0,
      Math.floor(options.minimumReclaimableBytes ?? DEFAULT_CONTROL_PLANE_SQLITE_VACUUM_MIN_RECLAIMABLE_BYTES),
    );
    const configuredRatio = Number(
      options.minimumReclaimableRatio ?? DEFAULT_CONTROL_PLANE_SQLITE_VACUUM_MIN_RECLAIMABLE_RATIO,
    );
    const minimumReclaimableRatio = Number.isFinite(configuredRatio)
      ? Math.min(1, Math.max(0, configuredRatio))
      : DEFAULT_CONTROL_PLANE_SQLITE_VACUUM_MIN_RECLAIMABLE_RATIO;
    report.vacuumEligible =
      before.freePageCount > 0 &&
      before.reclaimableBytes >= minimumReclaimableBytes &&
      before.reclaimableRatio >= minimumReclaimableRatio;
    if (!report.vacuumEligible) {
      report.skippedReason = 'below_threshold';
      return report;
    }
    if (options.allowVacuum === false) {
      report.skippedReason = 'vacuum_disabled';
      return report;
    }

    report.vacuumAttempted = true;
    try {
      database.exec('VACUUM;');
    } catch (error) {
      const busy = sqliteBusyError(path, error);
      if (busy) {
        report.skippedReason = 'database_busy';
        return report;
      }
      throw error;
    }
    assertDatabaseIntegrity(database, path);
    const after = controlPlaneDatabasePageSnapshot(database);
    report.vacuumed = true;
    report.pageCountAfter = after.pageCount;
    report.freePageCountAfter = after.freePageCount;
    report.reclaimableBytesAfter = after.reclaimableBytes;
    report.reclaimableRatioAfter = after.reclaimableRatio;
    report.reclaimedBytes = Math.max(0, (before.pageCount - after.pageCount) * before.pageSize);
    // VACUUM in WAL mode can immediately materialize a WAL roughly the
    // size of the compacted database. Truncate it in the same maintenance pass
    // when possible; if a concurrent reader prevents truncation, a later pass
    // retries based on WAL size even though freelist_count is already zero.
    report.walTruncateAttempted = true;
    report.walTruncated = tryTruncateControlPlaneWal(database, path);
    report.walBytesAfter = controlPlaneWalBytes(path);
    return report;
  } finally {
    database.close();
  }
}

export function backupControlPlaneDatabase(
  controllerHome: string,
  destinationPath: string,
): ControlPlaneDatabaseInspection {
  const destination = join(destinationPath);
  if (existsSync(destination))
    throw new ControlPlaneSqliteError('CONTROL_PLANE_BACKUP_EXISTS', `CONTROL_PLANE_BACKUP_EXISTS: ${destination}`);
  mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
  const database = openDatabase(controllerHome);
  try {
    database.exec(`VACUUM INTO '${destination.replaceAll("'", "''")}'`);
  } finally {
    database.close();
  }
  try {
    return inspectControlPlaneDatabaseFile(destination);
  } catch (error) {
    if (existsSync(destination)) unlinkSync(destination);
    throw error;
  }
}

export function vacuumControlPlaneDatabase(controllerHome: string): void {
  const path = controlPlaneDatabasePath(controllerHome);
  if (!existsSync(path)) return;
  closeReusableReadDatabase(path);
  const database = openRawDatabase(path);
  try {
    database.exec('PRAGMA busy_timeout = 5000; PRAGMA wal_checkpoint(TRUNCATE); VACUUM;');
  } finally {
    database.close();
  }
}

export function restoreControlPlaneDatabase(
  controllerHome: string,
  backupPath: string,
): ControlPlaneDatabaseInspection {
  if (!existsSync(backupPath))
    throw new ControlPlaneSqliteError('CONTROL_PLANE_BACKUP_MISSING', `CONTROL_PLANE_BACKUP_MISSING: ${backupPath}`);
  const target = controlPlaneDatabasePath(controllerHome);
  // A reusable Runtime reader refers to the current inode, not the pathname.
  // Close it before replacing the live authority; reuse remains enabled and the
  // next read opens the verified replacement.
  closeReusableReadDatabase(target);
  const staging = `${target}.restore-${process.pid}-${Date.now()}`;
  copyFileSync(backupPath, staging);
  try {
    const verified = inspectControlPlaneDatabaseFile(staging);
    for (const sidecar of [`${target}-wal`, `${target}-shm`]) {
      if (existsSync(sidecar)) unlinkSync(sidecar);
    }
    renameSync(staging, target);
    return { ...verified, path: target };
  } finally {
    if (existsSync(staging)) unlinkSync(staging);
  }
}
