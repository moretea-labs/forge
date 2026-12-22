import Foundation

struct BotStreamPersistedSnapshot: Codable, Sendable {
  var inlineItemsByThread: [String: [BotInlineSystemItem]]
  var decisionReceiptsByBot: [String: [BotDecisionSyncReceipt]]
}

/// Background serial disk writer for `BotStreamStore` so the main thread never performs sync I/O.
final class BotStreamPersistence: @unchecked Sendable {
  private let storageURL: URL?
  private let saveQueue = DispatchQueue(label: "com.forge.bot.stream.store", qos: .utility)

  init(storageURL: URL?) {
    self.storageURL = storageURL
  }

  static func defaultStorageURL() -> URL {
    FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
      .appendingPathComponent("Forge", isDirectory: true)
      .appendingPathComponent("bot-stream-state.json")
  }

  func loadSnapshot() -> BotStreamPersistedSnapshot? {
    guard let storageURL,
      let data = try? Data(contentsOf: storageURL),
      let decoded = try? JSONDecoder().decode(BotStreamPersistedSnapshot.self, from: data)
    else { return nil }
    return decoded
  }

  func scheduleSave(_ snapshot: BotStreamPersistedSnapshot) {
    guard let storageURL else { return }
    saveQueue.async {
      let encoder = JSONEncoder()
      guard let data = try? encoder.encode(snapshot) else { return }
      let dir = storageURL.deletingLastPathComponent()
      try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
      try? data.write(to: storageURL, options: .atomic)
    }
  }

  func flush() {
    saveQueue.sync {}
  }
}
