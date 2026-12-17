import { statSync } from 'node:fs';
import { deleteRequirementIndexesWithinTransaction } from './requirement-indexes';
import type { Requirement, RequirementStoreOptions } from './requirement-types';
import { vacuumControlPlaneDatabase } from './sqlite-maintenance';
import {
  controlPlaneDatabasePath,
  deleteControlPlaneRecordWithinTransaction,
  listControlPlaneRecords,
  readControlPlaneRecordWithinTransaction,
  withControlPlaneTransaction,
} from './sqlite-store';

const NAMESPACE = 'requirement';
const REVISION_NAMESPACE = 'requirement_revision';
const CHANGE_NAMESPACE = 'requirement_change';
const SCOPE = 'controller';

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

export function normalizeLifecycleRequirementId(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new Error('REQUIREMENT_ID_REQUIRED');
  return trimmed;
}

export function isTerminalRequirementState(state: string): boolean {
  const s = state.toLowerCase();
  return s === 'done' || s === 'completed' || s === 'cancelled' || s === 'canceled';
}

export function prepareArchivedRequirement(
  current: Requirement,
  timestamp: string,
  reason?: string,
): Requirement | undefined {
  if (!isTerminalRequirementState(current.state)) {
    throw new Error(`REQUIREMENT_ARCHIVE_REQUIRES_TERMINAL_STATE:${current.requirementId}:${current.state}`);
  }
  if (current.archivedAt) return undefined;
  return {
    ...current,
    archivedAt: timestamp,
    archivedReason: reason?.trim() || undefined,
    revision: current.revision + 1,
    updatedAt: current.updatedAt,
  };
}

export function prepareUnarchivedRequirement(current: Requirement, timestamp: string): Requirement | undefined {
  if (!current.archivedAt) return undefined;
  const { archivedAt: _a, archivedReason: _r, ...rest } = current;
  return {
    ...rest,
    revision: current.revision + 1,
    updatedAt: timestamp,
  };
}

export interface DeleteRequirementResult {
  requirementId: string;
  deleted: boolean;
  deletedRevisionCount: number;
  deletedChangeCount: number;
}

export function deleteRequirement(options: RequirementStoreOptions, requirementId: string): DeleteRequirementResult {
  const reqId = normalizeLifecycleRequirementId(requirementId);
  return withControlPlaneTransaction(options.controllerHome, (database) => {
    const current = readControlPlaneRecordWithinTransaction<Requirement>(database, NAMESPACE, SCOPE, reqId);
    if (!current) {
      return { requirementId: reqId, deleted: false, deletedRevisionCount: 0, deletedChangeCount: 0 };
    }
    if (!isTerminalRequirementState(current.value.state)) {
      throw new Error(`REQUIREMENT_DELETE_REQUIRES_TERMINAL_STATE:${reqId}:${current.value.state}`);
    }
    deleteControlPlaneRecordWithinTransaction(database, {
      namespace: NAMESPACE,
      scope: SCOPE,
      key: reqId,
      action: 'requirement_deleted',
    });
    deleteRequirementIndexesWithinTransaction(database, reqId);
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

export function selectPrunableCompletedRequirements(
  options: RequirementStoreOptions,
  input: PruneCompletedRequirementsInput,
): { days: number; cutoffIso: string; requirementIds: string[] } {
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
    if (!isTerminalRequirementState(req.state)) return false;
    if (input.mode === 'archive' && req.archivedAt) return false;
    const ts = req.updatedAt || record.updatedAt;
    return ts <= cutoffIso;
  });
  return { days, cutoffIso, requirementIds: candidates.map((r) => r.value.requirementId) };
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
    vacuumControlPlaneDatabase(controllerHome);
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
