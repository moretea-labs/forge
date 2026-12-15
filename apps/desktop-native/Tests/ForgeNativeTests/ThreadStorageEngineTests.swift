import XCTest

@testable import ForgeNative

final class ThreadStorageEngineTests: XCTestCase {
  @MainActor
  func testIndexedStorageLazilyLoadsSelectedThreadOnly() throws {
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
    XCTAssertTrue(model.persist())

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

    // Deleting a thread cleans up its per-thread payload file.
    restored.deleteThread(secondId)
    let deletedFile = ThreadStorageEngine.threadFileURL(id: secondId, storeURL: storeURL)
    XCTAssertFalse(FileManager.default.fileExists(atPath: deletedFile.path))
  }

  @MainActor
  func testLegacyV1MonolithicStoreMigratesToIndexedStorage() throws {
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
}
