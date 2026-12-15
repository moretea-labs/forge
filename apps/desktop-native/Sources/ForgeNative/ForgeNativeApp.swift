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
      ) { _ in
        server.stop()
      }
    }
  }
}

private struct ForgeRootSceneView: View {
  @ObservedObject var workspace: NativeWorkspace
  @ObservedObject var appearanceStore: ForgeAppearanceStore
  @ObservedObject var mascotStore: ForgeMascotStore
  @ObservedObject var desktopServices: ForgeDesktopServices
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
          NotificationCenter.default.post(name: .forgeToggleSettings, object: nil)
        }
        .keyboardShortcut(",", modifiers: [.command])
      }
      CommandGroup(replacing: .newItem) {
        Button("新对话") {
          NotificationCenter.default.post(
            name: .forgeNavigateDestination,
            object: DetaillessDestination.bot
          )
          workspace.newThread()
        }
        .keyboardShortcut("n")
      }
      CommandMenu("导航") {
        Button("命令面板") {
          NotificationCenter.default.post(name: .forgeToggleCommandPalette, object: nil)
        }
        .keyboardShortcut("k")
        Button("Bot Spotlight") {
          NotificationCenter.default.post(name: .forgeOpenBotSpotlight, object: nil)
        }
        .keyboardShortcut(.space, modifiers: [.option])
        Divider()
        Button("对话") {
          NotificationCenter.default.post(
            name: .forgeNavigateDestination, object: DetaillessDestination.bot)
        }.keyboardShortcut("1")
        Button("活动") {
          NotificationCenter.default.post(
            name: .forgeNavigateDestination, object: DetaillessDestination.activity)
        }.keyboardShortcut("2")
        Button("自动化") {
          NotificationCenter.default.post(
            name: .forgeNavigateDestination, object: DetaillessDestination.workflows)
        }.keyboardShortcut("3")
        Button("待我确认") {
          NotificationCenter.default.post(
            name: .forgeNavigateDestination, object: DetaillessDestination.inbox)
        }.keyboardShortcut("4")
        Divider()
        Button("工作区") {
          NotificationCenter.default.post(
            name: .forgeNavigateDestination, object: DetaillessDestination.project)
        }.keyboardShortcut("5")
        Button("右侧浏览器栏") {
          NotificationCenter.default.post(name: .forgeToggleBrowserSplit, object: nil)
        }.keyboardShortcut("b", modifiers: [.command, .shift])
        Button("记忆库") {
          NotificationCenter.default.post(
            name: .forgeNavigateDestination, object: DetaillessDestination.knowledge)
        }.keyboardShortcut("6")
        Button("扩展与能力") {
          NotificationCenter.default.post(
            name: .forgeNavigateDestination, object: DetaillessDestination.plugins)
        }.keyboardShortcut("7")
        Button("消耗统计") {
          NotificationCenter.default.post(
            name: .forgeNavigateDestination, object: DetaillessDestination.usage)
        }.keyboardShortcut("8")
        Button("设置") {
          NotificationCenter.default.post(
            name: .forgeNavigateDestination, object: DetaillessDestination.settings)
        }.keyboardShortcut("9")
        Divider()
        Button("切换侧栏") {
          NotificationCenter.default.post(name: .forgeToggleSidebar, object: nil)
        }.keyboardShortcut("\\")
        Button("切换检查栏") {
          NotificationCenter.default.post(name: .forgeToggleInspector, object: nil)
        }.keyboardShortcut("]")
        Button("全屏浏览器") {
          NotificationCenter.default.post(
            name: .forgeNavigateDestination, object: DetaillessDestination.browser)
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
        }.keyboardShortcut("r")
      }
    }
  }
}
