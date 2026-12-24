import Foundation
import SQLite3
import XCTest

@testable import ForgeNative

/// Regression & dekernelization contract tests for `LocalControlPlaneStore` error paths.
/// Covers real SQLite error throws (`LOCAL_SQLITE_*`, `REQUIREMENT_*`) and verifies
/// `ForgeBridgeErrorLocalizer.contextualNotice` hides raw internal codes in both locales
/// while preserving them in `diagnosticDetail`.
final class LocalControlPlaneErrorDekernelizationTests: XCTestCase {
  private var tempDir: URL!
  private var dbURL: URL!

  override func setUpWithError() throws {
    tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("forge-local-err-test-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    dbURL = tempDir.appendingPathComponent("control-plane.sqlite")
    try seedMinimalDatabase(at: dbURL)
  }

  override func tearDownWithError() throws {
    if let tempDir {
      try? FileManager.default.removeItem(at: tempDir)
    }
  }

  private func seedMinimalDatabase(at url: URL) throws {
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

    let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
    var stmt: OpaquePointer?
    let insertSQL = """
      INSERT INTO control_plane_records (namespace, scope, record_key, schema_version, revision, payload, created_at, updated_at)
      VALUES (?, ?, ?, 1, 1, ?, ?, ?)
      """
    XCTAssertEqual(sqlite3_prepare_v2(db, insertSQL, -1, &stmt, nil), SQLITE_OK)
    defer { sqlite3_finalize(stmt) }

    func insert(key: String, json: String) {
      sqlite3_reset(stmt)
      sqlite3_bind_text(stmt, 1, "requirement", -1, transient)
      sqlite3_bind_text(stmt, 2, "controller", -1, transient)
      sqlite3_bind_text(stmt, 3, key, -1, transient)
      sqlite3_bind_text(stmt, 4, json, -1, transient)
      sqlite3_bind_text(stmt, 5, "2026-12-20T00:00:00.000Z", -1, transient)
      sqlite3_bind_text(stmt, 6, "2026-12-20T00:00:00.000Z", -1, transient)
      XCTAssertEqual(sqlite3_step(stmt), SQLITE_DONE)
    }

    insert(
      key: "REQ-ACTIVE-01",
      json: #"{"requirementId":"REQ-ACTIVE-01","title":"Open","state":"in_progress","revision":1}"#
    )
    insert(
      key: "REQ-CORRUPT-01",
      json: "{not valid json"
    )
  }

  private func assertDekernelized(
    _ error: Error,
    expectedRawPrefix: String,
    forbiddenTokens: [String],
    file: StaticString = #filePath,
    line: UInt = #line
  ) {
    let raw = error.localizedDescription
    XCTAssertTrue(
      raw.hasPrefix(expectedRawPrefix),
      "Expected error starting with '\(expectedRawPrefix)', got '\(raw)'",
      file: file, line: line
    )
    for language in [ForgeAppLanguage.en, ForgeAppLanguage.zhHans] {
      let notice = ForgeBridgeErrorLocalizer.contextualNotice(
        raw,
        fallbackKey: "bridge.error.generic",
        language: language
      )
      XCTAssertEqual(
        notice.message,
        L10n.t("bridge.error.generic", language: language),
        "Unexpected primary copy for '\(raw)' in \(language)",
        file: file, line: line
      )
      XCTAssertEqual(notice.diagnosticDetail, raw, file: file, line: line)
      for token in forbiddenTokens {
        XCTAssertFalse(
          notice.message.contains(token),
          "Primary copy leaked '\(token)' in \(language): \(notice.message)",
          file: file, line: line
        )
      }
    }
  }

  func testOpenReadOnlyMissingFileErrorIsDekernelizedByContextualNotice() {
    let missing = tempDir.appendingPathComponent("does-not-exist.sqlite")
    XCTAssertThrowsError(try LocalControlPlaneStore.openReadOnly(at: missing)) { error in
      assertDekernelized(
        error,
        expectedRawPrefix: "LOCAL_SQLITE_OPEN_FAILED:",
        forbiddenTokens: ["LOCAL_SQLITE_", "SQLITE_OPEN", missing.path]
      )
    }
  }

  func testArchiveMissingRequirementErrorHidesRequirementIdAndCode() {
    XCTAssertThrowsError(
      try LocalControlPlaneStore.setRequirementArchived(
        requirementId: "REQ-MISSING-INTERNAL-42",
        archived: true,
        dbPath: dbURL.path
      )
    ) { error in
      assertDekernelized(
        error,
        expectedRawPrefix: "REQUIREMENT_NOT_FOUND:",
        forbiddenTokens: ["REQUIREMENT_NOT_FOUND", "REQ-MISSING-INTERNAL-42"]
      )
    }
  }

  func testArchiveNonTerminalRequirementErrorIsDekernelizedByContextualNotice() {
    XCTAssertThrowsError(
      try LocalControlPlaneStore.setRequirementArchived(
        requirementId: "REQ-ACTIVE-01",
        archived: true,
        dbPath: dbURL.path
      )
    ) { error in
      assertDekernelized(
        error,
        expectedRawPrefix: "REQUIREMENT_ARCHIVE_REQUIRES_TERMINAL_STATE:",
        forbiddenTokens: ["REQUIREMENT_ARCHIVE_REQUIRES_TERMINAL_STATE", "in_progress"]
      )
    }
  }

  func testDeleteNonTerminalRequirementErrorIsDekernelizedByContextualNotice() {
    XCTAssertThrowsError(
      try LocalControlPlaneStore.deleteRequirement(
        requirementId: "REQ-ACTIVE-01",
        dbPath: dbURL.path
      )
    ) { error in
      assertDekernelized(
        error,
        expectedRawPrefix: "REQUIREMENT_DELETE_REQUIRES_TERMINAL_STATE:",
        forbiddenTokens: ["REQUIREMENT_DELETE_REQUIRES_TERMINAL_STATE", "in_progress"]
      )
    }
  }

  func testArchiveCorruptPayloadErrorIsDekernelizedByContextualNotice() {
    XCTAssertThrowsError(
      try LocalControlPlaneStore.setRequirementArchived(
        requirementId: "REQ-CORRUPT-01",
        archived: true,
        dbPath: dbURL.path
      )
    ) { error in
      assertDekernelized(
        error,
        expectedRawPrefix: "LOCAL_SQLITE_CORRUPT_PAYLOAD",
        forbiddenTokens: ["LOCAL_SQLITE_", "CORRUPT_PAYLOAD"]
      )
    }
  }

  func testContextualNoticeDekernelizesExtendedSystemTokensAndPresentableNoticePreservesWordBoundary() {
    let genericEn = L10n.t("bridge.error.generic", language: .en)
    let genericZh = L10n.t("bridge.error.generic", language: .zhHans)
    for raw in [
      "write EPIPE broken pipe",
      "connect ENETUNREACH 192.0.2.1",
      "socket ECONNABORTED during local query",
      "resource temporarily unavailable (EWOULDBLOCK)",
      "bind EADDRNOTAVAIL 127.0.0.1:4318",
      "Error Domain=NSOSStatusErrorDomain Code=-50",
      "kCFErrorDomainCFNetwork error -1001",
      "WKErrorDomain error 102",
    ] {
      let en = ForgeBridgeErrorLocalizer.contextualNotice(raw, fallbackKey: "bridge.error.generic", language: .en)
      let zh = ForgeBridgeErrorLocalizer.contextualNotice(raw, fallbackKey: "bridge.error.generic", language: .zhHans)
      XCTAssertEqual(en.message, genericEn, "en leaked \(raw): \(en.message)")
      XCTAssertEqual(en.diagnosticDetail, raw)
      XCTAssertEqual(zh.message, genericZh, "zh leaked \(raw): \(zh.message)")
      XCTAssertEqual(zh.diagnosticDetail, raw)
    }

    let boundary = "PREPIPE check completed."
    let contextual = ForgeBridgeErrorLocalizer.contextualNotice(
      boundary,
      fallbackKey: "bridge.error.generic",
      language: .en
    )
    XCTAssertEqual(contextual.message, genericEn)
    XCTAssertEqual(contextual.diagnosticDetail, boundary)

    let presentable = ForgeBridgeErrorLocalizer.presentableNotice(boundary, language: .en)
    XCTAssertEqual(presentable.message, boundary)
    XCTAssertNil(presentable.diagnosticDetail)
  }
}
