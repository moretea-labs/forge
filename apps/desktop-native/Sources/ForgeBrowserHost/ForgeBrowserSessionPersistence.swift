import Foundation
import os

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
  nonisolated static let logger = Logger(
    subsystem: "com.forge.desktop", category: "ForgeBrowserSessionStore")

  private let fileURL: URL?
  private var pendingSaveTask: Task<Void, Never>?
  private var restoredOnce = false
  public private(set) var lastPersistenceError: String?

  public init(ephemeral: Bool = false, fileURL: URL? = nil) {
    self.fileURL = ephemeral ? nil : (fileURL ?? Self.defaultFileURL())
  }

  public nonisolated static func defaultFileURL() -> URL {
    FileManager.default.homeDirectoryForCurrentUser
      .appendingPathComponent(".forge", isDirectory: true)
      .appendingPathComponent("runtime", isDirectory: true)
      .appendingPathComponent("client-browser-session.json")
  }

  public nonisolated static func loadSession(
    from url: URL,
    fileManager: FileManager = .default
  ) throws -> ForgeBrowserPersistedSession? {
    guard fileManager.fileExists(atPath: url.path) else {
      return nil
    }
    let data = try Data(contentsOf: url)
    return try JSONDecoder().decode(ForgeBrowserPersistedSession.self, from: data)
  }

  public nonisolated static func saveSession(
    _ session: ForgeBrowserPersistedSession,
    to url: URL,
    fileManager: FileManager = .default
  ) throws {
    let data = try JSONEncoder().encode(session)
    let dir = url.deletingLastPathComponent()
    try fileManager.createDirectory(at: dir, withIntermediateDirectories: true)
    try data.write(to: url, options: .atomic)
  }

  public func flushPersistence() async {
    await pendingSaveTask?.value
  }

  public func loadOnce() -> ForgeBrowserPersistedSession? {
    guard !restoredOnce, let url = fileURL else { return nil }
    restoredOnce = true
    do {
      let decoded = try Self.loadSession(from: url)
      lastPersistenceError = nil
      return decoded
    } catch {
      let message = error.localizedDescription
      lastPersistenceError = message
      Self.logger.error(
        "ForgeBrowserSessionStore load failed for \(url.path, privacy: .public): \(message, privacy: .public)"
      )
      return nil
    }
  }

  public func scheduleSave(_ session: ForgeBrowserPersistedSession, debounceMs: UInt64 = 600) {
    guard let url = fileURL else { return }
    let previous = pendingSaveTask
    previous?.cancel()
    pendingSaveTask = Task.detached(priority: .utility) { [weak self] in
      await previous?.value
      if debounceMs > 0 {
        try? await Task.sleep(nanoseconds: debounceMs * 1_000_000)
      }
      if Task.isCancelled { return }
      do {
        try Self.saveSession(session, to: url)
        await MainActor.run { [weak self] in
          self?.lastPersistenceError = nil
        }
      } catch {
        let message = error.localizedDescription
        Self.logger.error(
          "ForgeBrowserSessionStore save failed for \(url.path, privacy: .public): \(message, privacy: .public)"
        )
        await MainActor.run { [weak self] in
          self?.lastPersistenceError = message
        }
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
    var selectedOpenedId: String?
    for (rawIndex, item) in saved.tabs.prefix(12).enumerated() {
      do {
        let snap = try openTab(urlString: item.url, background: false, profile: item.profile)
        openedIds.append(snap.id)
        if rawIndex == saved.selectedIndex {
          selectedOpenedId = snap.id
        }
      } catch {
        ForgeBrowserSessionStore.logger.error(
          "ForgeBrowserSession restore skipped tab \(rawIndex) (\(item.url, privacy: .public)): \(error.localizedDescription, privacy: .public)"
        )
      }
    }
    if !openedIds.isEmpty {
      let targetId =
        selectedOpenedId ?? openedIds[min(max(0, saved.selectedIndex), openedIds.count - 1)]
      selectTab(targetId)
    }
    return openedIds.count
  }
}
