import Foundation
import SQLite3

private let localControlPlaneTransient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

/// Direct local SQLite store for Forge Control Plane (`control-plane.sqlite`).
/// Decouples Forge Client from the optional MCP HTTP gateway so all local reads,
/// paginated queries, archiving, deletion, and historical DB maintenance work
/// offline with millisecond latency directly against SQLite (WAL mode).
enum LocalControlPlaneStore {
  static let prunableRuntimeNamespaces: [String] = [
    "process_handle_index",
    "process_request_binding",
    "execution_session",
    "process_check_execution_binding",
    "computer_interaction_target_index",
    "computer_interaction_target",
    "execution_edit_validation_run",
    "process_invocation_binding",
    "controller_round_relay",
    "output_handle_index",
  ]

  static func resolveDatabaseURL(overridePath: String? = nil) -> URL? {
    if let overridePath, !overridePath.isEmpty {
      return URL(fileURLWithPath: overridePath)
    }
    let fm = FileManager.default
    if let envHome = ProcessInfo.processInfo.environment["FORGE_CONTROLLER_HOME"], !envHome.isEmpty
    {
      let direct = URL(fileURLWithPath: envHome).appendingPathComponent("control-plane.sqlite")
      if fm.fileExists(atPath: direct.path) { return direct }
      let nested = URL(fileURLWithPath: envHome).appendingPathComponent(
        "controller/control-plane.sqlite")
      if fm.fileExists(atPath: nested.path) { return nested }
    }
    let home = fm.homeDirectoryForCurrentUser
    let canonical = home.appendingPathComponent(".forge/controller/control-plane.sqlite")
    if fm.fileExists(atPath: canonical.path) { return canonical }
    let rootFallback = home.appendingPathComponent(".forge/control-plane.sqlite")
    if fm.fileExists(atPath: rootFallback.path) { return rootFallback }
    return nil
  }

  static func openReadOnly(at url: URL) throws -> OpaquePointer {
    var db: OpaquePointer?
    let rc = sqlite3_open_v2(
      url.path,
      &db,
      SQLITE_OPEN_READONLY | SQLITE_OPEN_FULLMUTEX,
      nil
    )
    guard rc == SQLITE_OK, let db else {
      if let db { sqlite3_close(db) }
      throw ForgeBridgeError.remote("LOCAL_SQLITE_OPEN_FAILED:\(rc)")
    }
    _ = sqlite3_exec(db, "PRAGMA busy_timeout = 5000; PRAGMA query_only = ON;", nil, nil, nil)
    return db
  }

  static func openReadWrite(at url: URL) throws -> OpaquePointer {
    var db: OpaquePointer?
    let rc = sqlite3_open_v2(
      url.path,
      &db,
      SQLITE_OPEN_READWRITE | SQLITE_OPEN_FULLMUTEX,
      nil
    )
    guard rc == SQLITE_OK, let db else {
      if let db { sqlite3_close(db) }
      throw ForgeBridgeError.remote("LOCAL_SQLITE_OPEN_RW_FAILED:\(rc)")
    }
    _ = sqlite3_exec(db, "PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;", nil, nil, nil)
    return db
  }

  static func bindText(_ stmt: OpaquePointer?, _ idx: Int32, _ value: String) {
    sqlite3_bind_text(stmt, idx, value, -1, localControlPlaneTransient)
  }

  static func columnText(_ stmt: OpaquePointer?, _ idx: Int32) -> String {
    guard let cStr = sqlite3_column_text(stmt, idx) else { return "" }
    return String(cString: cStr)
  }

  static func parseJSONObject(_ raw: String) -> [String: Any]? {
    guard let data = raw.data(using: .utf8),
      let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    else { return nil }
    return obj
  }

  static func isTerminalState(_ state: String) -> Bool {
    switch state.lowercased() {
    case "done", "completed", "cancelled", "canceled": return true
    default: return false
    }
  }

  static func semanticState(from rawState: String) -> String {
    switch rawState.lowercased() {
    case "done", "completed": return "completed"
    case "cancelled", "canceled": return "cancelled"
    default: return "open"
    }
  }

  static func isoNow() -> String {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return f.string(from: Date())
  }

  static func readLocalDatabaseHealth(dbPath: String? = nil) -> [String: Any] {
    guard let url = resolveDatabaseURL(overridePath: dbPath) else {
      return ["available": false, "mode": "direct_sqlite"]
    }
    let dbSize = fileSizeBytes(url)
    guard let db = try? openReadOnly(at: url) else {
      return ["available": false, "dbPath": url.path, "databaseBytes": dbSize]
    }
    defer { sqlite3_close(db) }

    let totalReqs = scalarInt(
      db: db,
      sql:
        "SELECT COUNT(*) FROM control_plane_records WHERE namespace = 'requirement' AND scope = 'controller'"
    )
    let placeholders = prunableRuntimeNamespaces.map { "'\($0)'" }.joined(separator: ", ")
    let runtimeHistoryRows = scalarInt(
      db: db,
      sql: "SELECT COUNT(*) FROM control_plane_records WHERE namespace IN (\(placeholders))"
    )
    return [
      "available": true,
      "mode": "direct_sqlite",
      "dbPath": url.path,
      "databaseBytes": dbSize,
      "requirementCount": totalReqs,
      "runtimeHistoryRowCount": runtimeHistoryRows,
    ]
  }

  // MARK: - Private SQLite Helpers

  static func findTerminalRequirementsOlderThan(
    db: OpaquePointer,
    cutoffIso: String
  ) -> [(id: String, archived: Bool)] {
    var stmt: OpaquePointer?
    let sql = """
      SELECT record_key, payload, updated_at
      FROM control_plane_records
      WHERE namespace = 'requirement' AND scope = 'controller'
      """
    guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else { return [] }
    defer { sqlite3_finalize(stmt) }

    var results: [(id: String, archived: Bool)] = []
    while sqlite3_step(stmt) == SQLITE_ROW {
      let key = columnText(stmt, 0)
      let payloadStr = columnText(stmt, 1)
      let rowUpdatedAt = columnText(stmt, 2)
      guard let obj = parseJSONObject(payloadStr) else { continue }
      let rawState = (obj["state"] as? String) ?? "planned"
      guard isTerminalState(rawState) else { continue }
      let ts = (obj["updatedAt"] as? String) ?? rowUpdatedAt
      guard ts <= cutoffIso else { continue }
      let archived = (obj["archivedAt"] as? String)?.isEmpty == false
      let reqId = (obj["requirementId"] as? String) ?? key
      results.append((id: reqId, archived: archived))
    }
    return results
  }

  static func countPrunableRuntimeRows(db: OpaquePointer, cutoffIso: String) -> Int {
    let placeholders = prunableRuntimeNamespaces.map { _ in "?" }.joined(separator: ", ")
    let sql =
      "SELECT COUNT(*) FROM control_plane_records WHERE namespace IN (\(placeholders)) AND updated_at <= ?"
    var stmt: OpaquePointer?
    guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else { return 0 }
    defer { sqlite3_finalize(stmt) }
    for (i, ns) in prunableRuntimeNamespaces.enumerated() {
      bindText(stmt, Int32(i + 1), ns)
    }
    bindText(stmt, Int32(prunableRuntimeNamespaces.count + 1), cutoffIso)
    return sqlite3_step(stmt) == SQLITE_ROW ? Int(sqlite3_column_int64(stmt, 0)) : 0
  }

  static func scalarInt(db: OpaquePointer, sql: String) -> Int {
    var stmt: OpaquePointer?
    guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else { return 0 }
    defer { sqlite3_finalize(stmt) }
    return sqlite3_step(stmt) == SQLITE_ROW ? Int(sqlite3_column_int64(stmt, 0)) : 0
  }

  static func deleteWhere(db: OpaquePointer, sql: String, param: String) -> Int {
    var stmt: OpaquePointer?
    guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else { return 0 }
    defer { sqlite3_finalize(stmt) }
    bindText(stmt, 1, param)
    guard sqlite3_step(stmt) == SQLITE_DONE else { return 0 }
    return Int(sqlite3_changes(db))
  }

  static func appendAuditEvent(
    db: OpaquePointer,
    namespace: String,
    scope: String,
    key: String,
    action: String,
    revision: Int,
    occurredAt: String
  ) {
    var stmt: OpaquePointer?
    let sql = """
      INSERT INTO control_plane_audit (namespace, scope, record_key, action, revision, occurred_at)
      VALUES (?, ?, ?, ?, ?, ?)
      """
    guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else { return }
    defer { sqlite3_finalize(stmt) }
    bindText(stmt, 1, namespace)
    bindText(stmt, 2, scope)
    bindText(stmt, 3, key)
    bindText(stmt, 4, action)
    sqlite3_bind_int64(stmt, 5, Int64(revision))
    bindText(stmt, 6, occurredAt)
    _ = sqlite3_step(stmt)
  }

  static func cutoffIsoString(days: Int) -> String {
    let date = Date().addingTimeInterval(-TimeInterval(days) * 86_400)
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return f.string(from: date)
  }

  static func fileSizeBytes(_ url: URL) -> Int64 {
    let attrs = try? FileManager.default.attributesOfItem(atPath: url.path)
    return (attrs?[.size] as? NSNumber)?.int64Value ?? 0
  }
}
