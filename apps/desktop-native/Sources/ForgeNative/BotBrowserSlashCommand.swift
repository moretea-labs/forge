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
    L10n.t("bot.browser.open"), L10n.t("bot.browser.openBuiltIn"), L10n.t("bot.browser.openRight"), L10n.t("bot.browser.openSplit"), L10n.t("bot.browser.split"), "open browser",
  ]
  private static let exactClosePhrases: Set<String> = [
    L10n.t("bot.browser.close"), L10n.t("bot.browser.collapse"), L10n.t("bot.browser.hide"), L10n.t("bot.browser.closeRight"), L10n.t("bot.browser.collapseRight"), "close browser", "hide browser",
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
    let isParenInvocation: Bool
    if lower == "/browser" || lower.hasPrefix("/browser ") {
      prefixLength = 8
      isParenInvocation = false
    } else if lower.hasPrefix("/browser(") || lower.hasPrefix("/browser（") {
      prefixLength = 8
      isParenInvocation = true
    } else if lower == "/web" || lower.hasPrefix("/web ") {
      prefixLength = 4
      isParenInvocation = false
    } else if lower.hasPrefix("/web(") || lower.hasPrefix("/web（") {
      prefixLength = 4
      isParenInvocation = true
    } else {
      return nil
    }

    var rawArg = String(trimmed.dropFirst(prefixLength))
      .trimmingCharacters(in: .whitespacesAndNewlines)
    if isParenInvocation {
      rawArg = ForgeSubsSlashCommandParser.unwrapOuterParens(rawArg)
    }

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
    self.error = nil
    let store = ForgeBrowserStore.shared
    switch cmd {
    case .open(let url, let newTab):
      draft = ""
      ForgeWindowRouter.shared.openBrowserPane(
        ForgeBrowserPaneRequest(action: .open, url: url, newTab: newTab))
      return true
    case .close:
      draft = ""
      ForgeWindowRouter.shared.openBrowserPane(ForgeBrowserPaneRequest(action: .close))
      return true
    case .expandFull:
      draft = ""
      ForgeWindowRouter.shared.openBrowserPane(ForgeBrowserPaneRequest(action: .expandFull))
      return true
    case .dockRight:
      draft = ""
      ForgeWindowRouter.shared.openBrowserPane(ForgeBrowserPaneRequest(action: .open))
      return true
    case .back:
      draft = ""
      if let id = store.activeTab?.id {
        do {
          _ = try store.goBack(tabId: id)
        } catch {
          self.error = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
        }
      }
      ForgeWindowRouter.shared.openBrowserPane(ForgeBrowserPaneRequest(action: .open))
      return true
    case .forward:
      draft = ""
      if let id = store.activeTab?.id {
        do {
          _ = try store.goForward(tabId: id)
        } catch {
          self.error = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
        }
      }
      ForgeWindowRouter.shared.openBrowserPane(ForgeBrowserPaneRequest(action: .open))
      return true
    case .reload:
      draft = ""
      if let id = store.activeTab?.id {
        do {
          _ = try store.reload(tabId: id)
        } catch {
          self.error = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
        }
      }
      ForgeWindowRouter.shared.openBrowserPane(ForgeBrowserPaneRequest(action: .open))
      return true
    case .handoffToggle:
      draft = ""
      if let tab = store.activeTab {
        do {
          if tab.controlState == .awaitingHandoff {
            _ = try store.resolveHandoff(tabId: tab.id)
          } else {
            _ = try store.setControlState(tabId: tab.id, state: .idle)
          }
        } catch {
          self.error = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
        }
      }
      ForgeWindowRouter.shared.openBrowserPane(ForgeBrowserPaneRequest(action: .open))
      return true
    case .switchProfile(let profile):
      draft = ""
      ForgeWindowRouter.shared.openBrowserPane(
        ForgeBrowserPaneRequest(action: .open, profile: profile))
      return true
    case .readPageToBot:
      guard let tabId = store.activeTab?.id else {
        draft = ""
        ForgeWindowRouter.shared.openBrowserPane(ForgeBrowserPaneRequest(action: .open))
        return true
      }
      draft = ""
      Task { @MainActor [weak self] in
        guard let self else { return }
        do {
          let ctx = try await store.extractPageContext(tabId: tabId, maxChars: 3500)
          var parts = [L10n.t("bot.browser.analyzeCurrentPagePrompt")]
          if !ctx.title.isEmpty { parts.append(L10n.t("bot.browser.pageTitle", "\(ctx.title)")) }
          if !ctx.url.isEmpty { parts.append(L10n.t("bot.browser.pageUrl", "\(ctx.url)")) }
          if !ctx.selection.isEmpty {
            parts.append(L10n.t("bot.browser.selectedContent", "\(ctx.selection)"))
          } else {
            let article = try? await store.extractReadableArticle(tabId: tabId, maxChars: 4000)
            let cleaned =
              (article?["text"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let bodyText = cleaned.isEmpty ? ctx.text : cleaned
            if !bodyText.isEmpty {
              parts.append(L10n.t("bot.browser.pageBodyExcerpt", "\(bodyText)"))
            }
          }
          self.draft = parts.joined(separator: "\n\n")
          await self.send()
        } catch {
          self.error = L10n.t(
            "bot.browser.readPageFailed",
            ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
          )
        }
      }
      return true
    }
  }
}
