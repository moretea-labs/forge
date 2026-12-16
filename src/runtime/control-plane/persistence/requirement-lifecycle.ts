import { statSync } from 'node:fs';
import type { Requirement } from './requirement-types';
import {
  controlPlaneDatabasePath,
  deleteControlPlaneRecordWithinTransaction,
  listControlPlaneRecords,
  readControlPlaneRecordWithinTransaction,
  withControlPlaneTransaction,
  writeControlPlaneRecordWithinTransaction,
} from './sqlite-store';
import type { RequirementStoreOptions } from './requirement-store';

const NAMESPACE = 'requirement';
const REVISION_NAMESPACE = 'requirement_revision';
const CHANGE_NAMESPACE = 'requirement_change';
const SCOPE = 'controller';
const SCHEMA_VERSION = 1;

export const PRUNABLE_RUNTIME_HISTORY_NAMESPACES = [
  'process_handle_index',
  'process_request_binding',
  'execution_session',
  'process_check_execution_binding',
  'computer_interaction_target_index',
  'computer_interaction_target',
  'execution_edit_validation_run',
  'process_invocation_binding',
  'controller_round_relay',
  'output_handle_index',
] as const;

function nowIso(options: RequirementStoreOptions): string {
  return options.now?.() ?? new Date().toISOString();
}

function normalizeId(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new Error('REQUIREMENT_ID_REQUIRED');
  return trimmed;
}

function isTerminalState(state: string): boolean {
  const s = state.toLowerCase();
  return s === 'done' || s === 'completed' || s === 'cancelled' || s === 'canceled';
}

export function archiveRequirement(
  options: RequirementStoreOptions,
  requirementId: string,
  reason?: string,
): Requirement {
  const reqId = normalizeId(requirementId);
  return withControlPlaneTransaction(options.controllerHome, (database) => {
    const current = readControlPlaneRecordWithinTransaction<Requirement>(database, NAMESPACE, SCOPE, reqId);
    if (!current) throw new Error(`REQUIREMENT_NOT_FOUND: ${reqId}`);
    if (!isTerminalState(current.value.state)) {
      throw new Error(`REQUIREMENT_ARCHIVE_REQUIRES_TERMINAL_STATE:${reqId}:${current.value.state}`);
    }
    if (current.value.archivedAt) return current.value;
    const timestamp = nowIso(options);
    const updated: Requirement = {
      ...current.value,
      archivedAt: timestamp,
      archivedReason: reason?.trim() || undefined,
      revision: current.value.revision + 1,
      updatedAt: current.value.updatedAt,
    };
    return writeControlPlaneRecordWithinTransaction(database, {
      namespace: NAMESPACE,
      scope: SCOPE,
      key: reqId,
      schemaVersion: SCHEMA_VERSION,
      value: updated,
      action: 'requirement_archived',
      expectedRevision: current.revision,
    }).value;
  });
}

export function unarchiveRequirement(options: RequirementStoreOptions, requirementId: string): Requirement {
  const reqId = normalizeId(requirementId);
  return withControlPlaneTransaction(options.controllerHome, (database) => {
    const current = readControlPlaneRecordWithinTransaction<Requirement>(database, NAMESPACE, SCOPE, reqId);
    if (!current) throw new Error(`REQUIREMENT_NOT_FOUND: ${reqId}`);
    if (!current.value.archivedAt) return current.value;
    const timestamp = nowIso(options);
    const { archivedAt: _a, archivedReason: _r, ...rest } = current.value;
    const updated: Requirement = {
      ...rest,
      revision: current.value.revision + 1,
      updatedAt: timestamp,
    };
    return writeControlPlaneRecordWithinTransaction(database, {
      namespace: NAMESPACE,
      scope: SCOPE,
      key: reqId,
      schemaVersion: SCHEMA_VERSION,
      value: updated,
      action: 'requirement_unarchived',
      expectedRevision: current.revision,
    }).value;
  });
}

export interface DeleteRequirementResult {
  requirementId: string;
  deleted: boolean;
  deletedRevisionCount: number;
  deletedChangeCount: number;
}

export function deleteRequirement(options: RequirementStoreOptions, requirementId: string): DeleteRequirementResult {
  const reqId = normalizeId(requirementId);
  return withControlPlaneTransaction(options.controllerHome, (database) => {
    const current = readControlPlaneRecordWithinTransaction<Requirement>(database, NAMESPACE, SCOPE, reqId);
    if (!current) {
      return { requirementId: reqId, deleted: false, deletedRevisionCount: 0, deletedChangeCount: 0 };
    }
    if (!isTerminalState(current.value.state)) {
      throw new Error(`REQUIREMENT_DELETE_REQUIRES_TERMINAL_STATE:${reqId}:${current.value.state}`);
    }
    deleteControlPlaneRecordWithinTransaction(database, {
      namespace: NAMESPACE,
      scope: SCOPE,
      key: reqId,
      action: 'requirement_deleted',
    });
    const revStmt = database.prepare(
      'DELETE FROM control_plane_records WHERE namespace = ? AND scope = ? AND record_key LIKE ?',
    );
    const revRes = revStmt.run(REVISION_NAMESPACE, SCOPE, `${reqId}:%`) as { changes?: number } | undefined;
    revStmt.finalize?.();
    const chgStmt = database.prepare(
      'DELETE FROM control_plane_records WHERE namespace = ? AND scope = ? AND record_key LIKE ?',
    );
    const chgRes = chgStmt.run(CHANGE_NAMESPACE, SCOPE, `${reqId}:%`) as { changes?: number } | undefined;
    chgStmt.finalize?.();
    return {
      requirementId: reqId,
      deleted: true,
      deletedRevisionCount: revRes?.changes ?? 0,
      deletedChangeCount: chgRes?.changes ?? 0,
    };
  });
}

export interface PruneCompletedRequirementsInput {
  olderThanDays: number;
  mode: 'archive' | 'delete';
  dryRun?: boolean;
}

export interface PruneCompletedRequirementsResult {
  olderThanDays: number;
  cutoffIso: string;
  mode: 'archive' | 'delete';
  dryRun: boolean;
  matchedCount: number;
  affectedCount: number;
  requirementIds: string[];
}

export function pruneCompletedRequirements(
  options: RequirementStoreOptions,
  input: PruneCompletedRequirementsInput,
): PruneCompletedRequirementsResult {
  const days = Math.max(0, Math.trunc(input.olderThanDays));
  const nowMs = Date.parse(nowIso(options));
  const cutoffIso = new Date((Number.isFinite(nowMs) ? nowMs : Date.now()) - days * 86_400_000).toISOString();
  const all = listControlPlaneRecords<Requirement>(options.controllerHome, {
    namespace: NAMESPACE,
    scope: SCOPE,
    limit: 10_000,
  });
  const candidates = all.filter((record) => {
    const req = record.value;
    if (!isTerminalState(req.state)) return false;
    if (input.mode === 'archive' && req.archivedAt) return false;
    const ts = req.updatedAt || record.updatedAt;
    return ts <= cutoffIso;
  });
  const ids = candidates.map((r) => r.value.requirementId);
  if (input.dryRun) {
    return {
      olderThanDays: days,
      cutoffIso,
      mode: input.mode,
      dryRun: true,
      matchedCount: ids.length,
      affectedCount: 0,
      requirementIds: ids,
    };
  }
  let affected = 0;
  for (const reqId of ids) {
    if (input.mode === 'archive') {
      archiveRequirement(options, reqId, `Auto-archived completed requirement older than ${days} days`);
      affected += 1;
    } else {
      const res = deleteRequirement(options, reqId);
      if (res.deleted) affected += 1;
    }
  }
  return {
    olderThanDays: days,
    cutoffIso,
    mode: input.mode,
    dryRun: false,
    matchedCount: ids.length,
    affectedCount: affected,
    requirementIds: ids,
  };
}

export interface PruneHistoricalRuntimeResult {
  olderThanDays: number;
  cutoffIso: string;
  dryRun: boolean;
  matchedRows: number;
  deletedRows: number;
  sizeBeforeBytes: number;
  sizeAfterBytes: number;
}

export function pruneHistoricalRuntimeRecords(
  controllerHome: string,
  input: { olderThanDays: number; dryRun?: boolean; vacuum?: boolean; now?: () => Date },
): PruneHistoricalRuntimeResult {
  const days = Math.max(1, Math.trunc(input.olderThanDays));
  const nowDate = (input.now ?? (() => new Date()))();
  const cutoffIso = new Date(nowDate.getTime() - days * 86_400_000).toISOString();
  const dbPath = controlPlaneDatabasePath(controllerHome);
  const sizeBeforeBytes = (() => {
    try {
      return statSync(dbPath).size;
    } catch {
      return 0;
    }
  })();
  const placeholders = PRUNABLE_RUNTIME_HISTORY_NAMESPACES.map(() => '?').join(', ');

  const counts = withControlPlaneTransaction(controllerHome, (database) => {
    const countStmt = database.prepare(
      `SELECT COUNT(*) AS cnt FROM control_plane_records WHERE namespace IN (${placeholders}) AND updated_at <= ?`,
    );
    const row = countStmt.get(...PRUNABLE_RUNTIME_HISTORY_NAMESPACES, cutoffIso) as { cnt?: number } | undefined;
    countStmt.finalize?.();
    const matchedRows = Number(row?.cnt ?? 0);
    if (input.dryRun || matchedRows === 0) {
      return { matchedRows, deletedRows: 0 };
    }
    const delStmt = database.prepare(
      `DELETE FROM control_plane_records WHERE namespace IN (${placeholders}) AND updated_at <= ?`,
    );
    const res = delStmt.run(...PRUNABLE_RUNTIME_HISTORY_NAMESPACES, cutoffIso) as { changes?: number } | undefined;
    delStmt.finalize?.();
    return { matchedRows, deletedRows: Number(res?.changes ?? matchedRows) };
  });

  if (!input.dryRun && input.vacuum && counts.deletedRows > 0) {
    // Checkpoint WAL and reclaim disk space outside transaction
    const { openRawDatabase } = require('./sqlite-errors');
    const db = openRawDatabase(dbPath);
    try {
      db.exec('PRAGMA busy_timeout = 5000; PRAGMA wal_checkpoint(TRUNCATE); VACUUM;');
    } finally {
      db.close();
    }
  }

  const sizeAfterBytes = (() => {
    try {
      return statSync(dbPath).size;
    } catch {
      return sizeBeforeBytes;
    }
  })();

  return {
    olderThanDays: days,
    cutoffIso,
    dryRun: Boolean(input.dryRun),
    matchedRows: counts.matchedRows,
    deletedRows: counts.deletedRows,
    sizeBeforeBytes,
    sizeAfterBytes,
  };
}
