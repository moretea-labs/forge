import ForgeExtensionHost
import SwiftUI

extension ForgeCommandPaletteOverlay {
  func buildQuickActions() -> [(
    keywords: String, symbol: String, title: String, shortcut: String?, run: () -> Void
  )] {
    [
      (
        "new chat", "square.and.pencil", L10n.t("palette.action.newChat"), "⌘N",
        {
          onSelectDestination(.bot)
          if model.thread?.messages.isEmpty != true || !model.draft.isEmpty { model.newThread() }
        }
      ),
      (
        "sidebar collapse expand panel", "sidebar.left", L10n.t("palette.action.toggleSidebar"), "⌘\\",
        { ForgeWindowRouter.shared.send(.toggleSidebar) }
      ),
      (
        "activity live running progress panel", "waveform.path.ecg", L10n.t("palette.action.openActivity"), "⌘⇧A",
        { ForgeWindowRouter.shared.openActivityPanel() }
      ),
      (
        "inspector right rail details panel", "sidebar.right", L10n.t("palette.action.toggleInspector"), "⌘⌥I",
        { ForgeWindowRouter.shared.send(.toggleInspector) }
      ),
      (
        "browser web split pane /browser", "globe", L10n.t("palette.action.toggleBrowserSplit"), "⌘⇧B",
        {
          ForgeWindowRouter.shared.send(.toggleBrowserSplit)
        }
      ),
      (
        "browser new tab", "plus.rectangle.on.rectangle", L10n.t("palette.action.newBrowserTab"), nil,
        {
          ForgeWindowRouter.shared.openBrowserPane(
            ForgeBrowserPaneRequest(action: .open, newTab: true))
        }
      ),
      (
        "browser fullscreen", "arrow.up.left.and.arrow.down.right", L10n.t("palette.action.fullscreenBrowser"), "⌘⌥B",
        {
          onSelectDestination(.browser)
        }
      ),
      (
        "settings preferences", "gearshape", L10n.t("palette.action.openSettings"), "⌘,",
        { onSelectDestination(.settings) }
      ),
      (
        "tasks requirements board canvas req autopilot", "checklist", L10n.t("palette.action.openTasks"), DetaillessDestination.requirements.menuShortcutBadge,
        { onSelectDestination(.requirements) }
      ),
      (
        "workflows canvas automation pipeline", "point.3.connected.trianglepath.dotted", L10n.t("palette.action.openWorkflows"), DetaillessDestination.workflows.menuShortcutBadge,
        { onSelectDestination(.workflows) }
      ),
      (
        "knowledge memory notes record recall", "book.closed", L10n.t("palette.action.openKnowledge"), DetaillessDestination.knowledge.menuShortcutBadge,
        { onSelectDestination(.knowledge) }
      ),
      (
        "extensions plugins components subsystems", "puzzlepiece.extension", L10n.t("palette.action.openExtensions"), DetaillessDestination.plugins.menuShortcutBadge,
        { onSelectDestination(.plugins) }
      ),
      (
        "workspace project directory", "folder", L10n.t("palette.action.manageWorkspaces"), DetaillessDestination.project.menuShortcutBadge,
        { onSelectDestination(.project) }
      ),
      (
        "theme appearance light dark", "circle.lefthalf.filled", L10n.t("palette.action.toggleTheme"), nil,
        {
          appearanceStore.mode = appearanceStore.mode == .dark ? .light : .dark
        }
      ),
      (
        "schedule automation cron", "clock.arrow.circlepath", L10n.t("palette.action.goSchedules"), nil,
        {
          ForgeWindowRouter.shared.openAutomation(AutomationTab.schedules)
        }
      ),
      (
        "components extensions", "square.grid.2x2", L10n.t("palette.action.goComponents"), nil,
        {
          extensionsTab = .components
          onSelectDestination(.plugins)
        }
      ),
      (
        "subsystems extensions", "square.stack.3d.up", L10n.t("palette.action.goSubsystems"), nil,
        {
          extensionsTab = .subsystems
          onSelectDestination(.plugins)
        }
      ),
      (
        "bot instances isolation manage", "sparkles", L10n.t("palette.action.manageBots"), nil,
        {
          settingsTab = .bot
          onSelectDestination(.settings)
        }
      ),
      (
        "create new bot add assistant", "plus", L10n.t("palette.action.createBot"), nil,
        {
          ForgeWindowRouter.shared.send(.openCreateBotSheet)
        }
      ),
      (
        "models provider api key routing", "cpu", L10n.t("palette.action.goModels"), nil,
        {
          settingsTab = .models
          onSelectDestination(.settings)
        }
      ),
      (
        "vault connections credentials key", "key", L10n.t("palette.action.openCredentials"), nil,
        {
          ForgeWindowRouter.shared.send(.openCredentialVault)
        }
      ),
      (
        "policy security permissions scan", "checkmark.shield", L10n.t("palette.action.runSecurityScan"),
        nil,
        {
          settingsTab = .security
          onSelectDestination(.settings)
          Task { await model.runLocalSecurityScan() }
        }
      ),
      (
        "token usage budget quota", "chart.bar", L10n.t("palette.action.goUsage"), nil,
        {
          settingsTab = .usage
          onSelectDestination(.settings)
        }
      ),
      (
        "backup restore data export", "externaldrive", L10n.t("palette.action.goBackup"), nil,
        {
          settingsTab = .backup
          onSelectDestination(.settings)
        }
      ),
      (
        "runtime diagnostics cleanup advanced", "stethoscope", L10n.t("palette.action.goRuntime"), nil,
        {
          settingsTab = .runtime
          onSelectDestination(.settings)
        }
      ),
    ]
  }
}
