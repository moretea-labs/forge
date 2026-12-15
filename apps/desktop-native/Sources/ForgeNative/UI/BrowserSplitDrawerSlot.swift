import AppKit
import ForgeBrowserHost
import SwiftUI

/// Compact top-right header toggle button placed in Bot/Agent content headers (Manus / Cursor / Claude style).
/// Observes only `ForgeBrowserStore.shared` so parent views stay decoupled.
struct BrowserPaneHeaderToggleButton: View {
  @ObservedObject private var store = ForgeBrowserStore.shared
  @Environment(\.forgeTheme) private var theme

  private var hasHandoff: Bool { store.pendingHandoffCount > 0 }
  private var isAgentRunning: Bool {
    store.tabs.contains(where: { $0.controlState == .agentRunning })
  }

  var body: some View {
    Button {
      NotificationCenter.default.post(name: .forgeToggleBrowserSplit, object: nil)
    } label: {
      ZStack(alignment: .topTrailing) {
        ForgeIcon(systemName: "globe", size: 13)
          .foregroundStyle(hasHandoff ? theme.semantic.decision.color : theme.ink.secondary.color)
          .frame(width: 26, height: 26)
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
    .help(hasHandoff ? "内置浏览器等待接管 (⌘⇧B)" : "打开 / 收起右侧浏览器栏 (⌘⇧B)")
    .accessibilityIdentifier("content.header.browserPaneToggle")
  }
}

/// Self-contained shell slot that hosts `BrowserSplitDrawerView` and handles `.forgeToggleBrowserSplit`
/// and `.forgeOpenBrowserPane` notifications from sidebar, headers, shortcuts, and `/browser` commands.
struct BrowserSplitDrawerSlot: View {
  @ObservedObject private var browserStore = ForgeBrowserStore.shared
  @Binding var isOpen: Bool
  let destination: DetaillessDestination
  let isSettingsSurface: Bool
  let reduceMotion: Bool
  let onSelectDestination: (DetaillessDestination) -> Void
  let onContinueInBot: (String) -> Void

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
          onContinueInBot: onContinueInBot
        )
        .transition(reduceMotion ? .identity : .move(edge: .trailing).combined(with: .opacity))
      }
    }
    .onReceive(NotificationCenter.default.publisher(for: .forgeToggleBrowserSplit)) { _ in
      handlePaneRequest(ForgeBrowserPaneRequest(action: .toggle))
    }
    .onReceive(NotificationCenter.default.publisher(for: .forgeOpenBrowserPane)) { note in
      let req = (note.object as? ForgeBrowserPaneRequest) ?? ForgeBrowserPaneRequest(action: .open)
      handlePaneRequest(req)
    }
    .onChange(of: browserStore.pendingHandoffCount) { nextCount in
      guard nextCount > 0, destination != .browser, !isSettingsSurface else { return }
      if let handoffTab = browserStore.tabs.first(where: { $0.controlState == .awaitingHandoff }) {
        browserStore.selectedTabId = handoffTab.id
      }
      withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
        isOpen = true
      }
    }
  }

  private func handlePaneRequest(_ req: ForgeBrowserPaneRequest) {
    if let profile = req.profile, !profile.isEmpty {
      browserStore.activeProfile = profile
    }
    switch req.action {
    case .close:
      withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
        isOpen = false
      }
      if destination == .browser {
        onSelectDestination(.bot)
      }
    case .expandFull:
      isOpen = false
      onSelectDestination(.browser)
    case .toggle:
      if destination == .browser || isSettingsSurface {
        onSelectDestination(.bot)
        withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
          isOpen = true
        }
      } else {
        withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
          isOpen.toggle()
        }
      }
    case .open:
      if destination == .browser || isSettingsSurface {
        onSelectDestination(.bot)
      }
      withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
        isOpen = true
      }
      applyNavigationIfNeeded(req)
    }
  }

  private func applyNavigationIfNeeded(_ req: ForgeBrowserPaneRequest) {
    let raw = req.url?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    if !raw.isEmpty, let resolved = ForgeBrowserURLPolicy.resolveOmniboxInput(raw)?.absoluteString {
      if req.newTab || browserStore.activeTab == nil {
        _ = try? browserStore.openTab(urlString: resolved, background: false)
      } else if let tabId = browserStore.activeTab?.id {
        Task {
          _ = try? await browserStore.navigate(
            tabId: tabId, urlString: resolved, waitUntilLoad: false)
        }
      }
    } else if req.newTab {
      _ = try? browserStore.openTab(urlString: "https://github.com", background: false)
    }
  }
}
