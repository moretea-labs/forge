import AppKit
import ForgeBrowserHost
import SwiftUI

func shellQuotedMcpPath(_ path: String) -> String {
  "'" + path.replacingOccurrences(of: "'", with: "'\\''") + "'"
}

@MainActor
private final class ForgeDesktopServices: ObservableObject {
  private var spotlightController: BotSpotlightPanelController?
  private var menuBarController: ForgeMenuBarController?
  private var browserRpcServer: ForgeBrowserRpcServer?

  func attachIfNeeded(workspace: NativeWorkspace, appearanceStore: ForgeAppearanceStore) {
    if spotlightController == nil {
      spotlightController = BotSpotlightPanelController(
        workspace: workspace,
        appearanceStore: appearanceStore
      )
    }
    if menuBarController == nil {
      menuBarController = ForgeMenuBarController(
        workspace: workspace,
        appearanceStore: appearanceStore
      )
    }
    if browserRpcServer == nil {
      ForgeBrowserStore.shared.restoreSessionIfNeeded()
      let server = ForgeBrowserRpcServer(store: ForgeBrowserStore.shared)
      browserRpcServer = server
      Task { _ = try? await server.start() }
      NotificationCenter.default.addObserver(
        forName: NSApplication.willTerminateNotification,
        object: nil,
        queue: .main
      ) { [weak workspace] _ in
        MainActor.assumeIsolated {
          server.stop()
          if let workspace {
            let snapshot = workspace.makePersistenceSnapshot(includeDirtyMessages: true)
            let semaphore = DispatchSemaphore(value: 0)
            Task.detached(priority: .userInitiated) {
              try? await ThreadPersistenceActor.shared.persistSnapshot(snapshot)
              semaphore.signal()
            }
            _ = semaphore.wait(timeout: .now() + 1.5)
          }
        }
      }
    }
  }
}

private struct ForgeRootSceneView: View {
  let workspace: NativeWorkspace
  @ObservedObject var appearanceStore: ForgeAppearanceStore
  let mascotStore: ForgeMascotStore
  let desktopServices: ForgeDesktopServices
  @Environment(\.colorScheme) private var systemColorScheme

  private var activeTheme: ForgeTheme {
    appearanceStore.theme(for: systemColorScheme)
  }

  var body: some View {
    ForgeShellView(model: workspace)
      .environment(\.forgeTheme, activeTheme)
      .environmentObject(appearanceStore)
      .environmentObject(mascotStore)
      .preferredColorScheme(appearanceStore.mode.colorScheme)
      .frame(minWidth: 380, minHeight: 420)
      .tint(activeTheme.semantic.accent.color)
      .navigationTitle("")
      .background(
        ForgeWindowConfigurator(appearanceMode: appearanceStore.mode)
          .frame(width: 0, height: 0)
      )
      .forgeTransparentWindowContainer()
      .onAppear {
        desktopServices.attachIfNeeded(workspace: workspace, appearanceStore: appearanceStore)
        mascotStore.applyDockIcon(for: activeTheme)
      }
      .onChange(of: activeTheme.isDark) { _ in
        mascotStore.applyDockIcon(for: activeTheme)
      }
      .task { await workspace.refresh() }
  }
}

@main
struct ForgeNativeApp: App {
  @StateObject private var workspace = NativeWorkspace()
  @StateObject private var appearanceStore = ForgeAppearanceStore.shared
  @StateObject private var mascotStore = ForgeMascotStore.shared
  @StateObject private var desktopServices = ForgeDesktopServices()

  var body: some Scene {
    WindowGroup("Forge") {
      ForgeRootSceneView(
        workspace: workspace,
        appearanceStore: appearanceStore,
        mascotStore: mascotStore,
        desktopServices: desktopServices
      )
    }
    .defaultSize(width: 1080, height: 700)
    .windowToolbarStyle(.unifiedCompact)
    .commands {
      CommandGroup(replacing: .appSettings) {
        Button("设置…") {
          ForgeWindowRouter.shared.send(.toggleSettings)
        }
        .keyboardShortcut(",", modifiers: [.command])
      }
      CommandGroup(replacing: .newItem) {
        Button("新对话") {
          ForgeWindowRouter.shared.navigate(to: .bot)
          if workspace.thread?.hasMessages == true
            || !workspace.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
          {
            workspace.newThread()
          }
        }
        .keyboardShortcut("n")
      }
      CommandMenu("导航") {
        Button("命令面板") {
          ForgeWindowRouter.shared.send(.toggleCommandPalette)
        }
        .keyboardShortcut("k")
        Button("Bot Spotlight") {
          ForgeWindowRouter.shared.send(.openBotSpotlight)
        }
        .keyboardShortcut(.space, modifiers: [.option])
        Divider()
        Button("对话") {
          ForgeWindowRouter.shared.navigate(to: .bot)
        }.keyboardShortcut("1")
        Button("任务") {
          ForgeWindowRouter.shared.navigate(to: .requirements)
        }.keyboardShortcut("2")
        Button("自动化") {
          ForgeWindowRouter.shared.navigate(to: .workflows)
        }.keyboardShortcut("3")
        Button("收件箱") {
          ForgeWindowRouter.shared.navigate(to: .inbox)
        }.keyboardShortcut("4")
        Button("实时活动") {
          ForgeWindowRouter.shared.navigate(to: .activity)
        }.keyboardShortcut("a", modifiers: [.command, .shift])
        Divider()
        Button("工作区") {
          ForgeWindowRouter.shared.navigate(to: .project)
        }.keyboardShortcut("5")
        Button("右侧浏览器栏") {
          ForgeWindowRouter.shared.send(.toggleBrowserSplit)
        }.keyboardShortcut("b", modifiers: [.command, .shift])
        Button("知识") {
          ForgeWindowRouter.shared.navigate(to: .knowledge)
        }.keyboardShortcut("6")
        Button("扩展") {
          ForgeWindowRouter.shared.navigate(to: .plugins)
        }.keyboardShortcut("7")
        Button("用量与预算") {
          ForgeWindowRouter.shared.openSettings(.usage)
        }.keyboardShortcut("8")
        Button("设置") {
          ForgeWindowRouter.shared.navigate(to: .settings)
        }.keyboardShortcut("9")
        Divider()
        Button("切换侧栏") {
          ForgeWindowRouter.shared.send(.toggleSidebar)
        }.keyboardShortcut("\\")
        Button("切换 Bot / Agent 模式") {
          ForgeWindowRouter.shared.send(.toggleClientMode)
        }.keyboardShortcut("m", modifiers: [.command, .shift])
        Button("切换检查栏") {
          ForgeWindowRouter.shared.send(.toggleInspector)
        }.keyboardShortcut("i", modifiers: [.command, .option])
        Button("全屏浏览器") {
          ForgeWindowRouter.shared.navigate(to: .browser)
        }.keyboardShortcut("b", modifiers: [.command, .option])
        Divider()
        Menu("外观") {
          Button("跟随系统") { appearanceStore.mode = .system }
          Button("亮色") { appearanceStore.mode = .light }
          Button("暗色") { appearanceStore.mode = .dark }
        }
        Divider()
        Button("刷新工作区") {
          Task { await workspace.refresh() }
        }.keyboardShortcut("r", modifiers: [.command, .option])
      }
    }
  }
}
