import Foundation
import os

public struct ForgeBrowserHistoryEntry: Identifiable, Codable, Equatable, Sendable {
  public let id: String
  public let url: String
  public var title: String
  public var profile: String
  public var visitCount: Int
  public var lastVisitedAt: String

  public init(
    id: String = UUID().uuidString,
    url: String,
    title: String,
    profile: String = "default",
    visitCount: Int = 1,
    lastVisitedAt: String = ForgeBrowserISO8601.nowString()
  ) {
    self.id = id
    self.url = url
    self.title = title
    self.profile = profile
    self.visitCount = visitCount
    self.lastVisitedAt = lastVisitedAt
  }
}

@MainActor
public final class ForgeBrowserHistoryStore: ObservableObject {
  private nonisolated static let logger = Logger(
    subsystem: "com.forge.desktop", category: "ForgeBrowserHistoryStore")

  @Published public private(set) var entries: [ForgeBrowserHistoryEntry] = []
  @Published public private(set) var lastPersistenceError: String?

  private let ephemeral: Bool
  private let fileURL: URL
  private static let maxEntries = 300

  public init(ephemeral: Bool = false, fileURL: URL? = nil) {
    self.ephemeral = ephemeral
    self.fileURL =
      fileURL
      ?? FileManager.default.homeDirectoryForCurrentUser
      .appendingPathComponent(".forge")
      .appendingPathComponent("runtime")
      .appendingPathComponent("client-browser-history.json")
    if !ephemeral {
      loadFromDisk()
    }
  }

  public func record(url rawURL: String, title: String, profile: String = "default") {
    let trimmed = rawURL.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty,
      trimmed != "about:blank",
      let normalized = ForgeBrowserURLPolicy.normalizeAndValidate(trimmed)?.absoluteString
    else { return }
    let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
    let displayTitle =
      cleanTitle.isEmpty ? (URL(string: normalized)?.host ?? normalized) : cleanTitle
    let now = ForgeBrowserISO8601.nowString()
    let normProfile = ForgeBrowserProfileStore.normalizeProfileId(profile)

    if let idx = entries.firstIndex(where: { $0.url == normalized && $0.profile == normProfile }) {
      var item = entries.remove(at: idx)
      item.title = displayTitle
      item.visitCount += 1
      item.lastVisitedAt = now
      entries.insert(item, at: 0)
    } else {
      let item = ForgeBrowserHistoryEntry(
        url: normalized,
        title: displayTitle,
        profile: normProfile,
        visitCount: 1,
        lastVisitedAt: now
      )
      entries.insert(item, at: 0)
      if entries.count > Self.maxEntries {
        entries.removeLast(entries.count - Self.maxEntries)
      }
    }
    persistAsync()
  }

  public func search(query: String? = nil, limit: Int = 50) -> [ForgeBrowserHistoryEntry] {
    let cap = max(1, min(limit, Self.maxEntries))
    let q = (query ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    if q.isEmpty {
      return Array(entries.prefix(cap))
    }
    var matches: [ForgeBrowserHistoryEntry] = []
    matches.reserveCapacity(min(cap, entries.count))
    for entry in entries {
      if entry.title.localizedCaseInsensitiveContains(q)
        || entry.url.localizedCaseInsensitiveContains(q)
      {
        matches.append(entry)
        if matches.count >= cap { break }
      }
    }
    return matches
  }

  public func remove(id: String) {
    let before = entries.count
    entries.removeAll { $0.id == id }
    if entries.count != before {
      persistAsync()
    }
  }

  public func clear() {
    guard !entries.isEmpty else { return }
    entries.removeAll()
    persistAsync()
  }

  public nonisolated static func loadEntries(
    from url: URL,
    fileManager: FileManager = .default
  ) throws -> [ForgeBrowserHistoryEntry]? {
    guard fileManager.fileExists(atPath: url.path) else {
      return nil
    }
    let data = try Data(contentsOf: url)
    return try JSONDecoder().decode([ForgeBrowserHistoryEntry].self, from: data)
  }

  public nonisolated static func saveEntries(
    _ entries: [ForgeBrowserHistoryEntry],
    to url: URL,
    fileManager: FileManager = .default
  ) throws {
    let data = try JSONEncoder().encode(entries)
    let dir = url.deletingLastPathComponent()
    try fileManager.createDirectory(at: dir, withIntermediateDirectories: true)
    try data.write(to: url, options: .atomic)
  }

  private func loadFromDisk() {
    do {
      guard let decoded = try Self.loadEntries(from: fileURL) else {
        lastPersistenceError = nil
        return
      }
      entries = Array(decoded.prefix(Self.maxEntries))
      lastPersistenceError = nil
    } catch {
      let message = error.localizedDescription
      lastPersistenceError = message
      Self.logger.error(
        "ForgeBrowserHistoryStore load failed for \(self.fileURL.path, privacy: .public): \(message, privacy: .public)"
      )
    }
  }

  private var persistTask: Task<Void, Never>?

  public func flushPersistence() async {
    await persistTask?.value
  }

  private func persistAsync() {
    guard !ephemeral else { return }
    let snapshot = entries
    let target = fileURL
    let previous = persistTask
    persistTask = Task.detached(priority: .utility) { [weak self] in
      await previous?.value
      do {
        try Self.saveEntries(snapshot, to: target)
        await MainActor.run { [weak self] in
          self?.lastPersistenceError = nil
        }
      } catch {
        let message = error.localizedDescription
        Self.logger.error(
          "ForgeBrowserHistoryStore save failed for \(target.path, privacy: .public): \(message, privacy: .public)"
        )
        await MainActor.run { [weak self] in
          self?.lastPersistenceError = message
        }
      }
    }
  }
}
