import AppKit
import ForgeBrowserHost
import SwiftUI

/// Agent-style right-side browser pane docked to the trailing edge of the active content surface.
/// Single compact 40pt chrome (no double header), draggable left edge resize handle,
/// live agent/handoff banner, tab strip, omnibox, and one-click promote to fullscreen.
struct BrowserSplitDrawerView: View {
  @ObservedObject var store: ForgeBrowserStore
  let onExpandFull: () -> Void
  let onClose: () -> Void
  var maxAvailableWidth: CGFloat? = nil
  var onContinueInBot: ((String) -> Void)? = nil
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @SceneStorage("forge.v3.browserSplitWidth") private var drawerWidth: Double = ForgePaneWidthSpec.browser.defaultWidth
  @State private var findBarShown = false
  @State private var sendingToBot = false
  @State private var errorNotice: String?
  @State private var infoNotice: String?
  @FocusState private var addressFocused: Bool

  private var dynamicUpper: Double {
    max(0, min(ForgePaneWidthSpec.browser.maxWidth, Double(maxAvailableWidth ?? ForgePaneWidthSpec.browser.maxWidth)))
  }

  private var clampedWidth: CGFloat {
    let safeMin = min(ForgePaneWidthSpec.browser.minWidth, dynamicUpper)
    return CGFloat(min(max(drawerWidth, safeMin), dynamicUpper))
  }

  var body: some View {
    HStack(spacing: 0) {
      resizeHandle
      VStack(spacing: 0) {
        compactTopChrome
        Rectangle()
          .fill(theme.strokes.hairline.color.opacity(0.75))
          .frame(height: 0.5)

        if !store.tabs.isEmpty {
          compactTabStrip
          Rectangle()
            .fill(theme.strokes.hairline.color.opacity(0.6))
            .frame(height: 0.5)
        }

        if let active = store.activeTab, active.controlState != .idle {
          compactControlBanner(for: active)
          Rectangle()
            .fill(theme.strokes.hairline.color.opacity(0.6))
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
            onDismiss: {
              errorNotice = nil
              infoNotice = nil
              do {
                _ = try store.setAuthHints(tabId: active.id, authHints: nil)
              } catch {
                errorNotice = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
              }
            },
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
            .fill(theme.strokes.hairline.color.opacity(0.6))
            .frame(height: 0.5)
        }

        if findBarShown, store.activeTab != nil {
          BrowserFindBarView(
            store: store,
            isPresented: $findBarShown,
            onNotice: {
              infoNotice = nil
              errorNotice = $0
            },
            onClearNotices: {
              errorNotice = nil
              infoNotice = nil
            }
          )
          Rectangle()
            .fill(theme.strokes.hairline.color.opacity(0.6))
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
          compactEmptyState
        }
      }
      .frame(width: clampedWidth)
      .frame(maxHeight: .infinity)
      .background(theme.surfaces.canvasOpaque.color)
    }
    .onAppear {
      if let active = store.activeTab, store.addressInput.isEmpty {
        store.addressInput = active.url
      }
    }
    .consumePendingBrowserErrorNotice(errorNotice: $errorNotice, infoNotice: $infoNotice)
  }

  private var resizeHandle: some View {
    ForgeSplitHandle(
      width: $drawerWidth,
      edge: .leading,
      spec: .browser,
      dynamicMaxWidth: dynamicUpper,
      showHairline: true,
      tooltipKey: "browser.splitDrawer.resizeHint"
    )
  }

  private var compactTopChrome: some View {
    HStack(spacing: 4) {
      ForgeFlatIconButton(systemName: "chevron.left", helpText: L10n.t("browser.splitDrawer.back")) {
        if let id = store.activeTab?.id {
          runStoreAction { _ = try store.goBack(tabId: id) }
        }
      }
      .disabled(!(store.activeTab?.canGoBack ?? false))

      ForgeFlatIconButton(systemName: "chevron.right", helpText: L10n.t("browser.splitDrawer.forward")) {
        if let id = store.activeTab?.id {
          runStoreAction { _ = try store.goForward(tabId: id) }
        }
      }
      .disabled(!(store.activeTab?.canGoForward ?? false))

      ForgeFlatIconButton(systemName: "arrow.clockwise", helpText: L10n.t("common.refresh")) {
        if let id = store.activeTab?.id {
          runStoreAction { _ = try store.reload(tabId: id) }
        }
      }
      .disabled(store.activeTab == nil)

      HStack(spacing: 5) {
        Circle()
          .fill(
            store.pendingHandoffCount > 0
              ? theme.semantic.decision.color
              : (store.rpcPort != nil ? theme.semantic.running.color : theme.ink.tertiary.color)
          )
          .frame(width: 6, height: 6)
        TextField(L10n.t("browser.splitDrawer.addressPlaceholder"), text: $store.addressInput)
          .focused($addressFocused)
          .textFieldStyle(.plain)
          .font(.system(size: 12))
          .foregroundStyle(theme.ink.primary.color)
          .onSubmit { navigateFromOmnibox() }
        if store.activeTab?.isLoading == true {
          ProgressView().controlSize(.mini)
        }
      }
      .padding(.horizontal, 8)
      .frame(minWidth: 72, maxWidth: .infinity)
      .frame(height: 26)
      .background(
        theme.surfaces.controlSecondary.color,
        in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
      )
      .layoutPriority(-1)

      if onContinueInBot != nil, store.activeTab != nil {
        ForgeFlatIconButton(
          systemName: "sparkles",
          helpText: sendingToBot ? L10n.t("browser.splitDrawer.extractingPage") : L10n.t("browser.splitDrawer.extractToBot")
        ) {
          sendActivePageToBot()
        }
        .disabled(sendingToBot)
      }

      if store.activeTab != nil {
        BrowserDiagnosticsToolbarButton(
          store: store,
          onContinueInBot: onContinueInBot,
          onNotice: {
            infoNotice = nil
            errorNotice = $0
          },
          onClearNotices: {
            errorNotice = nil
            infoNotice = nil
          }
        )
        BrowserPageToolsMenu(
          store: store,
          notice: $errorNotice,
          infoNotice: $infoNotice,
          onToggleFindBar: { findBarShown.toggle() }
        )
      }

      ForgeFlatIconButton(
        systemName: "arrow.up.left.and.arrow.down.right",
        helpText: L10n.t("browser.splitDrawer.expandFullScreen")
      ) {
        onExpandFull()
      }

      ForgeFlatIconButton(systemName: "xmark", helpText: L10n.t("browser.splitDrawer.collapseDrawer")) {
        onClose()
      }
    }
    .padding(.horizontal, 8)
    .frame(height: 44)
  }

  private var compactTabStrip: some View {
    ForgeScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: 5) {
        ForEach(store.tabs) { tab in
          let selected = store.activeTab?.id == tab.id
          HStack(spacing: 5) {
            if tab.controlState == .awaitingHandoff {
              Circle().fill(theme.semantic.decision.color).frame(width: 6, height: 6)
            } else if tab.controlState == .agentRunning {
              Circle().fill(theme.semantic.running.color).frame(width: 6, height: 6)
            }
            Text(tab.title.isEmpty ? tab.url : tab.title)
              .font(.system(size: 11.5, weight: selected ? .medium : .regular))
              .foregroundStyle(selected ? theme.ink.primary.color : theme.ink.secondary.color)
              .lineLimit(1)
              .frame(maxWidth: 132, alignment: .leading)
            Button {
              runStoreAction { try store.closeTab(tab.id) }
            } label: {
              ForgeIcon(systemName: "xmark", size: 9)
                .foregroundStyle(theme.ink.tertiary.color)
                .frame(width: 16, height: 16)
                .forgeHoverFill(cornerRadius: 4)
            }
            .buttonStyle(.plain)
            .help(L10n.t("browser.splitDrawer.closeTab"))
          }
          .padding(.horizontal, 8)
          .frame(height: 24)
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
            Divider()
            Button(L10n.t("browser.splitDrawer.closeThisTab")) {
              runStoreAction { try store.closeTab(tab.id) }
            }
          }
        }
        ForgeFlatIconButton(systemName: "plus", helpText: L10n.t("browser.splitDrawer.newTab")) {
          openNewTab()
        }
      }
      .padding(.horizontal, 8)
      .padding(.vertical, 5)
    }
  }

  private func compactControlBanner(for tab: ForgeBrowserTabSnapshot) -> some View {
    HStack(spacing: 8) {
      Circle()
        .fill(
          tab.controlState == .awaitingHandoff
            ? theme.semantic.decision.color : theme.semantic.running.color
        )
        .frame(width: 6.5, height: 6.5)
      Text(
        tab.controlState == .awaitingHandoff
          ? (tab.handoffReason ?? L10n.t("browser.splitDrawer.awaitingManualLogin"))
          : (tab.lastActionSummary.map { L10n.t("browser.splitDrawer.agentControlling", "\($0)") } ?? L10n.t("browser.splitDrawer.agentControllingTab"))
      )
      .font(.system(size: 11.5, weight: .medium))
      .foregroundStyle(theme.ink.primary.color)
      .lineLimit(1)
      Spacer(minLength: 4)
      if tab.controlState == .awaitingHandoff {
        Button(L10n.t("browser.splitDrawer.handBack")) {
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
        .font(.system(size: 11, weight: .medium))
        .foregroundStyle(theme.semantic.accent.color)
        .padding(.horizontal, 8)
        .padding(.vertical, 3)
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
        .font(.system(size: 11, weight: .medium))
        .foregroundStyle(theme.ink.secondary.color)
        .padding(.horizontal, 8)
        .padding(.vertical, 3)
        .background(theme.surfaces.controlSecondary.color, in: Capsule())
      }
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 6)
    .background(theme.surfaces.controlSecondary.color.opacity(0.6))
  }

  private var compactEmptyState: some View {
    VStack(spacing: 12) {
      ForgeIcon(systemName: "globe", size: 24)
        .foregroundStyle(theme.ink.tertiary.color)
      Text(L10n.t("browser.splitDrawer.title"))
        .font(.system(size: 14, weight: .semibold))
        .foregroundStyle(theme.ink.primary.color)
      Text(L10n.t("browser.splitDrawer.emptyHint"))
        .font(.system(size: 12))
        .foregroundStyle(theme.ink.secondary.color)
        .multilineTextAlignment(.center)
        .frame(maxWidth: 300)
      Button {
        openNewTab()
      } label: {
        Text(L10n.t("browser.splitDrawer.newTab"))
          .font(.system(size: 12, weight: .medium))
          .foregroundStyle(theme.ink.primary.color)
          .padding(.horizontal, 12)
          .padding(.vertical, 5)
          .background(theme.surfaces.controlSecondary.color, in: Capsule())
      }
      .buttonStyle(.plain)
    }
    .padding(20)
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

  private func openNewTab() {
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

  private func navigateFromOmnibox() {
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
          if !bodyText.isEmpty { parts.append(L10n.t("bot.browser.pageBodyExcerpt", "\(bodyText)")) }
        }
        onContinueInBot(parts.joined(separator: "\n\n"))
      } catch {
        errorNotice = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      }
    }
  }
}
