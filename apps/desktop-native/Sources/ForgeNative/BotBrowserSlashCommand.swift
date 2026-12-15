import ForgeBrowserHost
import Foundation

/// Parsed `/browser` (or `/web`) slash command for controlling Forge's built-in right-side browser pane.
enum ForgeBrowserSlashCommand: Equatable, Sendable {
  case open(url: String?, newTab: Bool)
  case close
  case expandFull
  case dockRight
  case back
  case forward
  case reload
  case handoffToggle
  case switchProfile(String)
  case readPageToBot
}

enum ForgeBrowserSlashCommandParser {
  private static let exactOpenPhrases: Set<String> = [
    "打开浏览器", "打开内置浏览器", "打开右侧浏览器", "打开分屏浏览器", "分屏浏览器", "open browser",
  ]
  private static let exactClosePhrases: Set<String> = [
    "关闭浏览器", "收起浏览器", "隐藏浏览器", "关闭右侧浏览器", "收起右侧浏览器", "close browser", "hide browser",
  ]

  static func parse(_ input: String) -> ForgeBrowserSlashCommand? {
    let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    let lower = trimmed.lowercased()

    if exactOpenPhrases.contains(lower) {
      return .open(url: nil, newTab: false)
    }
    if exactClosePhrases.contains(lower) {
      return .close
    }

    let prefixLength: Int
    if lower == "/browser" || lower.hasPrefix("/browser ") || lower.hasPrefix("/browser(") {
      prefixLength = 8
    } else if lower == "/web" || lower.hasPrefix("/web ") || lower.hasPrefix("/web(") {
      prefixLength = 4
    } else {
      return nil
    }

    let rawArg = String(trimmed.dropFirst(prefixLength))
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .trimmingCharacters(in: CharacterSet(charactersIn: "()（）"))
      .trimmingCharacters(in: .whitespacesAndNewlines)

    if rawArg.isEmpty {
      return .open(url: nil, newTab: false)
    }

    let parts = rawArg.split(
      maxSplits: 1, omittingEmptySubsequences: true, whereSeparator: { $0.isWhitespace })
    let sub = parts.first.map { String($0).lowercased() } ?? ""
    let rest =
      parts.count > 1 ? String(parts[1]).trimmingCharacters(in: .whitespacesAndNewlines) : ""

    switch sub {
    case "close", "hide", "off", "收起", "关闭":
      return .close
    case "full", "expand", "max", "全屏":
      return .expandFull
    case "dock", "split", "right", "右侧", "分屏":
      return .dockRight
    case "new", "tab", "新建":
      return .open(url: rest.isEmpty ? nil : rest, newTab: true)
    case "back", "后退":
      return .back
    case "forward", "前进":
      return .forward
    case "reload", "refresh", "刷新":
      return .reload
    case "handoff", "接管":
      return .handoffToggle
    case "profile", "env", "环境":
      let target = rest.isEmpty ? "default" : rest.lowercased()
      return .switchProfile(target)
    case "read", "send", "summarize", "分析", "总结", "读取":
      return .readPageToBot
    case "open", "go", "打开":
      return .open(url: rest.isEmpty ? nil : rest, newTab: false)
    default:
      return .open(url: rawArg, newTab: false)
    }
  }
}

extension NativeWorkspace {
  /// Executes `/browser` / `/web` slash commands and short exact browser open/close phrases locally.
  func handleBrowserSlashCommand(_ trimmed: String) -> Bool {
    guard let cmd = ForgeBrowserSlashCommandParser.parse(trimmed) else { return false }
    let store = ForgeBrowserStore.shared
    switch cmd {
    case .open(let url, let newTab):
      draft = ""
      NotificationCenter.default.post(
        name: .forgeOpenBrowserPane,
        object: ForgeBrowserPaneRequest(action: .open, url: url, newTab: newTab)
      )
      return true
    case .close:
      draft = ""
      NotificationCenter.default.post(
        name: .forgeOpenBrowserPane,
        object: ForgeBrowserPaneRequest(action: .close)
      )
      return true
    case .expandFull:
      draft = ""
      NotificationCenter.default.post(
        name: .forgeOpenBrowserPane,
        object: ForgeBrowserPaneRequest(action: .expandFull)
      )
      return true
    case .dockRight:
      draft = ""
      NotificationCenter.default.post(
        name: .forgeOpenBrowserPane,
        object: ForgeBrowserPaneRequest(action: .open)
      )
      return true
    case .back:
      draft = ""
      if let id = store.activeTab?.id { _ = try? store.goBack(tabId: id) }
      NotificationCenter.default.post(
        name: .forgeOpenBrowserPane,
        object: ForgeBrowserPaneRequest(action: .open)
      )
      return true
    case .forward:
      draft = ""
      if let id = store.activeTab?.id { _ = try? store.goForward(tabId: id) }
      NotificationCenter.default.post(
        name: .forgeOpenBrowserPane,
        object: ForgeBrowserPaneRequest(action: .open)
      )
      return true
    case .reload:
      draft = ""
      if let id = store.activeTab?.id { _ = try? store.reload(tabId: id) }
      NotificationCenter.default.post(
        name: .forgeOpenBrowserPane,
        object: ForgeBrowserPaneRequest(action: .open)
      )
      return true
    case .handoffToggle:
      draft = ""
      if let tab = store.activeTab {
        if tab.controlState == .awaitingHandoff {
          _ = try? store.resolveHandoff(tabId: tab.id)
        } else {
          _ = try? store.setControlState(tabId: tab.id, state: .idle)
        }
      }
      NotificationCenter.default.post(
        name: .forgeOpenBrowserPane,
        object: ForgeBrowserPaneRequest(action: .open)
      )
      return true
    case .switchProfile(let profile):
      draft = ""
      NotificationCenter.default.post(
        name: .forgeOpenBrowserPane,
        object: ForgeBrowserPaneRequest(action: .open, profile: profile)
      )
      return true
    case .readPageToBot:
      guard let tabId = store.activeTab?.id else {
        draft = ""
        NotificationCenter.default.post(
          name: .forgeOpenBrowserPane,
          object: ForgeBrowserPaneRequest(action: .open)
        )
        return true
      }
      draft = ""
      Task { @MainActor [weak self] in
        guard let self else { return }
        do {
          let ctx = try await store.extractPageContext(tabId: tabId, maxChars: 3500)
          var parts = ["请基于我当前在 Forge 内置浏览器打开的页面协助分析："]
          if !ctx.title.isEmpty { parts.append("标题：\(ctx.title)") }
          if !ctx.url.isEmpty { parts.append("链接：\(ctx.url)") }
          if !ctx.selection.isEmpty {
            parts.append("选中内容：\n\(ctx.selection)")
          } else {
            let article = try? await store.extractReadableArticle(tabId: tabId, maxChars: 4000)
            let cleaned =
              (article?["text"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let bodyText = cleaned.isEmpty ? ctx.text : cleaned
            if !bodyText.isEmpty {
              parts.append("页面正文节选：\n\(bodyText)")
            }
          }
          self.draft = parts.joined(separator: "\n\n")
          await self.send()
        } catch {
          self.error = "读取浏览器页面失败：\(error.localizedDescription)"
        }
      }
      return true
    }
  }
}
