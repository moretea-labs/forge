import XCTest

@testable import ForgeNative

final class ThreadStorageEngineTests: XCTestCase {
  @MainActor
  func testIndexedStorageLazilyLoadsSelectedThreadOnly() async throws {
    let dir = FileManager.default.temporaryDirectory
      .appendingPathComponent("forge-thread-storage-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }

    let storeURL = dir.appendingPathComponent("conversations.json")
    let model = NativeWorkspace(store: storeURL)
    let firstId = try XCTUnwrap(model.selectedThreadId)
    if let idx = model.threads.firstIndex(where: { $0.id == firstId }) {
      model.threads[idx].title = "First Thread"
      model.threads[idx].messages = [
        ChatMessage(role: "user", text: "Hello first"),
        ChatMessage(role: "assistant", text: "Reply first"),
      ]
    }

    model.newThread()
    let secondId = try XCTUnwrap(model.selectedThreadId)
    if let idx = model.threads.firstIndex(where: { $0.id == secondId }) {
      model.threads[idx].title = "Second Thread"
      model.threads[idx].messages = [
        ChatMessage(role: "user", text: "Hello second")
      ]
    }
    let persisted = await model.persistDurable()
    XCTAssertTrue(persisted)

    // Reopen: only selectedThreadId (secondId) should have messages loaded eagerly.
    let restored = NativeWorkspace(store: storeURL)
    XCTAssertEqual(restored.selectedThreadId, secondId)
    let restoredSecond = try XCTUnwrap(restored.threads.first(where: { $0.id == secondId }))
    let restoredFirst = try XCTUnwrap(restored.threads.first(where: { $0.id == firstId }))
    XCTAssertEqual(restoredSecond.messages.count, 1)
    XCTAssertEqual(restoredFirst.messages.count, 0)
    XCTAssertEqual(restoredFirst.cachedMessageCount, 2)
    XCTAssertTrue(restoredFirst.hasMessages)

    // Selecting first thread lazily loads its messages from disk.
    restored.selectThread(firstId)
    let lazyFirst = try XCTUnwrap(restored.threads.first(where: { $0.id == firstId }))
    XCTAssertEqual(lazyFirst.messages.count, 2)
    XCTAssertEqual(lazyFirst.messages.first?.text, "Hello first")

    // Deleting a thread cleans up its per-thread payload file once flushed.
    restored.deleteThread(secondId)
    await restored.flushPersistence()
    let deletedFile = ThreadStorageEngine.threadFileURL(id: secondId, storeURL: storeURL)
    XCTAssertFalse(FileManager.default.fileExists(atPath: deletedFile.path))
  }

  @MainActor
  func testLegacyV1MonolithicStoreMigratesToIndexedStorage() async throws {
    let dir = FileManager.default.temporaryDirectory
      .appendingPathComponent("forge-thread-migrate-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }

    let storeURL = dir.appendingPathComponent("conversations.json")
    var t1 = ChatThread(title: "Legacy 1")
    t1.messages = [ChatMessage(role: "user", text: "Legacy msg 1")]
    var t2 = ChatThread(title: "Legacy 2")
    t2.messages = [ChatMessage(role: "user", text: "Legacy msg 2")]
    let legacySnapshot = NativeWorkspaceStore(
      threads: [t1, t2],
      selectedThreadId: t1.id,
      selectedProjectId: nil,
      repoId: nil,
      checkoutId: nil
    )
    try JSONEncoder().encode(legacySnapshot).write(to: storeURL, options: .atomic)

    let restored = NativeWorkspace(store: storeURL)
    await restored.flushPersistence()
    XCTAssertEqual(restored.threads.count, 2)
    let indexData = try Data(contentsOf: storeURL)
    let v2Index = try JSONDecoder().decode(ThreadStorageIndex.self, from: indexData)
    XCTAssertEqual(v2Index.schemaVersion, ThreadStorageIndex.currentSchemaVersion)
    XCTAssertEqual(v2Index.entries.count, 2)
    XCTAssertTrue(
      FileManager.default.fileExists(
        atPath: ThreadStorageEngine.threadFileURL(id: t2.id, storeURL: storeURL).path
      )
    )
  }

  @MainActor
  func testSerializedPersistenceActorDiscardsStaleOutOfOrderDraftSnapshots() async throws {
    let dir = FileManager.default.temporaryDirectory
      .appendingPathComponent("forge-thread-race-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }

    let storeURL = dir.appendingPathComponent("conversations.json")
    let model = NativeWorkspace(store: storeURL)
    let threadId = try XCTUnwrap(model.selectedThreadId)

    // Snapshot 1: stale draft before message commit
    model.draft = "旧草稿内容"
    let staleDraftSnapshot = model.makePersistenceSnapshot(includeDirtyMessages: false)

    // Snapshot 2: newer message commit with cleared draft
    if let idx = model.threads.firstIndex(where: { $0.id == threadId }) {
      model.threads[idx].title = "已发送会话"
      model.threads[idx].messages.append(ChatMessage(role: "user", text: "最新发送的消息"))
      model.dirtyThreadIds.insert(threadId)
    }
    model.draft = ""
    let newerCommitSnapshot = model.makePersistenceSnapshot(includeDirtyMessages: true)
    XCTAssertGreaterThan(newerCommitSnapshot.sequence, staleDraftSnapshot.sequence)

    // Apply newer commit first, then replay stale draft out of order
    try await ThreadPersistenceActor.shared.persistSnapshot(newerCommitSnapshot)
    try await ThreadPersistenceActor.shared.persistSnapshot(staleDraftSnapshot)

    // Disk must preserve the newer commit and never regress to the stale draft
    let reopened = NativeWorkspace(store: storeURL)
    let restoredThread = try XCTUnwrap(reopened.threads.first(where: { $0.id == threadId }))
    XCTAssertEqual(restoredThread.title, "已发送会话")
    XCTAssertEqual(restoredThread.messages.last?.text, "最新发送的消息")
    XCTAssertNil(restoredThread.pendingDraft)
  }
}
