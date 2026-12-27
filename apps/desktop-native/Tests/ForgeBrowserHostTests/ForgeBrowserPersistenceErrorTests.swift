import XCTest
@testable import ForgeBrowserHost

@MainActor
final class ForgeBrowserPersistenceErrorTests: XCTestCase {
  private func makeTempDir() throws -> URL {
    let dir = FileManager.default.temporaryDirectory
      .appendingPathComponent("forge-browser-persist-tests-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    addTeardownBlock {
      try? FileManager.default.removeItem(at: dir)
    }
    return dir
  }

  func testHistoryMissingFileReturnsNilWithoutError() throws {
    let dir = try makeTempDir()
    let missingURL = dir.appendingPathComponent("history.json")

    XCTAssertNil(try ForgeBrowserHistoryStore.loadEntries(from: missingURL))
    let store = ForgeBrowserHistoryStore(fileURL: missingURL)
    XCTAssertTrue(store.entries.isEmpty)
    XCTAssertNil(store.lastPersistenceError)
  }

  func testHistoryCorruptFileThrowsAndRecordsError() async throws {
    let dir = try makeTempDir()
    let url = dir.appendingPathComponent("history.json")
    try Data("{bad json".utf8).write(to: url)

    XCTAssertThrowsError(try ForgeBrowserHistoryStore.loadEntries(from: url))
    let store = ForgeBrowserHistoryStore(fileURL: url)
    XCTAssertTrue(store.entries.isEmpty)
    XCTAssertNotNil(store.lastPersistenceError)
  }

  func testHistoryRoundTripAndWriteErrorRecording() async throws {
    let dir = try makeTempDir()
    let url = dir.appendingPathComponent("nested/history.json")

    let store = ForgeBrowserHistoryStore(fileURL: url)
    store.record(url: "https://example.com", title: "Example")
    await store.flushPersistence()
    XCTAssertNil(store.lastPersistenceError)

    let loaded = try ForgeBrowserHistoryStore.loadEntries(from: url)
    XCTAssertEqual(loaded?.count, 1)
    XCTAssertEqual(loaded?.first?.url, "https://example.com")

    let blockingFile = dir.appendingPathComponent("not-a-dir")
    try Data("x".utf8).write(to: blockingFile)
    let failingURL = blockingFile.appendingPathComponent("history.json")
    XCTAssertThrowsError(try ForgeBrowserHistoryStore.saveEntries([], to: failingURL))

    let failingStore = ForgeBrowserHistoryStore(fileURL: failingURL)
    failingStore.record(url: "https://example.org", title: "Fail")
    await failingStore.flushPersistence()
    XCTAssertNotNil(failingStore.lastPersistenceError)
  }

  func testBookmarkMissingFileLoadsDefaultsWithoutError() throws {
    let dir = try makeTempDir()
    let missingURL = dir.appendingPathComponent("bookmarks.json")

    XCTAssertNil(try ForgeBrowserBookmarkStore.loadBookmarks(from: missingURL))
    let store = ForgeBrowserBookmarkStore(fileURL: missingURL)
    XCTAssertEqual(store.bookmarks.count, ForgeBrowserBookmarkStore.defaultBookmarks.count)
    XCTAssertNil(store.lastPersistenceError)
  }

  func testBookmarkCorruptFileThrowsRecordsErrorAndIsNotOverwritten() async throws {
    let dir = try makeTempDir()
    let url = dir.appendingPathComponent("bookmarks.json")
    let corruptPayload = Data("{corrupt-bookmarks".utf8)
    try corruptPayload.write(to: url)

    XCTAssertThrowsError(try ForgeBrowserBookmarkStore.loadBookmarks(from: url))
    let store = ForgeBrowserBookmarkStore(fileURL: url)
    XCTAssertNotNil(store.lastPersistenceError)

    _ = try store.add(title: "New", urlString: "https://example.com")
    await store.flushPersistence()
    XCTAssertNotNil(store.lastPersistenceError)
    XCTAssertEqual(try Data(contentsOf: url), corruptPayload)
  }

  func testBookmarkRoundTripPersistsAndClearsError() async throws {
    let dir = try makeTempDir()
    let url = dir.appendingPathComponent("sub/bookmarks.json")
    let store = ForgeBrowserBookmarkStore(fileURL: url)
    _ = try store.add(title: "Forge", urlString: "https://github.com/moretea-labs/forge")
    await store.flushPersistence()
    XCTAssertNil(store.lastPersistenceError)

    let loaded = try ForgeBrowserBookmarkStore.loadBookmarks(from: url)
    XCTAssertTrue(loaded?.contains(where: { $0.title == "Forge" }) == true)
  }

  func testSessionMissingCorruptAndRoundTrip() async throws {
    let dir = try makeTempDir()
    let missingURL = dir.appendingPathComponent("session.json")
    XCTAssertNil(try ForgeBrowserSessionStore.loadSession(from: missingURL))
    let missingStore = ForgeBrowserSessionStore(fileURL: missingURL)
    XCTAssertNil(missingStore.loadOnce())
    XCTAssertNil(missingStore.lastPersistenceError)

    let corruptURL = dir.appendingPathComponent("corrupt-session.json")
    try Data("{bad-session".utf8).write(to: corruptURL)
    XCTAssertThrowsError(try ForgeBrowserSessionStore.loadSession(from: corruptURL))
    let corruptStore = ForgeBrowserSessionStore(fileURL: corruptURL)
    XCTAssertNil(corruptStore.loadOnce())
    XCTAssertNotNil(corruptStore.lastPersistenceError)

    let saveURL = dir.appendingPathComponent("nested/session.json")
    let saveStore = ForgeBrowserSessionStore(fileURL: saveURL)
    let session = ForgeBrowserPersistedSession(
      activeProfile: "default",
      selectedIndex: 0,
      tabs: [ForgeBrowserPersistedTab(url: "https://example.com", profile: "default", title: "Ex")]
    )
    saveStore.scheduleSave(session, debounceMs: 0)
    await saveStore.flushPersistence()
    XCTAssertNil(saveStore.lastPersistenceError)

    let reloadStore = ForgeBrowserSessionStore(fileURL: saveURL)
    XCTAssertEqual(reloadStore.loadOnce(), session)
    XCTAssertNil(reloadStore.lastPersistenceError)
  }
}
