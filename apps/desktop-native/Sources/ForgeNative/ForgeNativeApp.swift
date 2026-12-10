import AppKit
import SwiftUI

func shellQuotedMcpPath(_ path: String) -> String {
  "'" + path.replacingOccurrences(of: "'", with: "'\\''") + "'"
}

private struct ForgeRootSceneView: View {
  @ObservedObject var workspace: NativeWorkspace
  @ObservedObject var appearanceStore: ForgeAppearanceStore
  @Environment(\.colorScheme) private var systemColorScheme

  private var activeTheme: ForgeTheme {
    appearanceStore.theme(for: systemColorScheme)
  }

  var body: some View {
    ForgeShellView(model: workspace)
      .environment(\.forgeTheme, activeTheme)
      .environmentObject(appearanceStore)
      .preferredColorScheme(appearanceStore.mode.colorScheme)
      .frame(minWidth: 860, minHeight: 570)
      .tint(activeTheme.semantic.accent.color)
      .navigationTitle("")
      .background(
        ForgeWindowConfigurator(appearanceMode: appearanceStore.mode)
          .frame(width: 0, height: 0)
      )
      .forgeTransparentWindowContainer()
      .task { await workspace.refresh() }
  }
}

@main
struct ForgeNativeApp: App {
  @StateObject private var workspace = NativeWorkspace()
  @StateObject private var appearanceStore = ForgeAppearanceStore.shared

  var body: some Scene {
    WindowGroup("Forge") {
      ForgeRootSceneView(workspace: workspace, appearanceStore: appearanceStore)
    }
    .defaultSize(width: 1260, height: 790)
    .windowToolbarStyle(.unifiedCompact)
    .commands {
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
        Divider()
        Button("对话") {
          NotificationCenter.default.post(
            name: .forgeNavigateDestination, object: DetaillessDestination.bot)
        }.keyboardShortcut("1")
        Button("活动") {
          NotificationCenter.default.post(
            name: .forgeNavigateDestination, object: DetaillessDestination.activity)
        }.keyboardShortcut("2")
        Button("工作流") {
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
