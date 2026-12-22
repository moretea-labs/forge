import type { Requirement } from './requirement-types';
import type { SqliteDatabase } from './sqlite-store';

const REQUIREMENT_NAMESPACE = 'requirement';
const REQUIREMENT_SCOPE = 'controller';

const initializedDatabases = new WeakSet<object>();

function backfillRequirementIndexesWithinTransaction(database: SqliteDatabase): void {
  const existingCountStmt = database.prepare('SELECT COUNT(*) AS cnt FROM requirement_hierarchy_index');
  const existingCountRow = existingCountStmt.get() as { cnt?: number } | undefined;
  existingCountStmt.finalize?.();
  if (Number(existingCountRow?.cnt ?? 0) > 0) return;

  const sourceStmt = database.prepare(
    'SELECT record_key, payload FROM control_plane_records WHERE namespace = ? AND scope = ?',
  );
  const rows = sourceStmt.all(REQUIREMENT_NAMESPACE, REQUIREMENT_SCOPE) as Array<{
    record_key?: string;
    payload?: string;
  }>;
  sourceStmt.finalize?.();
  if (rows.length === 0) return;

  const upsertHierarchy = database.prepare(
    `INSERT OR REPLACE INTO requirement_hierarchy_index (requirement_id, parent_requirement_id, root_requirement_id)
     VALUES (?, ?, ?)`,
  );
  const insertAuditRef = database.prepare(
    `INSERT OR IGNORE INTO requirement_audit_ref_index (audit_ref, requirement_id)
     VALUES (?, ?)`,
  );
  try {
    for (const row of rows) {
      if (!row.payload) continue;
      let parsed: Requirement | undefined;
      try {
        parsed = JSON.parse(row.payload) as Requirement;
      } catch {
        continue;
      }
      const reqId = parsed?.requirementId ?? row.record_key;
      if (!reqId) continue;
      const parentId = parsed.parentRequirementId ?? null;
      const rootId = parsed.rootRequirementId ?? reqId;
      upsertHierarchy.run(reqId, parentId, rootId);
      if (Array.isArray(parsed.auditRefs)) {
        for (const ref of parsed.auditRefs) {
          if (typeof ref === 'string' && ref.length > 0) {
            insertAuditRef.run(ref, reqId);
          }
        }
      }
    }
  } finally {
    upsertHierarchy.finalize?.();
    insertAuditRef.finalize?.();
  }
}

export function ensureRequirementIndexes(database: SqliteDatabase): void {
  if (!initializedDatabases.has(database as object)) {
    database.exec(`
      CREATE TABLE IF NOT EXISTS requirement_audit_ref_index (
        audit_ref TEXT PRIMARY KEY,
        requirement_id TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_req_audit_ref_req_id
        ON requirement_audit_ref_index(requirement_id);
      CREATE TABLE IF NOT EXISTS requirement_hierarchy_index (
        requirement_id TEXT PRIMARY KEY,
        parent_requirement_id TEXT,
        root_requirement_id TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_req_hierarchy_parent
        ON requirement_hierarchy_index(parent_requirement_id);
      CREATE INDEX IF NOT EXISTS idx_req_hierarchy_root
        ON requirement_hierarchy_index(root_requirement_id);
    `);
    backfillRequirementIndexesWithinTransaction(database);
    initializedDatabases.add(database as object);
  }
}

export function syncRequirementIndexesWithinTransaction(database: SqliteDatabase, requirement: Requirement): void {
  ensureRequirementIndexes(database);
  const reqId = requirement.requirementId;
  const parentId = requirement.parentRequirementId ?? null;
  const rootId = requirement.rootRequirementId ?? reqId;

  const upsertHierarchy = database.prepare(
    `INSERT OR REPLACE INTO requirement_hierarchy_index (requirement_id, parent_requirement_id, root_requirement_id)
     VALUES (?, ?, ?)`,
  );
  upsertHierarchy.run(reqId, parentId, rootId);
  upsertHierarchy.finalize?.();

  const deleteAudit = database.prepare('DELETE FROM requirement_audit_ref_index WHERE requirement_id = ?');
  deleteAudit.run(reqId);
  deleteAudit.finalize?.();

  if (Array.isArray(requirement.auditRefs) && requirement.auditRefs.length > 0) {
    const insertAudit = database.prepare(
      `INSERT OR IGNORE INTO requirement_audit_ref_index (audit_ref, requirement_id)
       VALUES (?, ?)`,
    );
    try {
      for (const ref of requirement.auditRefs) {
        if (typeof ref === 'string' && ref.length > 0) {
          insertAudit.run(ref, reqId);
        }
      }
    } finally {
      insertAudit.finalize?.();
    }
  }
}

export function deleteRequirementIndexesWithinTransaction(database: SqliteDatabase, requirementId: string): void {
  ensureRequirementIndexes(database);
  const delAudit = database.prepare('DELETE FROM requirement_audit_ref_index WHERE requirement_id = ?');
  delAudit.run(requirementId);
  delAudit.finalize?.();
  const delHierarchy = database.prepare('DELETE FROM requirement_hierarchy_index WHERE requirement_id = ?');
  delHierarchy.run(requirementId);
  delHierarchy.finalize?.();
}

export function findRequirementIdByAuditRefWithinTransaction(
  database: SqliteDatabase,
  auditRef: string,
): string | undefined {
  ensureRequirementIndexes(database);
  const stmt = database.prepare('SELECT requirement_id FROM requirement_audit_ref_index WHERE audit_ref = ? LIMIT 1');
  const row = stmt.get(auditRef) as { requirement_id?: string } | undefined;
  stmt.finalize?.();
  return typeof row?.requirement_id === 'string' && row.requirement_id.length > 0 ? row.requirement_id : undefined;
}

export function listDirectChildRequirementIdsWithinTransaction(
  database: SqliteDatabase,
  parentRequirementId: string,
): string[] {
  ensureRequirementIndexes(database);
  const stmt = database.prepare(
    'SELECT requirement_id FROM requirement_hierarchy_index WHERE parent_requirement_id = ?',
  );
  const rows = stmt.all(parentRequirementId) as Array<{ requirement_id?: string }>;
  stmt.finalize?.();
  return rows.map((row) => row.requirement_id).filter((id): id is string => typeof id === 'string' && id.length > 0);
}

export function listDescendantRequirementIdsWithinTransaction(
  database: SqliteDatabase,
  ancestorRequirementId: string,
): string[] {
  ensureRequirementIndexes(database);
  const stmt = database.prepare(`
    WITH RECURSIVE descendants(requirement_id, depth) AS (
      SELECT requirement_id, 1
      FROM requirement_hierarchy_index
      WHERE parent_requirement_id = ?
      UNION ALL
      SELECT h.requirement_id, d.depth + 1
      FROM requirement_hierarchy_index h
      INNER JOIN descendants d ON h.parent_requirement_id = d.requirement_id
      WHERE d.depth < 128
    )
    SELECT DISTINCT requirement_id FROM descendants
  `);
  const rows = stmt.all(ancestorRequirementId) as Array<{ requirement_id?: string }>;
  stmt.finalize?.();
  return rows.map((row) => row.requirement_id).filter((id): id is string => typeof id === 'string' && id.length > 0);
}
