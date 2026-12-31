import AppKit
import ForgeBrowserHost
import SwiftUI

/// Compact top-right header toggle button placed in Bot/Agent content headers (Manus / Cursor / Claude style).
/// Observes only `ForgeBrowserStore.shared` so parent views stay decoupled.
struct BrowserPaneHeaderToggleButton: View {
  @ObservedObject private var store = ForgeBrowserStore.shared
  @ObservedObject private var router = ForgeWindowRouter.shared
  @Environment(\.forgeTheme) private var theme

  private var isOpen: Bool { router.activeRightRailPane == .browser }
  private var hasHandoff: Bool { store.pendingHandoffCount > 0 }
  private var isAgentRunning: Bool {
    store.tabs.contains(where: { $0.controlState == .agentRunning })
  }

  var body: some View {
    Button {
      ForgeWindowRouter.shared.send(.toggleBrowserSplit)
    } label: {
      ZStack(alignment: .topTrailing) {
        ForgeIcon(systemName: "globe", size: 13)
          .foregroundStyle(
            hasHandoff
              ? theme.semantic.decision.color
              : (isOpen ? theme.ink.primary.color : theme.ink.secondary.color)
          )
          .frame(width: 26, height: 26)
          .background(
            isOpen ? theme.surfaces.controlSecondary.color.opacity(0.85) : Color.clear,
            in: RoundedRectangle(cornerRadius: 6, style: .continuous)
          )
          .forgeHoverFill(cornerRadius: 6)
        if hasHandoff || isAgentRunning {
          Circle()
            .fill(hasHandoff ? theme.semantic.decision.color : theme.semantic.running.color)
            .frame(width: 6, height: 6)
            .offset(x: -2, y: 2)
        }
      }
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .help(hasHandoff ? L10n.t("browser.splitDrawerSlot.awaitingTakeover") : L10n.t("browser.splitDrawerSlot.toggleDrawer"))
    .accessibilityLabel(hasHandoff ? L10n.t("browser.splitDrawerSlot.awaitingTakeover") : L10n.t("browser.splitDrawerSlot.toggleDrawer"))
    .accessibilityIdentifier("content.header.browserPaneToggle")
  }
}

/// Self-contained shell slot that hosts `BrowserSplitDrawerView` and handles `.forgeToggleBrowserSplit`
/// and `.forgeOpenBrowserPane` notifications from sidebar, headers, shortcuts, and `/browser` commands.
struct BrowserSplitDrawerSlot: View {
  private let browserStore = ForgeBrowserStore.shared
  @Binding var isOpen: Bool
  let destination: DetaillessDestination
  let isSettingsSurface: Bool
  let reduceMotion: Bool
  var maxAvailableWidth: CGFloat? = nil
  let onSelectDestination: (DetaillessDestination) -> Void
  var onRestorePreviousDestination: (() -> Void)? = nil
  let onContinueInBot: (String) -> Void
  @State private var lastPendingHandoffCount = 0

  var body: some View {
    Group {
      if isOpen && destination != .browser && !isSettingsSurface {
        BrowserSplitDrawerView(
          store: ForgeBrowserStore.shared,
          onExpandFull: {
            isOpen = false
            onSelectDestination(.browser)
          },
          onClose: {
            withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
              isOpen = false
            }
          },
          maxAvailableWidth: maxAvailableWidth,
          onContinueInBot: onContinueInBot
        )
        .transition(reduceMotion ? .identity : .move(edge: .trailing).combined(with: .opacity))
      }
    }
    .onReceive(ForgeWindowRouter.shared.routes) { route in
      switch route {
      case .toggleBrowserSplit:
        handlePaneRequest(ForgeBrowserPaneRequest(action: .toggle))
      case .openBrowserPane(let req):
        handlePaneRequest(req)
      default:
        break
      }
    }
    .onReceive(ForgeBrowserStore.shared.$tabs.dropFirst()) { tabs in
      let nextCount = tabs.filter { $0.controlState == .awaitingHandoff }.count
      let prevCount = lastPendingHandoffCount
      if nextCount != prevCount {
        lastPendingHandoffCount = nextCount
      }
      guard nextCount > prevCount, destination != .browser, !isSettingsSurface else { return }
      if let handoffTab = tabs.first(where: { $0.controlState == .awaitingHandoff }) {
        browserStore.selectedTabId = handoffTab.id
      }
      withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
        isOpen = true
      }
    }
  }

  private func handlePaneRequest(_ req: ForgeBrowserPaneRequest) {
    if let profile = req.profile?.trimmingCharacters(in: .whitespacesAndNewlines), !profile.isEmpty {
      browserStore.activeProfile = profile
    }
    let restorePrevious: () -> Void = {
      if let onRestorePreviousDestination {
        onRestorePreviousDestination()
      } else {
        onSelectDestination(.bot)
      }
    }
    switch req.action {
    case .close:
      withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
        isOpen = false
      }
      if destination == .browser {
        restorePrevious()
      }
    case .expandFull:
      isOpen = false
      onSelectDestination(.browser)
    case .toggle:
      if destination == .browser {
        restorePrevious()
        withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
          isOpen = true
        }
      } else if isSettingsSurface {
        restorePrevious()
        withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
          isOpen = true
        }
      } else {
        withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
          isOpen.toggle()
        }
      }
    case .open:
      if destination == .browser {
        applyNavigationIfNeeded(req)
        return
      }
      if isSettingsSurface {
        restorePrevious()
      }
      withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
        isOpen = true
      }
      applyNavigationIfNeeded(req)
    }
  }

  static func localizedNavigationError(
    _ error: Error,
    language: ForgeAppLanguage = L10n.currentLanguage
  ) -> String {
    ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription, language: language).message
  }

  private func applyNavigationIfNeeded(_ req: ForgeBrowserPaneRequest) {
    let raw = req.url?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    if !raw.isEmpty {
      guard let resolved = ForgeBrowserURLPolicy.resolveOmniboxInput(raw)?.absoluteString else {
        ForgeWindowRouter.shared.pendingBrowserErrorNotice =
          Self.localizedNavigationError(ForgeBrowserError.invalidURL(raw))
        return
      }
      ForgeWindowRouter.shared.pendingBrowserErrorNotice = nil
      if !req.newTab,
        let existing = browserStore.tabs.first(where: {
          $0.url.trimmingCharacters(in: .whitespacesAndNewlines)
            .caseInsensitiveCompare(resolved) == .orderedSame
        })
      {
        browserStore.selectedTabId = existing.id
        return
      }
      if req.newTab || browserStore.activeTab == nil {
        do {
          _ = try browserStore.openTab(urlString: resolved, background: false)
        } catch {
          ForgeWindowRouter.shared.pendingBrowserErrorNotice =
            Self.localizedNavigationError(error)
        }
      } else if let tabId = browserStore.activeTab?.id {
        Task { @MainActor in
          do {
            _ = try await browserStore.navigate(
              tabId: tabId, urlString: resolved, waitUntilLoad: false)
          } catch {
            ForgeWindowRouter.shared.pendingBrowserErrorNotice =
              Self.localizedNavigationError(error)
          }
        }
      }
    } else if req.newTab {
      ForgeWindowRouter.shared.pendingBrowserErrorNotice = nil
      do {
        _ = try browserStore.openTab(urlString: "about:blank", background: false)
        browserStore.addressInput = ""
      } catch {
        ForgeWindowRouter.shared.pendingBrowserErrorNotice =
          Self.localizedNavigationError(error)
      }
    }
  }
}

extension View {
  func consumePendingBrowserErrorNotice(
    errorNotice: Binding<String?>,
    infoNotice: Binding<String?>
  ) -> some View {
    onReceive(ForgeWindowRouter.shared.$pendingBrowserErrorNotice) { pending in
      guard let pending, !pending.isEmpty else { return }
      infoNotice.wrappedValue = nil
      errorNotice.wrappedValue = pending
      Task { @MainActor in
        if ForgeWindowRouter.shared.pendingBrowserErrorNotice == pending {
          ForgeWindowRouter.shared.pendingBrowserErrorNotice = nil
        }
      }
    }
  }
}
