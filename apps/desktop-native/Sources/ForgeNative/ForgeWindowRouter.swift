import Combine
import Foundation

enum ForgeDocumentArtifactKind: String, Equatable, Sendable {
  case markdown
  case htmlDesign
}

struct ForgeDocumentWorkspaceRequest: Equatable, Sendable {
  let messageId: String
  let title: String
  let markdown: String
  let botName: String
  var kind: ForgeDocumentArtifactKind = .markdown
}

/// Typed window-level UI route replacing untyped `NotificationCenter` broadcasts (P1-2).
enum ForgeWindowRoute: Equatable, Sendable {
  case navigateDestination(DetaillessDestination)
  case toggleCommandPalette
  case toggleSidebar
  case toggleInspector
  case openInspector
  case toggleBrowserSplit
  case openBrowserPane(ForgeBrowserPaneRequest)
  case openDocumentWorkspace(ForgeDocumentWorkspaceRequest)
  case openSettingsTab(SettingsTab)
  case toggleSettings
  case openTaskItem(String)
  case openActivityPanel(ForgeActivityOpenRequest)
  case returnToMessage(String)
  case openSubsystem(String)
  case openExtensionsTab(ExtensionsHubTab)
  case openBotSpotlight
  case openCredentialVault
  case openAutomationTab(AutomationTab)
  case openWorkflowCanvas(String?)
  case openKnowledgeMemory(String)
  case summonBot(ForgeBotSummonRequest)
  case openCreateBotSheet
}

/// Central `@MainActor` typed router for shell navigation, panels, and overlays.
/// Eliminates stringly-typed `Notification.Name` + `Any?` payload casting.
@MainActor
final class ForgeWindowRouter: ObservableObject {
  static let shared = ForgeWindowRouter()

  let routes = PassthroughSubject<ForgeWindowRoute, Never>()

  /// Monotonic counter useful for deterministic tests and diagnostics.
  @Published private(set) var dispatchCount: UInt64 = 0

  /// Localized browser open/navigation error awaiting display in `BrowserSplitDrawerView`
  /// or `BrowserWorkspaceView`.
  @Published var pendingBrowserErrorNotice: String?

  /// Live mirror of `ForgeShellView.rightRailPane` so header controls reflect open/active state.
  @Published var activeRightRailPane: ForgeRightRailPane = .none

  init() {}

  func send(_ route: ForgeWindowRoute) {
    dispatchCount &+= 1
    routes.send(route)
  }

  func navigate(to destination: DetaillessDestination) {
    send(.navigateDestination(destination))
  }

  func openSettings(_ tab: SettingsTab = .general) {
    send(.openSettingsTab(tab))
  }

  func openTaskItem(_ id: String) {
    send(.openTaskItem(id))
  }

  func openActivityPanel(itemId: String? = nil, sourceMessageId: String? = nil) {
    send(
      .openActivityPanel(ForgeActivityOpenRequest(itemId: itemId, sourceMessageId: sourceMessageId))
    )
  }

  func openSubsystem(_ id: String) {
    send(.openSubsystem(id))
  }

  func openExtensions(_ tab: ExtensionsHubTab) {
    send(.openExtensionsTab(tab))
  }

  func openAutomation(_ tab: AutomationTab) {
    send(.openAutomationTab(tab))
  }

  func openWorkflowCanvas(workflowId: String? = nil) {
    send(.openWorkflowCanvas(workflowId))
  }

  func openKnowledgeMemory(_ memoryId: String) {
    send(.openKnowledgeMemory(memoryId))
  }

  func openBrowserPane(_ request: ForgeBrowserPaneRequest = ForgeBrowserPaneRequest()) {
    send(.openBrowserPane(request))
  }

  func summonBot(_ request: ForgeBotSummonRequest = ForgeBotSummonRequest()) {
    send(.summonBot(request))
  }
}
