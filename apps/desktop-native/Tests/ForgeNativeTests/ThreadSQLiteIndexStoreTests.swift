import XCTest

@testable import ForgeNative

final class ThreadSQLiteIndexStoreTests: XCTestCase {
  func testPersistSnapshotMirrorsToSQLiteAndSupportsFTSSearchAndDelete() async throws {
    let tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("forge-sqlite-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }

    let storeURL = tempDir.appendingPathComponent("conversations.json")
    await ThreadPersistenceActor.shared.resetSequence(for: storeURL)

    let t1 = ChatThread(
      id: "thread-alpha",
      title: "Architecture Audit",
      messages: [
        ChatMessage(id: "m1", role: "user", text: "Check SQLite FTS5 indexing performance"),
        ChatMessage(
          id: "m2", role: "assistant", text: "WAL mode enabled with unicode61 tokenizer."),
      ],
      updatedAt: Date()
    )
    let t2 = ChatThread(
      id: "thread-beta",
      title: "Bridge Pool",
      messages: [
        ChatMessage(id: "m3", role: "user", text: "Verify MCP session pooling and TTL")
      ],
      updatedAt: Date()
    )

    let snap1 = ThreadStorageEngine.makeSnapshot(
      threads: [t1, t2],
      dirtyThreadIds: ["thread-alpha", "thread-beta"],
      deletedThreadIds: [],
      selectedThreadId: t1.id,
      selectedProjectId: nil,
      repoId: nil,
      checkoutId: nil,
      sequence: 1,
      to: storeURL
    )
    try await ThreadPersistenceActor.shared.persistSnapshot(snap1)

    let sqliteFile = ThreadSQLiteIndexStore.sqliteURL(for: storeURL)
    XCTAssertTrue(FileManager.default.fileExists(atPath: sqliteFile.path))

    let hits = ThreadSQLiteIndexStore.searchMessages(query: "unicode61", storeURL: storeURL)
    XCTAssertEqual(hits.count, 1)
    XCTAssertEqual(hits.first?.threadId, "thread-alpha")
    XCTAssertEqual(hits.first?.messageId, "m2")

    // Delete thread-alpha and verify it is removed from FTS5 index
    let snap2 = ThreadStorageEngine.makeSnapshot(
      threads: [t2],
      dirtyThreadIds: [],
      deletedThreadIds: ["thread-alpha"],
      selectedThreadId: t2.id,
      selectedProjectId: nil,
      repoId: nil,
      checkoutId: nil,
      sequence: 2,
      to: storeURL
    )
    try await ThreadPersistenceActor.shared.persistSnapshot(snap2)

    let afterDeleteHits = ThreadSQLiteIndexStore.searchMessages(
      query: "unicode61", storeURL: storeURL)
    XCTAssertTrue(afterDeleteHits.isEmpty)

    let remainingHits = ThreadSQLiteIndexStore.searchMessages(query: "pooling", storeURL: storeURL)
    XCTAssertEqual(remainingHits.first?.threadId, "thread-beta")

    // LIKE fallback escapes `%` and `_` wildcards and matches 0-message thread titles.
    let emptyThread = ChatThread(
      id: "thread-empty-title",
      title: "100%_Exact_Title",
      messages: [],
      updatedAt: Date()
    )
    let snap3 = ThreadStorageEngine.makeSnapshot(
      threads: [t2, emptyThread],
      dirtyThreadIds: [],
      deletedThreadIds: [],
      selectedThreadId: t2.id,
      selectedProjectId: nil,
      repoId: nil,
      checkoutId: nil,
      sequence: 3,
      to: storeURL
    )
    try await ThreadPersistenceActor.shared.persistSnapshot(snap3)

    let wildcardOnlyHits = ThreadSQLiteIndexStore.searchMessages(query: "%_%", storeURL: storeURL)
    XCTAssertTrue(wildcardOnlyHits.isEmpty)

    let titleHits = ThreadSQLiteIndexStore.searchMessages(query: "100%_Exact", storeURL: storeURL)
    XCTAssertEqual(titleHits.first?.threadId, "thread-empty-title")
    XCTAssertNil(titleHits.first?.messageId)
  }
}
