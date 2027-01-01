import AppKit
import Foundation
import SwiftUI
import WebKit

public enum ForgeBrowserHandoffResumeState: String, Equatable, Sendable {
  case resuming
  case handedBackAwaitingController
}

public struct ForgeBrowserHandoffResumeResult: Equatable, Sendable {
  public let tab: ForgeBrowserTabSnapshot
  public let remainingPendingCount: Int
  public let nextPendingTab: ForgeBrowserTabSnapshot?
  public let resumeState: ForgeBrowserHandoffResumeState

  public init(
    tab: ForgeBrowserTabSnapshot,
    remainingPendingCount: Int,
    nextPendingTab: ForgeBrowserTabSnapshot?,
    resumeState: ForgeBrowserHandoffResumeState
  ) {
    self.tab = tab
    self.remainingPendingCount = remainingPendingCount
    self.nextPendingTab = nextPendingTab
    self.resumeState = resumeState
  }
}

@MainActor
public final class ForgeBrowserStore: ObservableObject {
  public static let shared = ForgeBrowserStore()

  @Published public private(set) var tabs: [ForgeBrowserTabSnapshot] = []
  @Published public var selectedTabId: String?
  @Published public var addressInput: String = ""
  @Published public var rpcPort: UInt16?

  @Published public var activeProfile: String = "default"
  @Published public private(set) var recentlyClosedTabs: [ForgeBrowserClosedTabRecord] = []

  var sessions: [String: ForgeBrowserTabSession] = [:]
  private var actionLogs: [String: [ForgeBrowserActionLogEntry]] = [:]
  let profileStore: ForgeBrowserProfileStore
  public let downloadManager: ForgeBrowserDownloadManager
  public let bookmarkStore: ForgeBrowserBookmarkStore
  public let historyStore: ForgeBrowserHistoryStore
  let sessionStore: ForgeBrowserSessionStore

  public init(ephemeral: Bool = false, downloadDirectory: URL? = nil, sessionFileURL: URL? = nil) {
    self.profileStore = ForgeBrowserProfileStore(ephemeral: ephemeral)
    self.downloadManager = ForgeBrowserDownloadManager(baseDirectory: downloadDirectory)
    self.bookmarkStore = ForgeBrowserBookmarkStore(ephemeral: ephemeral)
    self.historyStore = ForgeBrowserHistoryStore(ephemeral: ephemeral)
    self.sessionStore = ForgeBrowserSessionStore(ephemeral: ephemeral, fileURL: sessionFileURL)
  }

  public var activeTab: ForgeBrowserTabSnapshot? {
    guard let id = selectedTabId else { return tabs.first }
    return tabs.first(where: { $0.id == id }) ?? tabs.first
  }

  public var pendingHandoffTabs: [ForgeBrowserTabSnapshot] {
    tabs.filter { $0.controlState == .awaitingHandoff }
  }

  public var pendingHandoffCount: Int {
    pendingHandoffTabs.count
  }

  public func pendingHandoffPosition(for tabId: String) -> (index: Int, total: Int)? {
    let queue = pendingHandoffTabs
    guard let idx = queue.firstIndex(where: { $0.id == tabId }) else { return nil }
    return (index: idx + 1, total: queue.count)
  }

  public func nextPendingHandoffTab(after currentTabId: String? = nil) -> ForgeBrowserTabSnapshot? {
    let queue = pendingHandoffTabs
    guard !queue.isEmpty else { return nil }
    guard let currentTabId,
      let currentIndex = tabs.firstIndex(where: { $0.id == currentTabId })
    else {
      return queue.first
    }
    if let next = tabs[(currentIndex + 1)...].first(where: { $0.controlState == .awaitingHandoff }) {
      return next
    }
    return queue.first(where: { $0.id != currentTabId }) ?? queue.first
  }

  @discardableResult
  public func selectNextPendingHandoffTab(after currentTabId: String? = nil) -> ForgeBrowserTabSnapshot? {
    guard let next = nextPendingHandoffTab(after: currentTabId) else { return nil }
    selectTab(next.id)
    return next
  }

  public var agentRunningCount: Int {
    tabs.filter { $0.controlState == .agentRunning }.count
  }

  func publishTabUpdate(_ snapshot: ForgeBrowserTabSnapshot) {
    if let idx = tabs.firstIndex(where: { $0.id == snapshot.id }) {
      tabs[idx] = snapshot
    }
    if selectedTabId == snapshot.id, addressInput != snapshot.url {
      addressInput = snapshot.url
    }
    if !snapshot.isLoading && !snapshot.background {
      scheduleSessionPersist()
    }
  }

  public func webView(for tabId: String) -> WKWebView? {
    sessions[tabId]?.webView
  }

  @discardableResult
  public func openTab(urlString: String, background: Bool = false, profile: String? = nil) throws
    -> ForgeBrowserTabSnapshot
  {
    guard let url = ForgeBrowserURLPolicy.normalizeAndValidate(urlString) else {
      throw ForgeBrowserError.invalidURL(urlString)
    }
    let resolved = profileStore.dataStore(for: profile ?? activeProfile)
    let id = "tab_" + UUID().uuidString.prefix(12).lowercased()
    let session = ForgeBrowserTabSession(
      id: id,
      profile: resolved.profileId,
      initialURL: url,
      background: background,
      dataStore: resolved.store,
      store: self
    )
    sessions[id] = session
    tabs.append(session.snapshot)
    if !background || selectedTabId == nil {
      selectedTabId = id
      addressInput = session.snapshot.url
    }
    if !background { scheduleSessionPersist() }
    return session.snapshot
  }

  public func selectTab(_ id: String) {
    guard let tab = tabs.first(where: { $0.id == id }) else { return }
    selectedTabId = id
    addressInput = tab.url
  }

  public func clearProfileData(_ profile: String?) async -> String {
    await profileStore.clearData(for: profile)
  }

  public func recordAction(
    tabId: String,
    action: String,
    target: String,
    ok: Bool = true,
    markAgentControlled: Bool = false,
    highlight: ForgeBrowserActionHighlight? = nil
  ) {
    guard let session = sessions[tabId] else { return }
    let baseSummary = target.isEmpty ? action : "\(action) \(target.prefix(64))"
    let summary = ok ? baseSummary : "failed: \(baseSummary)"
    let entry = ForgeBrowserActionLogEntry(
      action: action,
      target: String(target.prefix(160)),
      ok: ok,
      timestamp: ForgeBrowserISO8601.nowString()
    )
    var list = actionLogs[tabId] ?? []
    list.append(entry)
    if list.count > 30 { list.removeFirst(list.count - 30) }
    actionLogs[tabId] = list
    session.snapshot.lastActionSummary = summary
    if let highlight {
      session.snapshot.lastActionHighlight = highlight
    } else if !ok {
      session.snapshot.lastActionHighlight = nil
    }
    if markAgentControlled && session.snapshot.controlState == .idle {
      session.snapshot.controlState = .agentRunning
    }
    if let idx = tabs.firstIndex(where: { $0.id == tabId }) { tabs[idx] = session.snapshot }
  }

  public func actionLog(tabId: String) -> [ForgeBrowserActionLogEntry] {
    actionLogs[tabId] ?? []
  }

  func openPopupTab(
    configuration: WKWebViewConfiguration,
    profile: String,
    initialURL: URL,
    background: Bool
  ) -> WKWebView {
    let resolved = profileStore.dataStore(for: profile)
    let id = "tab_" + UUID().uuidString.prefix(12).lowercased()
    let session = ForgeBrowserTabSession(
      id: id,
      profile: resolved.profileId,
      initialURL: initialURL,
      background: background,
      dataStore: resolved.store,
      store: self,
      popupConfiguration: configuration
    )
    sessions[id] = session
    tabs.append(session.snapshot)
    if !background || selectedTabId == nil {
      selectedTabId = id
      addressInput = session.snapshot.url
    }
    return session.webView
  }

  @discardableResult
  public func duplicateTab(tabId: String) throws -> ForgeBrowserTabSnapshot {
    guard let session = sessions[tabId] else { throw ForgeBrowserError.tabNotFound(tabId) }
    let url = session.webView.url?.absoluteString ?? session.snapshot.url
    return try openTab(urlString: url, background: false, profile: session.snapshot.profile)
  }

  @discardableResult
  public func reopenLastClosedTab() throws -> ForgeBrowserTabSnapshot? {
    guard let last = recentlyClosedTabs.popLast() else { return nil }
    return try openTab(urlString: last.url, background: false, profile: last.profile)
  }

  public func closeTab(_ id: String) throws {
    actionLogs.removeValue(forKey: id)
    guard let session = sessions.removeValue(forKey: id) else {
      throw ForgeBrowserError.tabNotFound(id)
    }
    let closedUrl = session.webView.url?.absoluteString ?? session.snapshot.url
    if !closedUrl.isEmpty && closedUrl != "about:blank" {
      recentlyClosedTabs.append(
        ForgeBrowserClosedTabRecord(
          url: closedUrl,
          title: session.snapshot.title,
          profile: session.snapshot.profile
        ))
      if recentlyClosedTabs.count > 10 {
        recentlyClosedTabs.removeFirst(recentlyClosedTabs.count - 10)
      }
    }
    session.cleanup()
    tabs.removeAll { $0.id == id }
    if selectedTabId == id {
      selectedTabId = tabs.first?.id
      addressInput = activeTab?.url ?? ""
    }
    scheduleSessionPersist()
  }

  public func navigate(
    tabId: String, urlString: String, waitUntilLoad: Bool = false, timeoutMs: Int = 15_000
  ) async throws -> ForgeBrowserTabSnapshot {
    guard let session = sessions[tabId] else { throw ForgeBrowserError.tabNotFound(tabId) }
    guard let url = ForgeBrowserURLPolicy.normalizeAndValidate(urlString) else {
      throw ForgeBrowserError.invalidURL(urlString)
    }
    if url.absoluteString == "about:blank" {
      session.webView.loadHTMLString(
        "<html><head><title>Blank</title></head><body></body></html>", baseURL: nil)
    } else {
      session.webView.load(URLRequest(url: url))
    }
    session.syncMetadata()
    if waitUntilLoad {
      try await session.waitForLoad(timeoutMs: timeoutMs)
      session.syncMetadata()
    }
    return session.snapshot
  }

  public func reload(tabId: String) throws -> ForgeBrowserTabSnapshot {
    guard let session = sessions[tabId] else { throw ForgeBrowserError.tabNotFound(tabId) }
    session.webView.reload()
    session.syncMetadata()
    return session.snapshot
  }

  public func goBack(tabId: String) throws -> ForgeBrowserTabSnapshot {
    guard let session = sessions[tabId] else { throw ForgeBrowserError.tabNotFound(tabId) }
    if session.webView.canGoBack { session.webView.goBack() }
    session.syncMetadata()
    return session.snapshot
  }

  public func goForward(tabId: String) throws -> ForgeBrowserTabSnapshot {
    guard let session = sessions[tabId] else { throw ForgeBrowserError.tabNotFound(tabId) }
    if session.webView.canGoForward { session.webView.goForward() }
    session.syncMetadata()
    return session.snapshot
  }

  public func waitForLoad(tabId: String, timeoutMs: Int = 15_000) async throws
    -> ForgeBrowserTabSnapshot
  {
    guard let session = sessions[tabId] else { throw ForgeBrowserError.tabNotFound(tabId) }
    try await session.waitForLoad(timeoutMs: timeoutMs)
    session.syncMetadata()
    return session.snapshot
  }

  public func evaluateScript(tabId: String, script: String) async throws -> Any {
    guard let session = sessions[tabId] else { throw ForgeBrowserError.tabNotFound(tabId) }
    do {
      let wrapped = "(() => { return JSON.stringify((() => { \(script) })()); })()"
      let raw = try await session.webView.evaluateJavaScript(wrapped)
      if let jsonStr = raw as? String, let data = jsonStr.data(using: .utf8) {
        return try JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed])
      }
      return raw ?? NSNull()
    } catch {
      throw ForgeBrowserError.scriptFailed(error.localizedDescription)
    }
  }

  public func interact(tabId: String, action: String, selector: String, value: String? = nil)
    async throws -> [String: Any]
  {
    let script = try ForgeBrowserActions.interactScript(
      action: action, selector: selector, value: value)
    let result = try await evaluateScript(tabId: tabId, script: script)
    let payload = (result as? [String: Any]) ?? ["ok": true]
    if let highlight = ForgeBrowserActionHighlight.from(
      rectDictionary: payload["rect"] as? [String: Any],
      action: action,
      intentLabel: selector.isEmpty ? action : "\(action) \(selector.prefix(48))"
    ) {
      if let session = sessions[tabId] {
        session.snapshot.lastActionHighlight = highlight
        if let idx = tabs.firstIndex(where: { $0.id == tabId }) { tabs[idx] = session.snapshot }
      }
    }
    return payload
  }

  public func query(
    tabId: String, mode: String, selector: String, attribute: String? = nil, limit: Int = 50
  ) async throws -> [String: Any] {
    let script = try ForgeBrowserActions.queryScript(
      mode: mode, selector: selector, attribute: attribute, limit: limit)
    let result = try await evaluateScript(tabId: tabId, script: script)
    return (result as? [String: Any]) ?? ["found": false]
  }

  public func waitForSelector(
    tabId: String, selector: String, timeoutMs: Int = 10_000, requireVisible: Bool = false
  ) async throws -> [String: Any] {
    let deadline = Date().addingTimeInterval(Double(max(timeoutMs, 200)) / 1000.0)
    while true {
      let info = try await query(tabId: tabId, mode: "query_selector", selector: selector)
      let found = info["found"] as? Bool ?? false
      let visible = info["visible"] as? Bool ?? false
      if found && (!requireVisible || visible) {
        return info
      }
      if Date() >= deadline {
        throw ForgeBrowserError.navigationTimeout("Selector not ready: \(selector)")
      }
      try await Task.sleep(nanoseconds: 150_000_000)
    }
  }

  public func takeScreenshotBase64(tabId: String) async throws -> String {
    guard let session = sessions[tabId] else { throw ForgeBrowserError.tabNotFound(tabId) }
    let image = try await session.webView.takeSnapshot(configuration: nil)
    guard let tiff = image.tiffRepresentation else {
      throw ForgeBrowserError.scriptFailed("Failed to encode PNG snapshot")
    }
    return try await Task.detached(priority: .userInitiated) {
      guard let rep = NSBitmapImageRep(data: tiff),
        let png = rep.representation(using: .png, properties: [:])
      else {
        throw ForgeBrowserError.scriptFailed("Failed to encode PNG snapshot")
      }
      return png.base64EncodedString()
    }.value
  }

  public func diagnostics(tabId: String) throws -> [ForgeBrowserDiagnosticEntry] {
    guard let session = sessions[tabId] else { throw ForgeBrowserError.tabNotFound(tabId) }
    return session.diagnostics
  }

  public func requestHandoff(tabId: String, reason: String) throws -> ForgeBrowserTabSnapshot {
    guard let session = sessions[tabId] else { throw ForgeBrowserError.tabNotFound(tabId) }
    session.snapshot.controlState = .awaitingHandoff
    session.snapshot.handoffReason = reason
    session.snapshot.background = false
    session.syncMetadata()
    selectedTabId = tabId
    addressInput = session.snapshot.url
    return session.snapshot
  }

  public func resolveHandoff(tabId: String) throws -> ForgeBrowserTabSnapshot {
    guard let session = sessions[tabId] else { throw ForgeBrowserError.tabNotFound(tabId) }
    session.snapshot.controlState = .agentRunning
    session.snapshot.handoffReason = nil
    session.snapshot.authHints = nil
    session.syncMetadata()
    return session.snapshot
  }

  public func resolveHandoffWithReceipt(tabId: String) throws -> ForgeBrowserHandoffResumeResult {
    let resolved = try resolveHandoff(tabId: tabId)
    let remaining = pendingHandoffTabs
    let nextTab = nextPendingHandoffTab(after: tabId)
    let resumeState: ForgeBrowserHandoffResumeState =
      rpcPort != nil ? .resuming : .handedBackAwaitingController
    return ForgeBrowserHandoffResumeResult(
      tab: resolved,
      remainingPendingCount: remaining.count,
      nextPendingTab: nextTab,
      resumeState: resumeState
    )
  }

  public func setAuthHints(tabId: String, authHints: ForgeBrowserAuthHints?) throws
    -> ForgeBrowserTabSnapshot
  {
    guard let session = sessions[tabId] else { throw ForgeBrowserError.tabNotFound(tabId) }
    session.snapshot.authHints = authHints
    session.syncMetadata()
    return session.snapshot
  }

  /// Safely injects a non-secret account/username identifier into the first visible
  /// login/email input on the active tab (dispatching React/Vue-compatible input/change events).
  public func fillAccountInput(
    tabId: String,
    account: String,
    expectedOrigin: String? = nil
  ) async throws -> Bool {
    var normalizedExpected: String?
    if let rawExpected = expectedOrigin {
      guard let expected = ForgeBrowserAuthHints.originString(for: rawExpected) else {
        let actual = sessions[tabId].flatMap { ForgeBrowserAuthHints.originString(for: $0.snapshot.url) }
          ?? (sessions[tabId]?.snapshot.url ?? "")
        throw ForgeBrowserError.originMismatch(expected: rawExpected, actual: actual)
      }
      guard let session = sessions[tabId] else { throw ForgeBrowserError.tabNotFound(tabId) }
      let actualOrigin = ForgeBrowserAuthHints.originString(for: session.snapshot.url)
      guard actualOrigin == expected else {
        throw ForgeBrowserError.originMismatch(
          expected: expected,
          actual: actualOrigin ?? session.snapshot.url
        )
      }
      normalizedExpected = expected
    }
    var payload: [String] = [account]
    if let normalizedExpected {
      payload.append(normalizedExpected)
    }
    guard let encoded = try? JSONSerialization.data(withJSONObject: payload),
      let jsonArray = String(data: encoded, encoding: .utf8)
    else {
      return false
    }
    let script = """
      const payload = \(jsonArray);
      const account = payload[0];
      const expectedOrigin = payload[1] || null;
      if (expectedOrigin) {
        const currentOrigin = (() => {
          try {
            const u = new URL(window.location.href);
            if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
            const host = u.hostname.toLowerCase();
            const isDefault = (u.protocol === 'https:' && u.port === '443') || (u.protocol === 'http:' && u.port === '80');
            return u.port && !isDefault ? `${u.protocol}//${host}:${u.port}` : `${u.protocol}//${host}`;
          } catch { return null; }
        })();
        if (currentOrigin !== expectedOrigin) return false;
      }
      const selectors = [
        'input[autocomplete="username"]',
        'input[type="email"]',
        'input[name*="email" i]',
        'input[name*="user" i]',
        'input[name*="login" i]',
        'input[id*="email" i]',
        'input[id*="user" i]',
        'input[type="text"]'
      ];
      const isVisible = (el) => {
        if (!el || el.disabled || el.readOnly) return false;
        const style = window.getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
        if (window.innerWidth > 0 && window.innerHeight > 0) {
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        }
        return true;
      };
      let target = null;
      for (const sel of selectors) {
        const candidates = document.querySelectorAll(sel);
        for (const el of candidates) {
          if (isVisible(el)) { target = el; break; }
        }
        if (target) break;
      }
      if (!target) return false;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
      if (setter) { setter.call(target, account); } else { target.value = account; }
      target.focus();
      target.dispatchEvent(new Event('input', { bubbles: true }));
      target.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
      """
    let result = try await evaluateScript(tabId: tabId, script: script)
    if let boolVal = result as? Bool {
      return boolVal
    }
    if let numVal = result as? NSNumber {
      return numVal.boolValue
    }
    return false
  }

  public func setControlState(tabId: String, state: ForgeBrowserControlState) throws
    -> ForgeBrowserTabSnapshot
  {
    guard let session = sessions[tabId] else { throw ForgeBrowserError.tabNotFound(tabId) }
    session.snapshot.controlState = state
    if state != .awaitingHandoff {
      session.snapshot.handoffReason = nil
    }
    if state == .idle {
      session.snapshot.lastActionSummary = nil
      session.snapshot.lastActionHighlight = nil
    }
    session.syncMetadata()
    return session.snapshot
  }

  public func extractPageContext(tabId: String, maxChars: Int = 4000) async throws -> (
    title: String, url: String, selection: String, text: String
  ) {
    let script = """
      return {
        title: String(document.title || ''),
        url: String(location.href || ''),
        selection: String((window.getSelection && window.getSelection().toString()) || '').trim().slice(0, 1200),
        text: String((document.body && document.body.innerText) || '').trim().slice(0, \(max(400, maxChars)))
      };
      """
    let raw = try await evaluateScript(tabId: tabId, script: script)
    let dict = raw as? [String: Any] ?? [:]
    return (
      title: dict["title"] as? String ?? "",
      url: dict["url"] as? String ?? "",
      selection: dict["selection"] as? String ?? "",
      text: dict["text"] as? String ?? ""
    )
  }
}

public struct ForgeBrowserWebViewContainer: NSViewRepresentable {
  @ObservedObject var store: ForgeBrowserStore
  public let tabId: String

  public init(store: ForgeBrowserStore, tabId: String) {
    self.store = store
    self.tabId = tabId
  }

  public func makeNSView(context: Context) -> NSView {
    let container = NSView(frame: .zero)
    attachWebView(to: container)
    return container
  }

  public func updateNSView(_ nsView: NSView, context: Context) {
    attachWebView(to: nsView)
  }

  private func attachWebView(to container: NSView) {
    guard let webView = store.webView(for: tabId) else {
      for view in container.subviews { view.removeFromSuperview() }
      return
    }
    if webView.superview === container { return }
    for view in container.subviews { view.removeFromSuperview() }
    webView.removeFromSuperview()
    webView.frame = container.bounds
    webView.autoresizingMask = [.width, .height]
    container.addSubview(webView)
  }
}
