import Foundation
import os

struct BotStreamPersistedSnapshot: Codable, Sendable {
  var inlineItemsByThread: [String: [BotInlineSystemItem]]
  var decisionReceiptsByBot: [String: [BotDecisionSyncReceipt]]
}

/// Background serial disk writer for `BotStreamStore` so the main thread never performs sync I/O.
final class BotStreamPersistence: @unchecked Sendable {
  private static let logger = Logger(subsystem: "com.forge.desktop", category: "BotStreamPersistence")

  private let storageURL: URL?
  private let saveQueue = DispatchQueue(label: "com.forge.bot.stream.store", qos: .utility)
  private let errorLock = NSLock()
  private var _lastError: String?
  private let onError: (@Sendable (Error) -> Void)?

  init(storageURL: URL?, onError: (@Sendable (Error) -> Void)? = nil) {
    self.storageURL = storageURL
    self.onError = onError
  }

  var lastError: String? {
    errorLock.lock()
    defer { errorLock.unlock() }
    return _lastError
  }

  static func defaultStorageURL() -> URL {
    FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
      .appendingPathComponent("Forge", isDirectory: true)
      .appendingPathComponent("bot-stream-state.json")
  }

  static func loadSnapshot(
    from url: URL,
    fileManager: FileManager = .default
  ) throws -> BotStreamPersistedSnapshot? {
    guard fileManager.fileExists(atPath: url.path) else {
      return nil
    }
    let data = try Data(contentsOf: url)
    return try JSONDecoder().decode(BotStreamPersistedSnapshot.self, from: data)
  }

  static func saveSnapshot(
    _ snapshot: BotStreamPersistedSnapshot,
    to url: URL,
    fileManager: FileManager = .default
  ) throws {
    let encoder = JSONEncoder()
    let data = try encoder.encode(snapshot)
    let dir = url.deletingLastPathComponent()
    try fileManager.createDirectory(at: dir, withIntermediateDirectories: true)
    try data.write(to: url, options: .atomic)
  }

  func loadSnapshot() -> BotStreamPersistedSnapshot? {
    guard let storageURL else { return nil }
    do {
      let decoded = try Self.loadSnapshot(from: storageURL)
      setLastError(nil)
      return decoded
    } catch {
      recordError(error, operation: "load", url: storageURL)
      return nil
    }
  }

  func scheduleSave(_ snapshot: BotStreamPersistedSnapshot) {
    guard let storageURL else { return }
    saveQueue.async { [weak self] in
      guard let self else { return }
      do {
        try Self.saveSnapshot(snapshot, to: storageURL)
        self.setLastError(nil)
      } catch {
        self.recordError(error, operation: "save", url: storageURL)
      }
    }
  }

  func flush() {
    saveQueue.sync {}
  }

  private func setLastError(_ message: String?) {
    errorLock.lock()
    _lastError = message
    errorLock.unlock()
  }

  private func recordError(_ error: Error, operation: String, url: URL) {
    let message = error.localizedDescription
    setLastError(message)
    Self.logger.error(
      "BotStreamPersistence \(operation, privacy: .public) failed for \(url.path, privacy: .public): \(message, privacy: .public)"
    )
    onError?(error)
  }
}
