import Foundation
import SQLite3
import XCTest

@testable import ForgeNative

final class LocalControlPlaneStoreTests: XCTestCase {
  private var tempDir: URL!
  private var dbURL: URL!

  override func setUpWithError() throws {
    tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("forge-local-db-test-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    dbURL = tempDir.appendingPathComponent("control-plane.sqlite")
    try seedTestDatabase(at: dbURL)
  }

  override func tearDownWithError() throws {
    if let tempDir {
      try? FileManager.default.removeItem(at: tempDir)
    }
  }

  private func seedTestDatabase(at url: URL) throws {
    var db: OpaquePointer?
    XCTAssertEqual(sqlite3_open(url.path, &db), SQLITE_OK)
    defer { sqlite3_close(db) }
    let schema = """
      CREATE TABLE control_plane_records (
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
      CREATE TABLE control_plane_audit (
        event_id INTEGER PRIMARY KEY AUTOINCREMENT,
        namespace TEXT NOT NULL,
        scope TEXT NOT NULL,
        record_key TEXT NOT NULL,
        action TEXT NOT NULL,
        revision INTEGER NOT NULL,
        occurred_at TEXT NOT NULL
      );
      """
    XCTAssertEqual(sqlite3_exec(db, schema, nil, nil, nil), SQLITE_OK)

    // Seed 45 requirements: 40 open, 5 done (3 old > 90 days, 2 recent)
    let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
    var stmt: OpaquePointer?
    let insertSQL = """
      INSERT INTO control_plane_records (namespace, scope, record_key, schema_version, revision, payload, created_at, updated_at)
      VALUES (?, ?, ?, 1, 1, ?, ?, ?)
      """
    XCTAssertEqual(sqlite3_prepare_v2(db, insertSQL, -1, &stmt, nil), SQLITE_OK)
    defer { sqlite3_finalize(stmt) }

    func insert(ns: String, scope: String, key: String, payload: [String: Any], updatedAt: String) {
      let data = try! JSONSerialization.data(withJSONObject: payload)
      let json = String(data: data, encoding: .utf8)!
      sqlite3_reset(stmt)
      sqlite3_bind_text(stmt, 1, ns, -1, transient)
      sqlite3_bind_text(stmt, 2, scope, -1, transient)
      sqlite3_bind_text(stmt, 3, key, -1, transient)
      sqlite3_bind_text(stmt, 4, json, -1, transient)
      sqlite3_bind_text(stmt, 5, updatedAt, -1, transient)
      sqlite3_bind_text(stmt, 6, updatedAt, -1, transient)
      XCTAssertEqual(sqlite3_step(stmt), SQLITE_DONE)
    }

    for i in 1...40 {
      let id = String(format: "REQ-OPEN-%02d", i)
      let ts = String(format: "2026-12-16T00:%02d:00.000Z", i % 60)
      insert(
        ns: "requirement", scope: "controller", key: id,
        payload: [
          "requirementId": id, "title": "Open Task \(i)", "state": "planned", "revision": 1,
          "updatedAt": ts,
        ],
        updatedAt: ts
      )
    }
    for i in 1...3 {
      let id = "REQ-OLD-DONE-\(i)"
      let ts = "2026-08-01T00:00:0\(i).000Z"
      insert(
        ns: "requirement", scope: "controller", key: id,
        payload: [
          "requirementId": id, "title": "Old Done \(i)", "state": "done", "revision": 2,
          "updatedAt": ts,
        ],
        updatedAt: ts
      )
    }
    for i in 1...2 {
      let id = "REQ-RECENT-DONE-\(i)"
      let ts = "2026-12-15T12:00:0\(i).000Z"
      insert(
        ns: "requirement", scope: "controller", key: id,
        payload: [
          "requirementId": id, "title": "Recent Done \(i)", "state": "done", "revision": 2,
          "updatedAt": ts,
        ],
        updatedAt: ts
      )
    }
    // Seed 5 old runtime history rows
    for i in 1...5 {
      insert(
        ns: "process_handle_index", scope: "controller", key: "proc-\(i)",
        payload: ["id": "proc-\(i)"],
        updatedAt: "2026-08-01T00:00:00.000Z"
      )
    }
  }

  func testEndedFilterRunsBeforePagination() throws {
    let key = TaskWorkspaceFilter.ended.rawValue
    func page(_ offset: Int, limit: Int) throws -> [String: Any] {
      try XCTUnwrap(
        LocalControlPlaneStore.readGlobalRequirements(
          ["statusFilter": key, "offset": offset, "limit": limit], dbPath: dbURL.path))
    }

    let first = try page(0, limit: 30)
    let rows = try XCTUnwrap(first["requirements"] as? [[String: Any]])
    XCTAssertEqual(rows.count, 5)
    XCTAssertTrue(rows.allSatisfy { $0["state"] as? String == "completed" })
    XCTAssertEqual(first["totalCount"] as? Int, 5)
    XCTAssertEqual((first["statusCounts"] as? [String: Int])?[key], 5)
    XCTAssertEqual(first["hasMore"] as? Bool, false)

    let partial = try page(0, limit: 3)
    let last = try page(XCTUnwrap(partial["nextOffset"] as? Int), limit: 3)
    XCTAssertEqual((last["requirements"] as? [[String: Any]])?.count, 2)
    XCTAssertEqual(last["totalCount"] as? Int, 5)
    XCTAssertEqual(last["hasMore"] as? Bool, false)
  }

  func testDirectSQLitePaginationAndLifecycle() throws {
    // Page 1: 30 of 45
    let page1 = try XCTUnwrap(
      LocalControlPlaneStore.readGlobalRequirements(["limit": 30, "offset": 0], dbPath: dbURL.path)
    )
    let rows1 = try XCTUnwrap(page1["requirements"] as? [[String: Any]])
    XCTAssertEqual(rows1.count, 30)
    XCTAssertEqual(page1["totalCount"] as? Int, 45)
    XCTAssertEqual(page1["hasMore"] as? Bool, true)
    XCTAssertEqual(page1["nextOffset"] as? Int, 30)

    // Page 2: remaining 15
    let page2 = try XCTUnwrap(
      LocalControlPlaneStore.readGlobalRequirements(
        ["limit": 30, "offset": 30], dbPath: dbURL.path)
    )
    let rows2 = try XCTUnwrap(page2["requirements"] as? [[String: Any]])
    XCTAssertEqual(rows2.count, 15)
    XCTAssertEqual(page2["hasMore"] as? Bool, false)

    // Active requirement cannot be archived
    XCTAssertThrowsError(
      try LocalControlPlaneStore.setRequirementArchived(
        requirementId: "REQ-OPEN-01", archived: true, dbPath: dbURL.path
      )
    )

    // Completed requirement can be archived, filtered under archivedOnly, and unarchived
    let archRes = try LocalControlPlaneStore.setRequirementArchived(
      requirementId: "REQ-RECENT-DONE-1", archived: true, reason: "Done", dbPath: dbURL.path
    )
    XCTAssertEqual(archRes["archived"] as? Bool, true)

    let activePage = try XCTUnwrap(
      LocalControlPlaneStore.readGlobalRequirements(["limit": 30, "offset": 0], dbPath: dbURL.path)
    )
    XCTAssertEqual(activePage["totalCount"] as? Int, 44)
    XCTAssertEqual(activePage["archivedCount"] as? Int, 1)

    let archivedPage = try XCTUnwrap(
      LocalControlPlaneStore.readGlobalRequirements(
        ["limit": 30, "offset": 0, "statusFilter": "archived", "archivedOnly": true],
        dbPath: dbURL.path
      )
    )
    XCTAssertEqual(archivedPage["totalCount"] as? Int, 1)

    _ = try LocalControlPlaneStore.setRequirementArchived(
      requirementId: "REQ-RECENT-DONE-1", archived: false, dbPath: dbURL.path
    )

    // One-click history cleanup preview & apply (older than 30 days)
    let preview = try LocalControlPlaneStore.previewHistoryCleanup(
      olderThanDays: 30, dbPath: dbURL.path)
    XCTAssertEqual(preview["matchedRequirements"] as? Int, 3)
    XCTAssertEqual(preview["matchedRuntimeRows"] as? Int, 5)

    let applied = try LocalControlPlaneStore.applyHistoryCleanup(
      olderThanDays: 30,
      requirementAction: "delete",
      pruneRuntimeHistory: true,
      vacuumDatabase: true,
      dbPath: dbURL.path
    )
    XCTAssertEqual(applied["affectedRequirements"] as? Int, 3)
    XCTAssertEqual(applied["deletedRuntimeRows"] as? Int, 5)

    let afterCleanup = try XCTUnwrap(
      LocalControlPlaneStore.readGlobalRequirements(["limit": 30, "offset": 0], dbPath: dbURL.path)
    )
    XCTAssertEqual(afterCleanup["totalCount"] as? Int, 42)
  }

  func testNeedsAttentionTasksSurfaceOnFirstPageAheadOfNewerIdleTasks() throws {
    var db: OpaquePointer?
    XCTAssertEqual(sqlite3_open(dbURL.path, &db), SQLITE_OK)
    defer { sqlite3_close(db) }
    let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
    var stmt: OpaquePointer?
    let insertSQL = """
      INSERT INTO control_plane_records (namespace, scope, record_key, schema_version, revision, payload, created_at, updated_at)
      VALUES ('requirement', 'controller', ?, 1, 1, ?, ?, ?)
      """
    XCTAssertEqual(sqlite3_prepare_v2(db, insertSQL, -1, &stmt, nil), SQLITE_OK)
    defer { sqlite3_finalize(stmt) }
    let olderTs = "2026-12-10T00:00:00.000Z"
    let payload: [String: Any] = [
      "requirementId": "REQ-WAIT-USER-OLD",
      "title": "Older Needs Decision Task",
      "state": "waiting_for_user",
      "revision": 1,
      "updatedAt": olderTs,
    ]
    let json = String(data: try JSONSerialization.data(withJSONObject: payload), encoding: .utf8)!
    sqlite3_bind_text(stmt, 1, "REQ-WAIT-USER-OLD", -1, transient)
    sqlite3_bind_text(stmt, 2, json, -1, transient)
    sqlite3_bind_text(stmt, 3, olderTs, -1, transient)
    sqlite3_bind_text(stmt, 4, olderTs, -1, transient)
    XCTAssertEqual(sqlite3_step(stmt), SQLITE_DONE)

    let page1 = try XCTUnwrap(
      LocalControlPlaneStore.readGlobalRequirements(["limit": 30, "offset": 0], dbPath: dbURL.path)
    )
    let rows1 = try XCTUnwrap(page1["requirements"] as? [[String: Any]])
    XCTAssertEqual(rows1.count, 30)
    XCTAssertEqual(rows1.first?["requirementId"] as? String, "REQ-WAIT-USER-OLD")
  }

  func testWriteJSONObjectAtomicCreatesParentDirectoryAndRejectsInvalidJSON() throws {
    let nestedURL = tempDir
      .appendingPathComponent("nested/extensions")
      .appendingPathComponent("registry.json")
    try LocalControlPlaneStore.writeJSONObjectAtomic(["schemaVersion": 1, "entries": []], to: nestedURL)
    let data = try Data(contentsOf: nestedURL)
    let decoded = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    XCTAssertEqual(decoded["schemaVersion"] as? Int, 1)

    XCTAssertThrowsError(
      try LocalControlPlaneStore.writeJSONObjectAtomic(["bad": Date()], to: nestedURL)
    )
  }

  func testSetExtensionEnabledSyncsManifestAndRollsBackOnManifestWriteFailure() throws {
    let fm = FileManager.default
    let extRoot = tempDir.appendingPathComponent("extensions")
    let componentDir = extRoot.appendingPathComponent("components/demo")
    try fm.createDirectory(at: componentDir, withIntermediateDirectories: true)

    let registryURL = extRoot.appendingPathComponent("registry.json")
    let manifestURL = componentDir.appendingPathComponent("manifest.json")

    try LocalControlPlaneStore.writeJSONObjectAtomic(
      [
        "schemaVersion": 1,
        "entries": [["kind": "component", "id": "demo", "enabled": true]],
      ],
      to: registryURL
    )
    try LocalControlPlaneStore.writeJSONObjectAtomic(
      ["id": "demo", "kind": "component", "enabled": true],
      to: manifestURL
    )

    let updated = try XCTUnwrap(
      LocalControlPlaneStore.setExtensionEnabled(
        kind: "component", id: "demo", enabled: false, overrideRoot: extRoot
      )
    )
    XCTAssertEqual(updated["ok"] as? Bool, true)
    XCTAssertEqual(updated["enabled"] as? Bool, false)

    let regAfter = try XCTUnwrap(
      JSONSerialization.jsonObject(with: try Data(contentsOf: registryURL)) as? [String: Any]
    )
    let entriesAfter = try XCTUnwrap(regAfter["entries"] as? [[String: Any]])
    XCTAssertEqual(entriesAfter.first?["enabled"] as? Bool, false)

    let manAfter = try XCTUnwrap(
      JSONSerialization.jsonObject(with: try Data(contentsOf: manifestURL)) as? [String: Any]
    )
    XCTAssertEqual(manAfter["enabled"] as? Bool, false)

    // Make componentDir read-only so atomic manifest write fails; verify error propagates and registry rolls back
    try fm.setAttributes([.posixPermissions: 0o555], ofItemAtPath: componentDir.path)
    defer {
      try? fm.setAttributes([.posixPermissions: 0o755], ofItemAtPath: componentDir.path)
    }

    if geteuid() != 0 {
      XCTAssertThrowsError(
        try LocalControlPlaneStore.setExtensionEnabled(
          kind: "component", id: "demo", enabled: true, overrideRoot: extRoot
        )
      )
      let regRolledBack = try XCTUnwrap(
        JSONSerialization.jsonObject(with: try Data(contentsOf: registryURL)) as? [String: Any]
      )
      let entriesRolledBack = try XCTUnwrap(regRolledBack["entries"] as? [[String: Any]])
      XCTAssertEqual(entriesRolledBack.first?["enabled"] as? Bool, false)
    }
  }

  func testReadExtensionCatalogIncludesExternalMcpServersFromDisk() throws {
    let fm = FileManager.default
    let extRoot = tempDir.appendingPathComponent("extensions-mcp")
    try fm.createDirectory(at: extRoot, withIntermediateDirectories: true)

    try LocalControlPlaneStore.writeJSONObjectAtomic(
      ["schemaVersion": 1, "entries": []],
      to: extRoot.appendingPathComponent("registry.json")
    )
    try LocalControlPlaneStore.writeJSONObjectAtomic(
      [
        "schemaVersion": 1,
        "servers": [
          [
            "id": "linear-mcp",
            "title": "Linear",
            "enabled": true,
            "transport": "http",
            "url": "https://mcp.linear.app/mcp",
          ]
        ],
      ],
      to: extRoot.appendingPathComponent("mcp-servers.json")
    )

    let catalog = try XCTUnwrap(LocalControlPlaneStore.readExtensionCatalog(overrideRoot: extRoot))
    let servers = try XCTUnwrap(catalog["externalMcpServers"] as? [[String: Any]])
    XCTAssertEqual(servers.count, 1)
    XCTAssertEqual(servers.first?["id"] as? String, "linear-mcp")
    XCTAssertEqual(servers.first?["transport"] as? String, "http")
    XCTAssertEqual(servers.first?["url"] as? String, "https://mcp.linear.app/mcp")
  }
}
