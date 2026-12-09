import SwiftUI
import AppKit
import UniformTypeIdentifiers

func shellQuotedMcpPath(_ path:String) -> String {
    "'" + path.replacingOccurrences(of:"'",with:"'\\''") + "'"
}

private struct ForgeRootSceneView: View {
    @ObservedObject var workspace: NativeWorkspace
    @ObservedObject var appearanceStore: ForgeAppearanceStore
    @Environment(\.colorScheme) private var systemColorScheme

    private var activeTheme: ForgeTheme {
        appearanceStore.theme(for: systemColorScheme)
    }

    var body: some View {
        ForgeWorkspaceView(model: workspace)
            .environment(\.forgeTheme, activeTheme)
            .environmentObject(appearanceStore)
            .preferredColorScheme(appearanceStore.mode.colorScheme)
            .frame(minWidth:860,minHeight:570)
            .tint(activeTheme.semantic.accent.color)
            .navigationTitle("")
            .background(ForgeWindowConfigurator(appearanceMode: appearanceStore.mode).frame(width:0,height:0))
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
        .defaultSize(width:1260,height:790)
        .windowToolbarStyle(.unifiedCompact)
        .commands {
            CommandGroup(replacing:.newItem) {
                Button("新会话") {
                    guard !workspace.zenRefinementActive else { return }
                    NotificationCenter.default.post(
                        name: .forgeNavigateDestination,
                        object: DetaillessDestination.bot
                    )
                    workspace.newThread()
                }
                .disabled(workspace.zenRefinementActive)
                .help(workspace.zenRefinementActive ? "自动精化进行中，请先按 Esc 停止" : "新建会话")
                .keyboardShortcut("n")
            }
            CommandMenu("导航") {
                Button("全局命令面板") {
                    NotificationCenter.default.post(
                        name: .forgeToggleCommandPalette,
                        object: nil
                    )
                }.keyboardShortcut("k")
                Divider()
                Button("Bot") {
                    NotificationCenter.default.post(name: .forgeNavigateDestination, object: DetaillessDestination.bot)
                }.keyboardShortcut("1")
                Button("Activity") {
                    NotificationCenter.default.post(name: .forgeNavigateDestination, object: DetaillessDestination.activity)
                }.keyboardShortcut("2")
                Button("Project") {
                    NotificationCenter.default.post(name: .forgeNavigateDestination, object: DetaillessDestination.project)
                }.keyboardShortcut("3")
                Button("Inbox") {
                    NotificationCenter.default.post(name: .forgeNavigateDestination, object: DetaillessDestination.inbox)
                }.keyboardShortcut("4")
                Divider()
                Button("Knowledge") {
                    NotificationCenter.default.post(name: .forgeNavigateDestination, object: DetaillessDestination.knowledge)
                }.keyboardShortcut("5")
                Button("Plugins") {
                    NotificationCenter.default.post(name: .forgeNavigateDestination, object: DetaillessDestination.plugins)
                }.keyboardShortcut("6")
                Button("Usage") {
                    NotificationCenter.default.post(name: .forgeNavigateDestination, object: DetaillessDestination.usage)
                }.keyboardShortcut("7")
                Button("Settings") {
                    NotificationCenter.default.post(name: .forgeNavigateDestination, object: DetaillessDestination.settings)
                }.keyboardShortcut("8")
                Divider()
                Button("切换左侧栏") {
                    NotificationCenter.default.post(name: .forgeToggleSidebar, object: nil)
                }.keyboardShortcut("\\")
                Button("切换右侧检查栏") {
                    NotificationCenter.default.post(name: .forgeToggleInspector, object: nil)
                }.keyboardShortcut("]")
                Divider()
                Menu("外观") {
                    Button("跟随系统") { appearanceStore.mode = .system }
                    Button("亮色") { appearanceStore.mode = .light }
                    Button("暗色") { appearanceStore.mode = .dark }
                }
                Divider()
                Button("刷新项目") { Task { await workspace.refresh() } }.keyboardShortcut("r")
            }
        }
    }
}
