import AppKit
import ForgeBrowserHost
import SwiftUI

/// Dedicated built-in browser workspace powered by `ForgeBrowserHost` (WKWebView).
/// Observes only `ForgeBrowserStore` to keep UI updates strictly decoupled from `NativeWorkspace`.
struct BrowserWorkspaceView: View {
  @ObservedObject var store: ForgeBrowserStore
  @Binding var sidebarCollapsed: Bool
  var onContinueInBot: ((String) -> Void)? = nil
  @Environment(\.forgeTheme) private var theme
  @State private var errorNotice: String?
  @State private var infoNotice: String?
  @State private var sendingToBot = false
  @State private var findBarShown = false
  @FocusState private var addressFocused: Bool

  var body: some View {
    ForgePageShell(
      title: "",
      showHeaderDivider: true,
      leadingExtra: {
        HStack(spacing: 6) {
          navigationControls
          addressBar
            .layoutPriority(-1)
        }
      },
      trailing: {
        HStack(spacing: 4) {
          if onContinueInBot != nil, store.activeTab != nil {
            Button {
              sendActivePageToBot()
            } label: {
              HStack(spacing: 4) {
                ForgeIcon(systemName: "sparkles", size: 11.5)
                Text(sendingToBot ? L10n.t("browser.workspace.extracting") : L10n.t("browser.workspace.sendToBot"))
                  .font(.system(size: 11.5, weight: .medium))
                  .lineLimit(1)
              }
              .foregroundStyle(theme.ink.primary.color)
              .padding(.horizontal, 8)
              .frame(height: 26)
              .background(theme.surfaces.controlSecondary.color, in: Capsule())
            }
            .buttonStyle(.plain)
            .fixedSize()
            .disabled(sendingToBot)
          }
          ForgeFlatIconButton(systemName: "plus", helpText: L10n.t("browser.workspace.newTabShortcut")) {
            openBlankOrDefaultTab()
          }
          .keyboardShortcut("t", modifiers: .command)
          if store.activeTab != nil {
            BrowserDiagnosticsToolbarButton(store: store, onContinueInBot: onContinueInBot, onNotice: { infoNotice = nil; errorNotice = $0 }, onClearNotices: { errorNotice = nil; infoNotice = nil })
          }
          BrowserPageToolsMenu(
            store: store,
            notice: $errorNotice,
            infoNotice: $infoNotice,
            onToggleFindBar: { findBarShown.toggle() }
          )
          ForgeFlatIconButton(systemName: "sidebar.right", helpText: L10n.t("browser.workspace.switchToDrawer")) {
            ForgeWindowRouter.shared.send(.toggleBrowserSplit)
          }
        }
        .background {
          Group {
            Button("") {
              if store.activeTab != nil { findBarShown.toggle() }
            }
            .keyboardShortcut("f", modifiers: .command)
            Button("") {
              if !store.recentlyClosedTabs.isEmpty {
                runStoreAction { _ = try store.reopenLastClosedTab() }
              }
            }
              .keyboardShortcut("t", modifiers: [.command, .shift])
            Button("") { addressFocused = true }
              .keyboardShortcut("l", modifiers: .command)
            Button("") {
              if let id = store.activeTab?.id {
                runStoreAction { _ = try store.adjustZoom(tabId: id, delta: 0.15) }
              }
            }
            .keyboardShortcut("=", modifiers: .command)
            Button("") {
              if let id = store.activeTab?.id {
                runStoreAction { _ = try store.adjustZoom(tabId: id, delta: -0.15) }
              }
            }
            .keyboardShortcut("-", modifiers: .command)
            Button("") {
              if let id = store.activeTab?.id {
                runStoreAction { _ = try store.adjustZoom(tabId: id, reset: true) }
              }
            }
            .keyboardShortcut("0", modifiers: .command)
          }
          .buttonStyle(.plain)
          .frame(width: 0, height: 0)
          .opacity(0)
        }
      }
    ) {
      VStack(spacing: 0) {
        if !store.tabs.isEmpty {
          tabStrip
          Rectangle()
            .fill(theme.strokes.hairline.color.opacity(0.65))
            .frame(height: 0.5)
        }

        if let active = store.activeTab, active.controlState != .idle {
          controlBanner(for: active)
          Rectangle()
            .fill(theme.strokes.hairline.color.opacity(0.65))
            .frame(height: 0.5)
        }

        if let active = store.activeTab,
          BrowserAuthHintsPresentation.shouldDisplayStrip(
            for: active.controlState,
            authHints: active.authHints
          ),
          let hints = active.authHints
        {
          BrowserAuthHintsStrip(
            hints: hints,
            onDismiss: { errorNotice = nil; infoNotice = nil
              do { _ = try store.setAuthHints(tabId: active.id, authHints: nil) }
              catch { errorNotice = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message } },
            onOpenCredentials: {
              ForgeWindowRouter.shared.openSettings(.credentials)
            },
            onRequestHandoff: { reason in
              errorNotice = nil
              infoNotice = nil
              do {
                _ = try store.requestHandoff(tabId: active.id, reason: reason)
              } catch {
                errorNotice = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
              }
            }
          )
          .id("\(active.id)|\(hints.origin)")
          Rectangle()
            .fill(theme.strokes.hairline.color.opacity(0.65))
            .frame(height: 0.5)
        }

        if findBarShown, store.activeTab != nil {
          BrowserFindBarView(store: store, isPresented: $findBarShown, onNotice: { infoNotice = nil; errorNotice = $0 }, onClearNotices: { errorNotice = nil; infoNotice = nil })
          Rectangle()
            .fill(theme.strokes.hairline.color.opacity(0.65))
            .frame(height: 0.5)
        }

        if let notice = errorNotice ?? infoNotice {
          BrowserNoticeBanner(
            rawNotice: notice,
            isError: errorNotice != nil,
            activePageLabel: store.activeTab.map { $0.title.isEmpty ? $0.url : "\($0.title) (\($0.url))" },
            onAskBot: onContinueInBot,
            onDismiss: {
              self.errorNotice = nil
              self.infoNotice = nil
            }
          )
        }

        if let active = store.activeTab {
          ForgeBrowserWebViewContainer(store: store, tabId: active.id)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .overlay {
              BrowserControlSurfaceOverlay(
                controlState: active.controlState,
                actionSummary: active.lastActionSummary,
                handoffReason: active.handoffReason,
                highlight: active.lastActionHighlight,
                onTakeOver: {
                  errorNotice = nil
                  infoNotice = nil
                  do {
                    _ = try store.setControlState(tabId: active.id, state: .idle)
                  } catch {
                    errorNotice = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
                  }
                },
                onHandBack: {
                  errorNotice = nil
                  infoNotice = nil
                  do {
                    _ = try store.resolveHandoff(tabId: active.id)
                    let label = active.title.isEmpty ? active.url : active.title
                    infoNotice = L10n.t("browser.handoff.resolvedReceipt", label)
                  } catch {
                    errorNotice = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
                  }
                }
              )
            }
        } else {
          emptyBrowserState
        }
      }
    }
    .onAppear { if let active = store.activeTab, store.addressInput.isEmpty { store.addressInput = active.url } }
    .consumePendingBrowserErrorNotice(errorNotice: $errorNotice, infoNotice: $infoNotice)
  }

  private var navigationControls: some View {
    HStack(spacing: 4) {
      ForgeFlatIconButton(systemName: "chevron.left", helpText: L10n.t("browser.workspace.backShortcut")) {
        if let id = store.activeTab?.id {
          runStoreAction { _ = try store.goBack(tabId: id) }
        }
      }
      .keyboardShortcut("[", modifiers: .command)
      .disabled(!(store.activeTab?.canGoBack ?? false))

      ForgeFlatIconButton(systemName: "chevron.right", helpText: L10n.t("browser.workspace.forwardShortcut")) {
        if let id = store.activeTab?.id {
          runStoreAction { _ = try store.goForward(tabId: id) }
        }
      }
      .keyboardShortcut("]", modifiers: .command)
      .disabled(!(store.activeTab?.canGoForward ?? false))

      ForgeFlatIconButton(systemName: "arrow.clockwise", helpText: L10n.t("browser.workspace.reloadShortcut")) {
        if let id = store.activeTab?.id {
          runStoreAction { _ = try store.reload(tabId: id) }
        }
      }
      .keyboardShortcut("r", modifiers: .command)
      .disabled(store.activeTab == nil)
    }
  }

  private var addressBar: some View {
    HStack(spacing: 6) {
      if store.rpcPort != nil {
        Circle()
          .fill(theme.semantic.running.color)
          .frame(width: 6, height: 6)
          .help(L10n.t("browser.workspace.connectedToController"))
      } else {
        ForgeIcon(systemName: "globe", size: 12)
          .foregroundStyle(theme.ink.tertiary.color)
      }
      TextField(L10n.t("browser.workspace.addressPlaceholder"), text: $store.addressInput)
        .focused($addressFocused)
        .textFieldStyle(.plain)
        .font(.system(size: 12.5))
        .foregroundStyle(theme.ink.primary.color)
        .frame(minWidth: 110, idealWidth: 260, maxWidth: 420)
        .onSubmit {
          navigateFromAddressBar()
        }
      if store.activeTab?.isLoading == true {
        ProgressView()
          .controlSize(.mini)
      }
    }
    .padding(.horizontal, 10)
    .frame(height: 28)
    .background(
      theme.surfaces.controlSecondary.color,
      in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous))
  }

  private var tabStrip: some View {
    ForgeScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: 6) {
        ForEach(store.tabs) { tab in
          let selected = store.activeTab?.id == tab.id
          HStack(spacing: 6) {
            if tab.controlState == .awaitingHandoff {
              Circle()
                .fill(theme.semantic.decision.color)
                .frame(width: 6, height: 6)
            } else if tab.controlState == .agentRunning {
              Circle()
                .fill(theme.semantic.running.color)
                .frame(width: 6, height: 6)
            }
            Text(tab.title.isEmpty ? tab.url : tab.title)
              .font(.system(size: 12, weight: selected ? .medium : .regular))
              .foregroundStyle(selected ? theme.ink.primary.color : theme.ink.secondary.color)
              .lineLimit(1)
              .frame(maxWidth: 160, alignment: .leading)
            if tab.profile != "default" {
              Text(tab.profile)
                .font(.system(size: 9.5, weight: .medium))
                .foregroundStyle(theme.ink.tertiary.color)
                .padding(.horizontal, 4)
                .padding(.vertical, 1)
                .background(theme.surfaces.controlSecondary.color, in: Capsule())
            }
            Button {
              runStoreAction { try store.closeTab(tab.id) }
            } label: {
              ForgeIcon(systemName: "xmark", size: 9.5)
                .foregroundStyle(theme.ink.tertiary.color)
                .frame(width: 18, height: 18)
                .forgeHoverFill(cornerRadius: 4)
            }
            .buttonStyle(.plain)
            .help(L10n.t("browser.splitDrawer.closeTab"))
          }
          .padding(.horizontal, 10)
          .frame(height: 28)
          .background(
            selected
              ? theme.surfaces.sidebarSelection.color
              : theme.surfaces.controlSecondary.color.opacity(0.45),
            in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
          )
          .contentShape(Rectangle())
          .onTapGesture {
            errorNotice = nil
            infoNotice = nil
            store.selectTab(tab.id)
          }
          .contextMenu {
            Button(L10n.t("browser.splitDrawer.reload")) {
              runStoreAction { _ = try store.reload(tabId: tab.id) }
            }
            Button(L10n.t("browser.splitDrawer.duplicateTab")) {
              runStoreAction { _ = try store.duplicateTab(tabId: tab.id) }
            }
            Button(L10n.t("browser.splitDrawer.copyLink")) {
              NSPasteboard.general.clearContents()
              NSPasteboard.general.setString(tab.url, forType: .string)
            }
            if let url = URL(string: tab.url), tab.url != "about:blank" {
              Button(L10n.t("browser.workspace.openDefaultBrowser")) { NSWorkspace.shared.open(url) }
            }
            Divider()
            Button(L10n.t("browser.workspace.closeOtherTabs")) {
              runStoreAction {
                var firstError: Error?
                for other in store.tabs where other.id != tab.id {
                  do {
                    try store.closeTab(other.id)
                  } catch {
                    if firstError == nil { firstError = error }
                  }
                }
                if let firstError { throw firstError }
              }
            }
            Button(L10n.t("browser.splitDrawer.closeThisTab")) {
              runStoreAction { try store.closeTab(tab.id) }
            }
          }
        }
      }
      .padding(.horizontal, 12)
      .padding(.vertical, 6)
    }
  }

  private func controlBanner(for tab: ForgeBrowserTabSnapshot) -> some View {
    HStack(spacing: 10) {
      Circle()
        .fill(
          tab.controlState == .awaitingHandoff
            ? theme.semantic.decision.color : theme.semantic.running.color
        )
        .frame(width: 7, height: 7)
      Text(
        tab.controlState == .awaitingHandoff
          ? (tab.handoffReason ?? L10n.t("browser.workspace.awaitingManualLogin"))
          : (tab.lastActionSummary.map { L10n.t("browser.workspace.silentControl", "\($0)") } ?? L10n.t("browser.workspace.silentControlTab"))
      )
      .font(.system(size: 12, weight: .medium))
      .foregroundStyle(theme.ink.primary.color)
      Spacer()
      if tab.controlState == .awaitingHandoff {
        Button(L10n.t("browser.workspace.handBackToForge")) {
          errorNotice = nil
          infoNotice = nil
          do {
            _ = try store.resolveHandoff(tabId: tab.id)
            let label = tab.title.isEmpty ? tab.url : tab.title
            infoNotice = L10n.t("browser.handoff.resolvedReceipt", label)
          } catch {
            errorNotice = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
          }
        }
        .buttonStyle(.plain)
        .font(.system(size: 12, weight: .medium))
        .foregroundStyle(theme.semantic.accent.color)
        .padding(.horizontal, 10)
        .padding(.vertical, 4)
        .background(theme.surfaces.controlSecondary.color, in: Capsule())
      } else {
        Button(L10n.t("browser.splitDrawer.takeOver")) {
          errorNotice = nil
          infoNotice = nil
          do {
            _ = try store.setControlState(tabId: tab.id, state: .idle)
          } catch {
            errorNotice = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
          }
        }
        .buttonStyle(.plain)
        .font(.system(size: 12, weight: .medium))
        .foregroundStyle(theme.ink.secondary.color)
        .padding(.horizontal, 10)
        .padding(.vertical, 4)
        .background(theme.surfaces.controlSecondary.color, in: Capsule())
      }
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 7)
    .background(theme.surfaces.controlSecondary.color.opacity(0.6))
  }

  private var emptyBrowserState: some View {
    VStack(spacing: 12) {
      ForgeIcon(systemName: "globe", size: 28)
        .foregroundStyle(theme.ink.tertiary.color)
      Text(L10n.t("browser.workspace.title"))
        .font(.system(size: 15, weight: .semibold))
        .foregroundStyle(theme.ink.primary.color)
      Text(L10n.t("browser.workspace.emptyDescription"))
        .font(.system(size: 12.5))
        .foregroundStyle(theme.ink.secondary.color)
        .multilineTextAlignment(.center)
        .frame(maxWidth: 420)
      Button {
        openBlankOrDefaultTab()
      } label: {
        Text(L10n.t("browser.splitDrawer.newTab"))
          .font(.system(size: 12.5, weight: .medium))
          .foregroundStyle(theme.ink.primary.color)
          .padding(.horizontal, 14)
          .padding(.vertical, 6)
          .background(theme.surfaces.controlSecondary.color, in: Capsule())
      }
      .buttonStyle(.plain)
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
  }

  private func runStoreAction(_ action: () throws -> Void) {
    errorNotice = nil
    infoNotice = nil
    do {
      try action()
    } catch {
      errorNotice = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
    }
  }

  private func openBlankOrDefaultTab() {
    errorNotice = nil
    infoNotice = nil
    do {
      _ = try store.openTab(urlString: "about:blank", background: false)
      store.addressInput = ""
      addressFocused = true
    } catch {
      errorNotice = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
    }
  }

  private func navigateFromAddressBar() {
    errorNotice = nil
    infoNotice = nil
    let raw = store.addressInput.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !raw.isEmpty else { return }
    guard let resolved = ForgeBrowserURLPolicy.resolveOmniboxInput(raw) else {
      errorNotice = ForgeBridgeErrorLocalizer.presentableNotice(
        ForgeBrowserError.invalidURL(raw).localizedDescription
      ).message
      return
    }
    let target = resolved.absoluteString
    if let tabId = store.activeTab?.id {
      Task {
        do {
          _ = try await store.navigate(tabId: tabId, urlString: target, waitUntilLoad: false)
        } catch {
          errorNotice = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
        }
      }
    } else {
      do {
        _ = try store.openTab(urlString: target, background: false)
      } catch {
        errorNotice = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      }
    }
  }

  private func sendActivePageToBot() {
    guard let tabId = store.activeTab?.id, let onContinueInBot else { return }
    sendingToBot = true
    errorNotice = nil
    infoNotice = nil
    Task {
      defer { sendingToBot = false }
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
        onContinueInBot(parts.joined(separator: "\n\n"))
      } catch {
        errorNotice = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      }
    }
  }

}


struct BrowserNoticeBanner: View {
  let rawNotice: String
  let isError: Bool
  var activePageLabel: String? = nil
  var onAskBot: ((String) -> Void)? = nil
  let onDismiss: () -> Void
  @State private var copied = false
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    let localized = ForgeBridgeErrorLocalizer.presentableNotice(rawNotice)
    HStack(spacing: 8) {
      Text(localized.message)
        .font(.system(size: 11.5))
        .foregroundStyle(isError ? theme.semantic.failed.color : theme.semantic.delivered.color)
        .lineLimit(2)
        .textSelection(.enabled)
      Spacer(minLength: 6)
      if isError {
        if let onAskBot {
          Button(L10n.t("browser.notice.askBot")) {
            let page = activePageLabel ?? "about:blank"
            onAskBot(L10n.t("browser.notice.askBotPrompt", page, localized.diagnosticDetail ?? rawNotice))
          }
          .buttonStyle(.plain)
          .font(.system(size: 11, weight: .medium))
          .foregroundStyle(theme.semantic.accent.color)
        }
        Button(L10n.t(copied ? "notice.copied" : "notice.copyDiagnostics")) {
          NSPasteboard.general.clearContents()
          NSPasteboard.general.setString(localized.diagnosticDetail ?? rawNotice, forType: .string)
          copied = true
        }
        .buttonStyle(.plain)
        .font(.system(size: 11, weight: .medium))
        .foregroundStyle(theme.ink.secondary.color)
      }
      Button(L10n.t("botComposerRouting.close")) {
        copied = false
        onDismiss()
      }
      .buttonStyle(.plain)
      .font(.system(size: 11, weight: .medium))
      .foregroundStyle(theme.ink.secondary.color)
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 6)
    .background(theme.surfaces.controlSecondary.color)
  }
}

/// Cursor/Gemini-inspired non-blocking visual indicator rendered over an active browser surface
/// when the assistant is controlling the page or waiting for human takeover.
struct BrowserControlSurfaceOverlay: View {
  let controlState: ForgeBrowserControlState
  var actionSummary: String? = nil
  var handoffReason: String? = nil
  var highlight: ForgeBrowserActionHighlight? = nil
  var onTakeOver: (() -> Void)? = nil
  var onHandBack: (() -> Void)? = nil
  @State private var pulsing = false
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private var trimmedDetail: String? {
    let raw = controlState == .awaitingHandoff ? handoffReason : actionSummary
    guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
      return nil
    }
    return trimmed
  }

  private var activeHighlight: ForgeBrowserActionHighlight? {
    guard controlState == .agentRunning, let highlight, highlight.isValidRect else { return nil }
    return highlight
  }

  var body: some View {
    if controlState != .idle {
      let isHandoff = controlState == .awaitingHandoff
      let tint = isHandoff ? theme.semantic.decision.color : theme.semantic.accent.color
      let labelKey = isHandoff
        ? "browser.overlay.awaitingTakeover"
        : "browser.overlay.agentControlling"
      let baseLabel = L10n.t(labelKey)
      let accessibilityText = trimmedDetail.map { "\(baseLabel): \($0)" } ?? baseLabel

      ZStack(alignment: .topTrailing) {
        if let target = activeHighlight {
          GeometryReader { proxy in
            let w = max(20, CGFloat(target.width) * proxy.size.width + 6)
            let h = max(20, CGFloat(target.height) * proxy.size.height + 6)
            let cx = min(max(CGFloat(target.x + target.width / 2) * proxy.size.width, w / 2), max(w / 2, proxy.size.width - w / 2))
            let cy = min(max(CGFloat(target.y + target.height / 2) * proxy.size.height, h / 2), max(h / 2, proxy.size.height - h / 2))

            ZStack {
              RoundedRectangle(cornerRadius: 6, style: .continuous)
                .strokeBorder(tint.opacity(0.9), lineWidth: 2)
                .background(tint.opacity(0.08), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                .frame(width: w, height: h)

              if !reduceMotion {
                Circle()
                  .stroke(tint.opacity(pulsing ? 0.0 : 0.72), lineWidth: 2)
                  .frame(width: pulsing ? 36 : 14, height: pulsing ? 36 : 14)
              }

              Text(target.intentLabel)
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(Color.white)
                .lineLimit(1)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(tint, in: RoundedRectangle(cornerRadius: 4, style: .continuous))
                .offset(y: cy < 28 ? (h / 2 + 12) : -(h / 2 + 12))
            }
            .position(x: cx, y: cy)
          }
          .allowsHitTesting(false)
        }

        RoundedRectangle(cornerRadius: 8, style: .continuous)
          .strokeBorder(
            tint.opacity(pulsing && !isHandoff ? 0.85 : 0.62),
            lineWidth: isHandoff ? 2.5 : 2
          )
          .shadow(color: tint.opacity(0.28), radius: pulsing && !isHandoff ? 8 : 4)
          .padding(1.5)
          .allowsHitTesting(false)

        HStack(spacing: 6) {
          Circle()
            .fill(tint)
            .frame(width: 6.5, height: 6.5)
            .opacity(pulsing && !isHandoff ? 0.45 : 1)
          Text(baseLabel)
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          if let detail = trimmedDetail {
            Rectangle()
              .fill(theme.strokes.hairline.color.opacity(0.8))
              .frame(width: 0.75, height: 11)
            Text(detail)
              .font(.system(size: 11, weight: .regular))
              .foregroundStyle(theme.ink.secondary.color)
              .lineLimit(1)
              .truncationMode(.tail)
              .frame(maxWidth: 200, alignment: .leading)
          }
          if isHandoff, let onHandBack {
            Button(L10n.t("browser.splitDrawer.handBack"), action: onHandBack)
              .buttonStyle(.plain)
              .font(.system(size: 10.5, weight: .semibold))
              .foregroundStyle(tint)
              .padding(.horizontal, 7)
              .padding(.vertical, 2)
              .background(tint.opacity(0.14), in: Capsule())
              .accessibilityIdentifier("browser.overlay.handBackButton")
          } else if !isHandoff, let onTakeOver {
            Button(L10n.t("browser.splitDrawer.takeOver"), action: onTakeOver)
              .buttonStyle(.plain)
              .font(.system(size: 10.5, weight: .semibold))
              .foregroundStyle(theme.ink.primary.color)
              .padding(.horizontal, 7)
              .padding(.vertical, 2)
              .background(theme.surfaces.controlSecondary.color, in: Capsule())
              .accessibilityIdentifier("browser.overlay.takeOverButton")
          }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 5)
        .background(
          theme.surfaces.cardElevated.color.opacity(0.94),
          in: Capsule()
        )
        .overlay(
          Capsule().strokeBorder(tint.opacity(0.45), lineWidth: 0.75)
        )
        .shadow(color: Color.black.opacity(theme.isDark ? 0.25 : 0.08), radius: 6, y: 2)
        .padding(10)
        .allowsHitTesting(onTakeOver != nil || onHandBack != nil)
      }
      .accessibilityElement(children: .contain)
      .accessibilityLabel(accessibilityText)
      .accessibilityIdentifier("browser.controlSurfaceOverlay")
      .onAppear {
        syncPulseAnimation(for: controlState)
      }
      .onChange(of: controlState) { next in
        syncPulseAnimation(for: next)
      }
      .onChange(of: reduceMotion) { _ in
        syncPulseAnimation(for: controlState)
      }
    }
  }

  private func syncPulseAnimation(for state: ForgeBrowserControlState) {
    if state == .agentRunning && !reduceMotion {
      withAnimation(.easeInOut(duration: 1.15).repeatForever(autoreverses: true)) {
        pulsing = true
      }
    } else {
      var transaction = Transaction()
      transaction.disablesAnimations = true
      withTransaction(transaction) {
        pulsing = false
      }
    }
  }
}
