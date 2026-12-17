import Foundation

public struct ForgeBrowserPersistedTab: Codable, Equatable, Sendable {
  public let url: String
  public let profile: String
  public let title: String

  public init(url: String, profile: String, title: String) {
    self.url = url
    self.profile = profile
    self.title = title
  }
}

public struct ForgeBrowserPersistedSession: Codable, Equatable, Sendable {
  public let activeProfile: String
  public let selectedIndex: Int
  public let tabs: [ForgeBrowserPersistedTab]

  public init(activeProfile: String, selectedIndex: Int, tabs: [ForgeBrowserPersistedTab]) {
    self.activeProfile = activeProfile
    self.selectedIndex = selectedIndex
    self.tabs = tabs
  }
}

@MainActor
public final class ForgeBrowserSessionStore {
  private let fileURL: URL?
  private var pendingSaveTask: Task<Void, Never>?
  private var restoredOnce = false

  public init(ephemeral: Bool = false, fileURL: URL? = nil) {
    self.fileURL = ephemeral ? nil : (fileURL ?? Self.defaultFileURL())
  }

  public nonisolated static func defaultFileURL() -> URL {
    FileManager.default.homeDirectoryForCurrentUser
      .appendingPathComponent(".forge", isDirectory: true)
      .appendingPathComponent("runtime", isDirectory: true)
      .appendingPathComponent("client-browser-session.json")
  }

  public func loadOnce() -> ForgeBrowserPersistedSession? {
    guard !restoredOnce, let url = fileURL else { return nil }
    restoredOnce = true
    guard let data = try? Data(contentsOf: url),
      let decoded = try? JSONDecoder().decode(ForgeBrowserPersistedSession.self, from: data)
    else {
      return nil
    }
    return decoded
  }

  public func scheduleSave(_ session: ForgeBrowserPersistedSession, debounceMs: UInt64 = 600) {
    guard let url = fileURL else { return }
    let previous = pendingSaveTask
    previous?.cancel()
    pendingSaveTask = Task.detached(priority: .utility) {
      await previous?.value
      if debounceMs > 0 {
        try? await Task.sleep(nanoseconds: debounceMs * 1_000_000)
      }
      if Task.isCancelled { return }
      let dir = url.deletingLastPathComponent()
      try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
      if let data = try? JSONEncoder().encode(session) {
        try? data.write(to: url, options: .atomic)
      }
    }
  }
}

extension ForgeBrowserStore {
  public func buildPersistedSession() -> ForgeBrowserPersistedSession {
    let eligible = tabs.filter { tab in
      !tab.background && tab.url != "about:blank"
        && ForgeBrowserURLPolicy.normalizeAndValidate(tab.url) != nil
    }
    let capped = Array(eligible.prefix(12))
    let selectedIdx = capped.firstIndex(where: { $0.id == selectedTabId }) ?? 0
    return ForgeBrowserPersistedSession(
      activeProfile: activeProfile,
      selectedIndex: selectedIdx,
      tabs: capped.map {
        ForgeBrowserPersistedTab(url: $0.url, profile: $0.profile, title: $0.title)
      }
    )
  }

  public func scheduleSessionPersist(debounceMs: UInt64 = 600) {
    sessionStore.scheduleSave(buildPersistedSession(), debounceMs: debounceMs)
  }

  @discardableResult
  public func restoreSessionIfNeeded() -> Int {
    guard tabs.isEmpty, let saved = sessionStore.loadOnce() else { return 0 }
    activeProfile = ForgeBrowserProfileStore.normalizeProfileId(saved.activeProfile)
    var openedIds: [String] = []
    for item in saved.tabs.prefix(12) {
      if let snap = try? openTab(urlString: item.url, background: false, profile: item.profile) {
        openedIds.append(snap.id)
      }
    }
    if !openedIds.isEmpty {
      let idx = min(max(0, saved.selectedIndex), openedIds.count - 1)
      selectTab(openedIds[idx])
    }
    return openedIds.count
  }
}
