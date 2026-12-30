@_exported import ForgeLocalization
import AppKit
import ForgeBrowserHost
import SwiftUI
import os

func shellQuotedMcpPath(_ path: String) -> String {
  "'" + path.replacingOccurrences(of: "'", with: "'\\''") + "'"
}

enum ForgeDesktopLifecycleHelper {
  private static let logger = Logger(
    subsystem: "com.forge.desktop", category: "ForgeDesktopServices")

  @MainActor
  @discardableResult
  static func startBrowserRpcServer(
    start: () async throws -> Void,
    setError: @MainActor (String) -> Void,
    hasExistingError: @MainActor () -> Bool
  ) async -> String? {
    do {
      try await start()
      return nil
    } catch {
      let rawMessage = error.localizedDescription
      logger.error("Failed to start browser RPC server: \(rawMessage, privacy: .public)")
      let message = L10n.t(
        "desktopServices.browserRpcStartFailed",
        ForgeBridgeErrorLocalizer.presentableNotice(rawMessage).message
      )
      if !hasExistingError() {
        setError(message)
      }
      return message
    }
  }

  @discardableResult
  static func persistSnapshotOnTerminate(
    persist: () async throws -> Void
  ) async -> Bool {
    do {
      try await persist()
      return true
    } catch {
      logger.error(
        "Failed to persist thread snapshot on terminate: \(error.localizedDescription, privacy: .public)"
      )
      return false
    }
  }
}

@MainActor
private final class ForgeDesktopServices: ObservableObject {
  private var spotlightController: BotSpotlightPanelController?
  private var computerUseHUDController: ComputerUseScreenLockHUDController?
  private var menuBarController: ForgeMenuBarController?
  private var browserRpcServer: ForgeBrowserRpcServer?
  private var settingsRpcController: ForgeClientSettingsRpcController?

  func attachIfNeeded(workspace: NativeWorkspace, appearanceStore: ForgeAppearanceStore) {
    if spotlightController == nil {
      spotlightController = BotSpotlightPanelController(
        workspace: workspace,
        appearanceStore: appearanceStore
      )
    }
    if computerUseHUDController == nil {
      computerUseHUDController = ComputerUseScreenLockHUDController(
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
      let settingsController = ForgeClientSettingsRpcController(
        workspace: workspace,
        appearanceStore: appearanceStore
      )
      settingsRpcController = settingsController
      server.customRpcHandler = { method, params in
        try await settingsController.handle(method: method, params: params)
      }
      browserRpcServer = server
      Task { @MainActor [weak workspace] in
        await ForgeDesktopLifecycleHelper.startBrowserRpcServer(
          start: { _ = try await server.start() },
          setError: { workspace?.error = $0 },
          hasExistingError: { workspace?.error != nil }
        )
      }
      Task { @MainActor [weak workspace] in
        for await event in await ForgeBridgePersistentWorker.shared.serverEvents() {
          guard let workspace else { break }
          switch event.name {
          case "task.updated":
            await workspace.loadGlobalActivityIfNeeded(maxAge: 0)
          case "decision.created":
            await workspace.loadUserRequests(includeAllProjects: true)
          case "autopilot.changed":
            await workspace.refreshPlanningAutopilotStatuses()
          default:
            break
          }
        }
      }
      NotificationCenter.default.addObserver(
        forName: NSApplication.willTerminateNotification,
        object: nil,
        queue: .main
      ) { [weak workspace] _ in
        MainActor.assumeIsolated {
          server.stop()
          workspace?.executionRegistry.cancelAllSessions()
          let snapshot = workspace?.makePersistenceSnapshot(includeDirtyMessages: true)
          let semaphore = DispatchSemaphore(value: 0)
          Task.detached(priority: .userInitiated) {
            await ForgeBridgePersistentWorker.shared.shutdown()
            if let snapshot {
              await ForgeDesktopLifecycleHelper.persistSnapshotOnTerminate {
                try await ThreadPersistenceActor.shared.persistSnapshot(snapshot)
              }
            }
            semaphore.signal()
          }
          _ = semaphore.wait(timeout: .now() + 1.5)
        }
      }
    }
  }
}

private struct ForgeRootSceneView: View {
  let workspace: NativeWorkspace
  @ObservedObject var appearanceStore: ForgeAppearanceStore
  @ObservedObject var languageStore: ForgeLanguageStore
  let mascotStore: ForgeMascotStore
  let desktopServices: ForgeDesktopServices
  @Environment(\.colorScheme) private var systemColorScheme

  private var activeTheme: ForgeTheme {
    appearanceStore.theme(for: systemColorScheme)
  }

  var body: some View {
    ForgeShellView(model: workspace)
      .environment(\.forgeTheme, activeTheme)
      .environment(\.locale, languageStore.resolvedLocale)
      .environment(\.forgeLocaleId, languageStore.resolvedLocaleId)
      .environmentObject(appearanceStore)
      .environmentObject(languageStore)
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
  @StateObject private var languageStore = ForgeLanguageStore.shared
  @StateObject private var mascotStore = ForgeMascotStore.shared
  @StateObject private var desktopServices = ForgeDesktopServices()

  var body: some Scene {
    let _ = languageStore.language
    WindowGroup("Forge") {
      ForgeRootSceneView(
        workspace: workspace,
        appearanceStore: appearanceStore,
        languageStore: languageStore,
        mascotStore: mascotStore,
        desktopServices: desktopServices
      )
    }
    .defaultSize(width: 1080, height: 700)
    .windowToolbarStyle(.unifiedCompact)
    .commands {
      CommandGroup(replacing: .appSettings) {
        Button(L10n.t("nav.settingsEllipsis")) {
          ForgeWindowRouter.shared.send(.toggleSettings)
        }
        .keyboardShortcut(",", modifiers: [.command])
      }
      CommandGroup(replacing: .newItem) {
        Button(L10n.t("nav.newChat")) {
          ForgeWindowRouter.shared.navigate(to: .bot)
          if workspace.thread?.hasMessages == true
            || !workspace.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
          {
            workspace.newThread()
          }
        }
        .keyboardShortcut("n")
      }
      CommandMenu(L10n.t("nav.menu.title")) {
        Button(L10n.t("nav.commandPalette")) {
          ForgeWindowRouter.shared.send(.toggleCommandPalette)
        }
        .keyboardShortcut("k")
        Button(L10n.t("nav.botSpotlight")) {
          ForgeWindowRouter.shared.send(.openBotSpotlight)
        }
        .keyboardShortcut(.space, modifiers: [.option])
        Divider()
        Button(L10n.t("nav.bot")) {
          ForgeWindowRouter.shared.navigate(to: .bot)
        }.keyboardShortcut("1")
        Button(L10n.t("nav.requirements")) {
          ForgeWindowRouter.shared.navigate(to: .requirements)
        }.keyboardShortcut("2")
        Button(L10n.t("nav.workflows")) {
          ForgeWindowRouter.shared.navigate(to: .workflows)
        }.keyboardShortcut("3")
        Menu(L10n.t("nav.toolsMenu")) {
          Button(L10n.t("nav.project")) {
            ForgeWindowRouter.shared.navigate(to: .project)
          }
          Button(L10n.t("nav.knowledge")) {
            ForgeWindowRouter.shared.navigate(to: .knowledge)
          }
          Button(L10n.t("nav.plugins")) {
            ForgeWindowRouter.shared.navigate(to: .plugins)
          }
        }
        Divider()
        Button(L10n.t("nav.liveActivity")) {
          ForgeWindowRouter.shared.openActivityPanel()
        }.keyboardShortcut("a", modifiers: [.command, .shift])
        Button(L10n.t("nav.browserSplit")) {
          ForgeWindowRouter.shared.send(.toggleBrowserSplit)
        }.keyboardShortcut("b", modifiers: [.command, .shift])
        Divider()
        Button(L10n.t("nav.toggleSidebar")) {
          ForgeWindowRouter.shared.send(.toggleSidebar)
        }.keyboardShortcut("\\")
        Button(L10n.t("nav.toggleClientMode")) {
          ForgeWindowRouter.shared.send(.toggleClientMode)
        }.keyboardShortcut("m", modifiers: [.command, .shift])
        Button(L10n.t("nav.toggleInspector")) {
          ForgeWindowRouter.shared.send(.toggleInspector)
        }.keyboardShortcut("i", modifiers: [.command, .option])
        Button(L10n.t("nav.fullscreenBrowser")) {
          ForgeWindowRouter.shared.navigate(to: .browser)
        }.keyboardShortcut("b", modifiers: [.command, .option])
        Button(L10n.t("nav.usage")) {
          ForgeWindowRouter.shared.openSettings(.usage)
        }
        Button(L10n.t("nav.settings")) {
          ForgeWindowRouter.shared.navigate(to: .settings)
        }
        Divider()
        Menu(L10n.t("appearance.title")) {
          Button(L10n.t("appearance.system")) { appearanceStore.mode = .system }
          Button(L10n.t("appearance.light")) { appearanceStore.mode = .light }
          Button(L10n.t("appearance.dark")) { appearanceStore.mode = .dark }
        }
        Divider()
        Button(L10n.t("nav.refreshWorkspace")) {
          Task { await workspace.refresh() }
        }.keyboardShortcut("r", modifiers: [.command, .option])
      }
    }
  }
}
