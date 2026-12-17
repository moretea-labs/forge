import Foundation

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
  @Published public private(set) var entries: [ForgeBrowserHistoryEntry] = []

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

  private func loadFromDisk() {
    guard let data = try? Data(contentsOf: fileURL),
      let decoded = try? JSONDecoder().decode([ForgeBrowserHistoryEntry].self, from: data)
    else { return }
    entries = Array(decoded.prefix(Self.maxEntries))
  }

  private var persistTask: Task<Void, Never>?

  private func persistAsync() {
    guard !ephemeral else { return }
    let snapshot = entries
    let target = fileURL
    let previous = persistTask
    persistTask = Task.detached(priority: .utility) {
      await previous?.value
      let dir = target.deletingLastPathComponent()
      try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
      if let data = try? JSONEncoder().encode(snapshot) {
        try? data.write(to: target, options: .atomic)
      }
    }
  }
}
