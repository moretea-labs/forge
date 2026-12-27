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

  @MainActor
  func testPersistNeverWipesUnloadedThreadHistoryOnDiskOrSQLite() async throws {
    let dir = FileManager.default.temporaryDirectory
      .appendingPathComponent("forge-thread-unloaded-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }

    let storeURL = dir.appendingPathComponent("conversations.json")
    await ThreadPersistenceActor.shared.resetSequence(for: storeURL)

    let model = NativeWorkspace(store: storeURL)
    let firstId = try XCTUnwrap(model.selectedThreadId)
    if let idx = model.threads.firstIndex(where: { $0.id == firstId }) {
      model.threads[idx].title = "Alpha Conversation"
      model.threads[idx].messages = [
        ChatMessage(role: "user", text: "PreserveAlphaKeyword one"),
        ChatMessage(role: "assistant", text: "PreserveAlphaKeyword two"),
      ]
      model.dirtyThreadIds.insert(firstId)
    }
    model.newThread()
    let secondId = try XCTUnwrap(model.selectedThreadId)
    if let idx = model.threads.firstIndex(where: { $0.id == secondId }) {
      model.threads[idx].title = "Beta Conversation"
      model.threads[idx].messages = [ChatMessage(role: "user", text: "Beta initial")]
      model.dirtyThreadIds.insert(secondId)
    }
    let initialOk = await model.persistDurable()
    XCTAssertTrue(initialOk)

    // Reopen: firstId is unloaded stub (messages == [], cachedMessageCount == 2).
    let reopened = NativeWorkspace(store: storeURL)
    let stubFirst = try XCTUnwrap(reopened.threads.first(where: { $0.id == firstId }))
    XCTAssertEqual(stubFirst.messages.count, 0)
    XCTAssertEqual(stubFirst.cachedMessageCount, 2)

    // Rename & pin unloaded thread and mutate selected thread, then persist.
    reopened.renameThread(firstId, to: "Alpha Renamed")
    reopened.togglePinThread(firstId)
    if let idx = reopened.threads.firstIndex(where: { $0.id == secondId }) {
      reopened.threads[idx].messages.append(ChatMessage(role: "assistant", text: "Beta reply"))
      reopened.dirtyThreadIds.insert(secondId)
    }
    let secondOk = await reopened.persistDurable()
    XCTAssertTrue(secondOk)

    // Reopen again and verify unloaded thread history + SQLite FTS are intact.
    let verified = NativeWorkspace(store: storeURL)
    verified.selectThread(firstId)
    let loadedFirst = try XCTUnwrap(verified.threads.first(where: { $0.id == firstId }))
    XCTAssertEqual(loadedFirst.title, "Alpha Renamed")
    XCTAssertEqual(loadedFirst.messages.count, 2)
    XCTAssertEqual(loadedFirst.messages.first?.text, "PreserveAlphaKeyword one")
    let hits = verified.searchConversationHistory("PreserveAlphaKeyword")
    XCTAssertFalse(hits.isEmpty)
  }

  @MainActor
  func testDuplicateThreadRegeneratesMessageIdsAndPreservesOriginalSQLiteIndex() async throws {
    let dir = FileManager.default.temporaryDirectory
      .appendingPathComponent("forge-thread-dup-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }

    let storeURL = dir.appendingPathComponent("conversations.json")
    await ThreadPersistenceActor.shared.resetSequence(for: storeURL)

    let model = NativeWorkspace(store: storeURL)
    let origId = try XCTUnwrap(model.selectedThreadId)
    if let idx = model.threads.firstIndex(where: { $0.id == origId }) {
      model.threads[idx].title = "Original Thread"
      model.threads[idx].messages = [
        ChatMessage(role: "user", text: "UniqueDuplicateSafetyToken")
      ]
      model.dirtyThreadIds.insert(origId)
    }
    _ = await model.persistDurable()

    let copyId = try XCTUnwrap(model.duplicateThread(origId))
    await model.flushPersistence()

    let origMsgId = model.threads.first(where: { $0.id == origId })?.messages.first?.id
    let copyMsgId = model.threads.first(where: { $0.id == copyId })?.messages.first?.id
    XCTAssertNotNil(origMsgId)
    XCTAssertNotNil(copyMsgId)
    XCTAssertNotEqual(origMsgId, copyMsgId)

    // Deleting the duplicate must never delete the original thread's SQLite rows.
    model.deleteThread(copyId)
    await model.flushPersistence()

    let hits = model.searchConversationHistory("UniqueDuplicateSafetyToken")
    XCTAssertEqual(hits.count, 1)
    XCTAssertEqual(hits.first?.threadId, origId)
  }

  func testExtensionCatalogLoadDistinguishesMissingFromCorruptAndSurfacesPersistErrors() async throws {
    let dir = FileManager.default.temporaryDirectory
      .appendingPathComponent("forge-ext-catalog-err-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }

    let cacheURL = dir.appendingPathComponent("nested/extension-catalog-cache.json")
    XCTAssertNil(try ThreadStorageEngine.loadExtensionCatalogOrThrow(from: cacheURL))

    let snapshot = ExtensionCatalogDiskSnapshot(entries: [], components: [], subsystems: [])
    await ThreadPersistenceActor.shared.persistExtensionCatalog(snapshot, to: cacheURL)
    let clearedError = await ThreadPersistenceActor.shared.lastExtensionCatalogPersistError
    XCTAssertNil(clearedError)
    let loaded = try XCTUnwrap(try ThreadStorageEngine.loadExtensionCatalogOrThrow(from: cacheURL))
    XCTAssertEqual(loaded.entries.count, 0)

    try Data("not valid json".utf8).write(to: cacheURL, options: .atomic)
    XCTAssertThrowsError(try ThreadStorageEngine.loadExtensionCatalogOrThrow(from: cacheURL))
    XCTAssertNil(ThreadStorageEngine.loadExtensionCatalog(from: cacheURL))

    let directoryTarget = dir.appendingPathComponent("occupied-dir", isDirectory: true)
    try FileManager.default.createDirectory(at: directoryTarget, withIntermediateDirectories: true)
    XCTAssertThrowsError(try ThreadPersistenceActor.writeExtensionCatalog(snapshot, to: directoryTarget))
    await ThreadPersistenceActor.shared.persistExtensionCatalog(snapshot, to: directoryTarget)
    let persistedError = await ThreadPersistenceActor.shared.lastExtensionCatalogPersistError
    XCTAssertNotNil(persistedError)
  }

  func testLoadMessagesOrThrowDistinguishesMissingFromCorruptPayload() throws {
    let dir = FileManager.default.temporaryDirectory
      .appendingPathComponent("forge-thread-msg-err-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }

    let storeURL = dir.appendingPathComponent("conversations.json")
    let threadId = "thread-corrupt-test"
    XCTAssertNil(try ThreadStorageEngine.loadMessagesOrThrow(threadId: threadId, storeURL: storeURL))

    let threadsDir = ThreadStorageEngine.threadsDirectory(for: storeURL)
    try FileManager.default.createDirectory(at: threadsDir, withIntermediateDirectories: true)
    let payloadURL = ThreadStorageEngine.threadFileURL(id: threadId, storeURL: storeURL)
    let record = ThreadPayloadRecord(
      threadId: threadId,
      messages: [ChatMessage(role: "user", text: "Valid payload")]
    )
    try JSONEncoder().encode(record).write(to: payloadURL, options: .atomic)
    let messages = try XCTUnwrap(
      try ThreadStorageEngine.loadMessagesOrThrow(threadId: threadId, storeURL: storeURL)
    )
    XCTAssertEqual(messages.count, 1)
    XCTAssertEqual(messages.first?.text, "Valid payload")

    try Data("{corrupt".utf8).write(to: payloadURL, options: .atomic)
    XCTAssertThrowsError(
      try ThreadStorageEngine.loadMessagesOrThrow(threadId: threadId, storeURL: storeURL)
    )
    XCTAssertNil(ThreadStorageEngine.loadMessages(threadId: threadId, storeURL: storeURL))
  }
}
