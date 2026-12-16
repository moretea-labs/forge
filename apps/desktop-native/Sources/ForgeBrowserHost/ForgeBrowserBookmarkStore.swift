import Foundation

public struct ForgeBrowserBookmark: Identifiable, Codable, Equatable, Sendable {
  public let id: String
  public var title: String
  public var url: String
  public var profile: String
  public let createdAt: String

  public init(
    id: String = "bm_" + UUID().uuidString.prefix(10).lowercased(),
    title: String,
    url: String,
    profile: String = "default",
    createdAt: String = ForgeBrowserISO8601.nowString()
  ) {
    self.id = id
    self.title = title
    self.url = url
    self.profile = ForgeBrowserProfileStore.normalizeProfileId(profile)
    self.createdAt = createdAt
  }
}

@MainActor
public final class ForgeBrowserBookmarkStore: ObservableObject {
  @Published public private(set) var bookmarks: [ForgeBrowserBookmark] = []

  private let fileURL: URL?

  public nonisolated static let defaultBookmarks: [ForgeBrowserBookmark] = [
    ForgeBrowserBookmark(
      id: "bm_asc", title: "App Store Connect", url: "https://appstoreconnect.apple.com",
      profile: "developer"),
    ForgeBrowserBookmark(
      id: "bm_github", title: "GitHub", url: "https://github.com", profile: "developer"),
    ForgeBrowserBookmark(
      id: "bm_localhost", title: "Localhost 3000", url: "http://localhost:3000", profile: "testing"),
  ]

  public init(ephemeral: Bool = false, fileURL: URL? = nil) {
    if ephemeral {
      self.fileURL = nil
      self.bookmarks = Self.defaultBookmarks
      return
    }
    let resolvedURL = fileURL ?? Self.defaultFileURL()
    self.fileURL = resolvedURL
    if let data = try? Data(contentsOf: resolvedURL),
      let decoded = try? JSONDecoder().decode([ForgeBrowserBookmark].self, from: data),
      !decoded.isEmpty
    {
      self.bookmarks = decoded
    } else {
      self.bookmarks = Self.defaultBookmarks
    }
  }

  public nonisolated static func defaultFileURL() -> URL {
    FileManager.default.homeDirectoryForCurrentUser
      .appendingPathComponent(".forge", isDirectory: true)
      .appendingPathComponent("runtime", isDirectory: true)
      .appendingPathComponent("client-browser-bookmarks.json")
  }

  @discardableResult
  public func add(title: String, urlString: String, profile: String = "default") throws
    -> ForgeBrowserBookmark
  {
    guard let normalized = ForgeBrowserURLPolicy.normalizeAndValidate(urlString),
      normalized.absoluteString != "about:blank"
    else {
      throw ForgeBrowserError.invalidURL(urlString)
    }
    let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
    let resolvedTitle =
      cleanTitle.isEmpty
      ? (normalized.host ?? normalized.absoluteString) : String(cleanTitle.prefix(80))
    let normProfile = ForgeBrowserProfileStore.normalizeProfileId(profile)

    if let idx = bookmarks.firstIndex(where: {
      $0.url == normalized.absoluteString && $0.profile == normProfile
    }) {
      bookmarks[idx].title = resolvedTitle
      persistAsync()
      return bookmarks[idx]
    }
    let item = ForgeBrowserBookmark(
      title: resolvedTitle, url: normalized.absoluteString, profile: normProfile)
    bookmarks.insert(item, at: 0)
    if bookmarks.count > 100 { bookmarks.removeLast(bookmarks.count - 100) }
    persistAsync()
    return item
  }

  @discardableResult
  public func remove(id: String) -> Bool {
    let before = bookmarks.count
    bookmarks.removeAll { $0.id == id }
    if bookmarks.count != before {
      persistAsync()
      return true
    }
    return false
  }

  public func isBookmarked(url: String) -> Bool {
    bookmarks.contains { $0.url == url }
  }

  private var persistTask: Task<Void, Never>?

  private func persistAsync() {
    guard let url = fileURL else { return }
    let snapshot = bookmarks
    let previous = persistTask
    persistTask = Task.detached(priority: .utility) {
      await previous?.value
      let dir = url.deletingLastPathComponent()
      try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
      if let data = try? JSONEncoder().encode(snapshot) {
        try? data.write(to: url, options: .atomic)
      }
    }
  }
}
