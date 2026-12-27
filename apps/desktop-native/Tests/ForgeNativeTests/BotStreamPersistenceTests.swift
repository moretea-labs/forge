import Foundation
import XCTest

@testable import ForgeNative

final class BotStreamPersistenceTests: XCTestCase {
  private final class ErrorBox: @unchecked Sendable {
    private let lock = NSLock()
    private var _error: Error?
    func set(_ error: Error) {
      lock.lock()
      _error = error
      lock.unlock()
    }
    var value: Error? {
      lock.lock()
      defer { lock.unlock() }
      return _error
    }
  }
  private func makeTempDirectory() throws -> URL {
    let url = FileManager.default.temporaryDirectory
      .appendingPathComponent("forge-bot-stream-persist-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    addTeardownBlock {
      try? FileManager.default.removeItem(at: url)
    }
    return url
  }

  private func makeSampleSnapshot() -> BotStreamPersistedSnapshot {
    let receipt = BotDecisionSyncReceipt(
      id: "req-1-a",
      requestId: "req-1",
      botId: "product-builder",
      title: "Approve migration",
      outcomeLabel: "Approved",
      source: .taskDetail,
      resolvedAt: Date(timeIntervalSince1970: 1_700_000_000)
    )
    return BotStreamPersistedSnapshot(
      inlineItemsByThread: [:],
      decisionReceiptsByBot: ["product-builder": [receipt]]
    )
  }

  func testLoadMissingFileReturnsNilWithoutError() throws {
    let dir = try makeTempDirectory()
    let missingURL = dir.appendingPathComponent("missing.json")

    XCTAssertNil(try BotStreamPersistence.loadSnapshot(from: missingURL))

    let persistence = BotStreamPersistence(storageURL: missingURL)
    XCTAssertNil(persistence.loadSnapshot())
    XCTAssertNil(persistence.lastError)
  }

  func testSaveCreatesParentDirectoriesAndRoundTripsSnapshot() throws {
    let dir = try makeTempDirectory()
    let nestedURL = dir.appendingPathComponent("nested/deep/bot-stream-state.json")
    let sample = makeSampleSnapshot()

    try BotStreamPersistence.saveSnapshot(sample, to: nestedURL)

    let loaded = try XCTUnwrap(BotStreamPersistence.loadSnapshot(from: nestedURL))
    XCTAssertEqual(loaded.decisionReceiptsByBot, sample.decisionReceiptsByBot)
  }

  func testLoadCorruptFileThrowsAndRecordsError() throws {
    let dir = try makeTempDirectory()
    let corruptURL = dir.appendingPathComponent("corrupt.json")
    try Data("{not valid json".utf8).write(to: corruptURL, options: .atomic)

    XCTAssertThrowsError(try BotStreamPersistence.loadSnapshot(from: corruptURL))

    let capturedError = ErrorBox()
    let persistence = BotStreamPersistence(storageURL: corruptURL) { error in
      capturedError.set(error)
    }
    XCTAssertNil(persistence.loadSnapshot())
    XCTAssertNotNil(persistence.lastError)
    XCTAssertNotNil(capturedError.value)
  }

  func testScheduleSaveFailureRecordsErrorAndSubsequentSaveClearsIt() throws {
    let dir = try makeTempDirectory()
    let blockingFile = dir.appendingPathComponent("not-a-directory")
    try Data("blocker".utf8).write(to: blockingFile, options: .atomic)
    let unwritableURL = blockingFile.appendingPathComponent("bot-stream-state.json")
    let sample = makeSampleSnapshot()

    XCTAssertThrowsError(try BotStreamPersistence.saveSnapshot(sample, to: unwritableURL))

    let capturedError = ErrorBox()
    let failingPersistence = BotStreamPersistence(storageURL: unwritableURL) { error in
      capturedError.set(error)
    }
    failingPersistence.scheduleSave(sample)
    failingPersistence.flush()
    XCTAssertNotNil(failingPersistence.lastError)
    XCTAssertNotNil(capturedError.value)

    try FileManager.default.removeItem(at: blockingFile)
    failingPersistence.scheduleSave(sample)
    failingPersistence.flush()
    XCTAssertNil(failingPersistence.lastError)
    let reloaded = try XCTUnwrap(failingPersistence.loadSnapshot())
    XCTAssertEqual(reloaded.decisionReceiptsByBot, sample.decisionReceiptsByBot)
  }
}
