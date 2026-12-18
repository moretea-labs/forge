import Foundation
import SQLite3

extension LocalControlPlaneStore {
  // MARK: - Archive / Unarchive / Delete Requirements

  static func setRequirementArchived(
    requirementId: String,
    archived: Bool,
    reason: String? = nil,
    dbPath: String? = nil
  ) throws -> [String: Any] {
    guard let url = resolveDatabaseURL(overridePath: dbPath) else {
      throw ForgeBridgeError.remote("LOCAL_SQLITE_DATABASE_NOT_FOUND")
    }
    let db = try openReadWrite(at: url)
    defer { sqlite3_close(db) }

    guard sqlite3_exec(db, "BEGIN IMMEDIATE;", nil, nil, nil) == SQLITE_OK else {
      throw ForgeBridgeError.remote("LOCAL_SQLITE_TX_BEGIN_FAILED")
    }
    var committed = false
    defer {
      if !committed { _ = sqlite3_exec(db, "ROLLBACK;", nil, nil, nil) }
    }

    var selectStmt: OpaquePointer?
    guard
      sqlite3_prepare_v2(
        db,
        "SELECT revision, payload, updated_at FROM control_plane_records WHERE namespace = 'requirement' AND scope = 'controller' AND record_key = ? LIMIT 1",
        -1, &selectStmt, nil
      ) == SQLITE_OK
    else {
      throw ForgeBridgeError.remote("LOCAL_SQLITE_PREPARE_FAILED")
    }
    bindText(selectStmt, 1, requirementId)
    guard sqlite3_step(selectStmt) == SQLITE_ROW else {
      sqlite3_finalize(selectStmt)
      throw ForgeBridgeError.remote("REQUIREMENT_NOT_FOUND:\(requirementId)")
    }
    let currentRev = Int(sqlite3_column_int64(selectStmt, 0))
    let payloadStr = columnText(selectStmt, 1)
    let rowUpdatedAt = columnText(selectStmt, 2)
    sqlite3_finalize(selectStmt)

    guard var obj = parseJSONObject(payloadStr) else {
      throw ForgeBridgeError.remote("LOCAL_SQLITE_CORRUPT_PAYLOAD")
    }
    let rawState = (obj["state"] as? String) ?? "planned"
    if archived && !isTerminalState(rawState) {
      throw ForgeBridgeError.remote("REQUIREMENT_ARCHIVE_REQUIRES_TERMINAL_STATE:\(rawState)")
    }

    let now = isoNow()
    let nextRev = currentRev + 1
    obj["revision"] = nextRev
    if archived {
      obj["archivedAt"] = now
      if let reason, !reason.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        obj["archivedReason"] = reason.trimmingCharacters(in: .whitespacesAndNewlines)
      }
    } else {
      obj.removeValue(forKey: "archivedAt")
      obj.removeValue(forKey: "archivedReason")
    }

    let encoded = try JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys])
    guard let encodedStr = String(data: encoded, encoding: .utf8) else {
      throw ForgeBridgeError.remote("LOCAL_SQLITE_ENCODE_FAILED")
    }

    var updStmt: OpaquePointer?
    guard
      sqlite3_prepare_v2(
        db,
        "UPDATE control_plane_records SET revision = ?, payload = ?, updated_at = ? WHERE namespace = 'requirement' AND scope = 'controller' AND record_key = ?",
        -1, &updStmt, nil
      ) == SQLITE_OK
    else {
      throw ForgeBridgeError.remote("LOCAL_SQLITE_PREPARE_FAILED")
    }
    sqlite3_bind_int64(updStmt, 1, Int64(nextRev))
    bindText(updStmt, 2, encodedStr)
    bindText(updStmt, 3, rowUpdatedAt)  // Preserve original updated_at age
    bindText(updStmt, 4, requirementId)
    let updRc = sqlite3_step(updStmt)
    sqlite3_finalize(updStmt)
    guard updRc == SQLITE_DONE else {
      throw ForgeBridgeError.remote("LOCAL_SQLITE_UPDATE_FAILED:\(updRc)")
    }

    appendAuditEvent(
      db: db,
      namespace: "requirement",
      scope: "controller",
      key: requirementId,
      action: archived ? "requirement_archived" : "requirement_unarchived",
      revision: nextRev,
      occurredAt: now
    )

    guard sqlite3_exec(db, "COMMIT;", nil, nil, nil) == SQLITE_OK else {
      throw ForgeBridgeError.remote("LOCAL_SQLITE_COMMIT_FAILED")
    }
    committed = true
    return [
      "requirementId": requirementId,
      "archived": archived,
      "archivedAt": archived ? now : NSNull(),
      "revision": nextRev,
    ]
  }

  static func deleteRequirement(
    requirementId: String,
    dbPath: String? = nil
  ) throws -> [String: Any] {
    guard let url = resolveDatabaseURL(overridePath: dbPath) else {
      throw ForgeBridgeError.remote("LOCAL_SQLITE_DATABASE_NOT_FOUND")
    }
    let db = try openReadWrite(at: url)
    defer { sqlite3_close(db) }

    guard sqlite3_exec(db, "BEGIN IMMEDIATE;", nil, nil, nil) == SQLITE_OK else {
      throw ForgeBridgeError.remote("LOCAL_SQLITE_TX_BEGIN_FAILED")
    }
    var committed = false
    defer {
      if !committed { _ = sqlite3_exec(db, "ROLLBACK;", nil, nil, nil) }
    }

    var selectStmt: OpaquePointer?
    guard
      sqlite3_prepare_v2(
        db,
        "SELECT revision, payload FROM control_plane_records WHERE namespace = 'requirement' AND scope = 'controller' AND record_key = ? LIMIT 1",
        -1, &selectStmt, nil
      ) == SQLITE_OK
    else {
      throw ForgeBridgeError.remote("LOCAL_SQLITE_PREPARE_FAILED")
    }
    bindText(selectStmt, 1, requirementId)
    guard sqlite3_step(selectStmt) == SQLITE_ROW else {
      sqlite3_finalize(selectStmt)
      return ["requirementId": requirementId, "deleted": false]
    }
    let currentRev = Int(sqlite3_column_int64(selectStmt, 0))
    let payloadStr = columnText(selectStmt, 1)
    sqlite3_finalize(selectStmt)

    if let obj = parseJSONObject(payloadStr) {
      let rawState = (obj["state"] as? String) ?? "planned"
      if !isTerminalState(rawState) {
        throw ForgeBridgeError.remote("REQUIREMENT_DELETE_REQUIRES_TERMINAL_STATE:\(rawState)")
      }
    }

    let deletedMain = deleteWhere(
      db: db,
      sql:
        "DELETE FROM control_plane_records WHERE namespace = 'requirement' AND scope = 'controller' AND record_key = ?",
      param: requirementId
    )
    let escapedId = requirementId
      .replacingOccurrences(of: "\\", with: "\\\\")
      .replacingOccurrences(of: "%", with: "\\%")
      .replacingOccurrences(of: "_", with: "\\_")
    let likePrefix = "\(escapedId):%"
    let deletedRevs = deleteWhere(
      db: db,
      sql:
        "DELETE FROM control_plane_records WHERE namespace = 'requirement_revision' AND scope = 'controller' AND record_key LIKE ? ESCAPE '\\'",
      param: likePrefix
    )
    let deletedChanges = deleteWhere(
      db: db,
      sql:
        "DELETE FROM control_plane_records WHERE namespace = 'requirement_change' AND scope = 'controller' AND record_key LIKE ? ESCAPE '\\'",
      param: likePrefix
    )

    appendAuditEvent(
      db: db,
      namespace: "requirement",
      scope: "controller",
      key: requirementId,
      action: "requirement_deleted",
      revision: currentRev + 1,
      occurredAt: isoNow()
    )

    guard sqlite3_exec(db, "COMMIT;", nil, nil, nil) == SQLITE_OK else {
      throw ForgeBridgeError.remote("LOCAL_SQLITE_COMMIT_FAILED")
    }
    committed = true
    return [
      "requirementId": requirementId,
      "deleted": deletedMain > 0,
      "deletedRevisionCount": deletedRevs,
      "deletedChangeCount": deletedChanges,
    ]
  }

  // MARK: - One-Click Historical Data Cleanup & Database Health

  static func previewHistoryCleanup(
    olderThanDays: Int,
    dbPath: String? = nil
  ) throws -> [String: Any] {
    guard let url = resolveDatabaseURL(overridePath: dbPath) else {
      return [
        "available": false,
        "olderThanDays": olderThanDays,
        "matchedRequirements": 0,
        "unarchivedCompletedRequirements": 0,
        "matchedRuntimeRows": 0,
        "databaseBytes": 0,
      ]
    }
    let db = try openReadOnly(at: url)
    defer { sqlite3_close(db) }

    let days = max(1, olderThanDays)
    let cutoff = cutoffIsoString(days: days)
    let dbSize = fileSizeBytes(url)

    let reqMatches = findTerminalRequirementsOlderThan(db: db, cutoffIso: cutoff)
    let unarchivedCount = reqMatches.filter { !$0.archived }.count
    let runtimeRows = countPrunableRuntimeRows(db: db, cutoffIso: cutoff)

    return [
      "available": true,
      "dbPath": url.path,
      "olderThanDays": days,
      "cutoffIso": cutoff,
      "matchedRequirements": reqMatches.count,
      "unarchivedCompletedRequirements": unarchivedCount,
      "matchedRuntimeRows": runtimeRows,
      "databaseBytes": dbSize,
    ]
  }

  static func applyHistoryCleanup(
    olderThanDays: Int,
    requirementAction: String,
    pruneRuntimeHistory: Bool,
    vacuumDatabase: Bool,
    dbPath: String? = nil
  ) throws -> [String: Any] {
    guard let url = resolveDatabaseURL(overridePath: dbPath) else {
      throw ForgeBridgeError.remote("LOCAL_SQLITE_DATABASE_NOT_FOUND")
    }
    let days = max(1, olderThanDays)
    let cutoff = cutoffIsoString(days: days)
    let sizeBefore = fileSizeBytes(url)

    var affectedRequirements = 0
    var deletedRuntimeRows = 0

    let action = requirementAction.lowercased()
    if action == "archive" || action == "delete" {
      let readDb = try openReadOnly(at: url)
      let matches = findTerminalRequirementsOlderThan(db: readDb, cutoffIso: cutoff)
      sqlite3_close(readDb)

      for item in matches {
        if action == "archive" {
          if !item.archived {
            _ = try setRequirementArchived(
              requirementId: item.id,
              archived: true,
              reason: L10n.t("controlPlane.maintenance.archiveCompleted", "\(days)"),
              dbPath: url.path
            )
            affectedRequirements += 1
          }
        } else if action == "delete" {
          let res = try deleteRequirement(requirementId: item.id, dbPath: url.path)
          if (res["deleted"] as? Bool) == true {
            affectedRequirements += 1
          }
        }
      }
    }

    if pruneRuntimeHistory {
      let db = try openReadWrite(at: url)
      defer { sqlite3_close(db) }
      if sqlite3_exec(db, "BEGIN IMMEDIATE;", nil, nil, nil) == SQLITE_OK {
        let placeholders = prunableRuntimeNamespaces.map { _ in "?" }.joined(separator: ", ")
        let sql =
          "DELETE FROM control_plane_records WHERE namespace IN (\(placeholders)) AND updated_at <= ?"
        var stmt: OpaquePointer?
        if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK {
          for (i, ns) in prunableRuntimeNamespaces.enumerated() {
            bindText(stmt, Int32(i + 1), ns)
          }
          bindText(stmt, Int32(prunableRuntimeNamespaces.count + 1), cutoff)
          if sqlite3_step(stmt) == SQLITE_DONE {
            deletedRuntimeRows = Int(sqlite3_changes(db))
          }
          sqlite3_finalize(stmt)
        }
        _ = sqlite3_exec(db, "COMMIT;", nil, nil, nil)
      }
    }

    if vacuumDatabase && (affectedRequirements > 0 || deletedRuntimeRows > 0) {
      let db = try openReadWrite(at: url)
      defer { sqlite3_close(db) }
      _ = sqlite3_exec(db, "PRAGMA wal_checkpoint(TRUNCATE); VACUUM;", nil, nil, nil)
    }

    let sizeAfter = fileSizeBytes(url)
    return [
      "olderThanDays": days,
      "requirementAction": action,
      "affectedRequirements": affectedRequirements,
      "deletedRuntimeRows": deletedRuntimeRows,
      "sizeBeforeBytes": sizeBefore,
      "sizeAfterBytes": sizeAfter,
      "reclaimedBytes": max(0, sizeBefore - sizeAfter),
    ]
  }

}
