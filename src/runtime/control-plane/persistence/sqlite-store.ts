/**
 * Thin persistence facade for Controller Home SQLite authority.
 *
 * Implementation is decomposed by domain responsibility:
 * - `./sqlite-connection`: connection lifecycle, WAL/schema bootstrap, read reuse, transactions
 * - `./sqlite-records`: record CRUD, CAS conflict checks, cursor scans, audit log, payload indexes
 * - `./sqlite-maintenance`: integrity inspection, audit retention pruning, VACUUM, backup/restore
 */
export {
  CONTROL_PLANE_SCHEMA_VERSION,
  compactControlPlaneDatabaseOffline,
  controlPlaneDatabasePath,
  disableControlPlaneReadConnectionReuse,
  enableControlPlaneReadConnectionReuse,
  openControlPlaneDatabaseChangeObserver,
  readControlPlaneSqliteContentionStats,
  resetControlPlaneSqliteContentionStats,
  sha256ControlPlaneDatabaseFile,
  withControlPlaneReadDatabase,
  withControlPlaneTransaction,
  type ControlPlaneDatabaseChangeObserver,
  type ControlPlaneDatabaseInspection,
  type ControlPlaneRecord,
  type ControlPlaneSqliteContentionStats,
  type SqliteDatabase,
} from './sqlite-connection';

export {
  ControlPlaneConflictError,
  deleteControlPlaneRecord,
  deleteControlPlaneRecordWithinTransaction,
  deleteControlPlaneRecords,
  deleteControlPlaneRecordsWithinTransaction,
  findControlPlaneRecordsByKey,
  initializeControlPlanePayloadTextExclusionIndex,
  listAllControlPlaneRecords,
  listAllControlPlaneRecordsWithinTransaction,
  listControlPlaneAuditEvents,
  listControlPlaneRecordKeys,
  listControlPlaneRecords,
  listControlPlaneRecordsExcludingPayloadTextValues,
  listControlPlaneRecordsWithinTransaction,
  mutateControlPlaneRecord,
  purgeExpiredRebuildableControlPlaneRecord,
  readControlPlaneRecord,
  readControlPlaneRecordWithinTransaction,
  readOrImportControlPlaneRecord,
  scanControlPlaneRecordsWithMaintenanceCursor,
  writeControlPlaneRecord,
  writeControlPlaneRecordWithinTransaction,
  type ControlPlaneAuditEvent,
  type PayloadTextExclusion,
} from './sqlite-records';

export {
  CONTROL_PLANE_SQLITE_MAINTENANCE_POLICY_VERSION,
  DEFAULT_CONTROL_PLANE_SQLITE_VACUUM_MIN_RECLAIMABLE_BYTES,
  DEFAULT_CONTROL_PLANE_SQLITE_VACUUM_MIN_RECLAIMABLE_RATIO,
  REBUILDABLE_AUDIT_NAMESPACES,
  REBUILDABLE_RECORD_AUDIT_NAMESPACES,
  backupControlPlaneDatabase,
  inspectControlPlaneDatabase,
  inspectControlPlaneDatabaseFile,
  maintainControlPlaneDatabase,
  restoreControlPlaneDatabase,
  type ControlPlaneDatabaseMaintenanceOptions,
  type ControlPlaneDatabaseMaintenanceReport,
  type PruneOrphanedAuditOptions,
  type PruneRebuildableRecordAuditOptions,
} from './sqlite-maintenance';
