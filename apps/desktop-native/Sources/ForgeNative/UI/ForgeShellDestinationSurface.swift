import ForgeBrowserHost
import ForgeExtensionHost
import SwiftUI

/// Routes the active destination or direct Subsystem host inside `ForgeShellView`.
struct ForgeShellDestinationSurface: View {
  let model: NativeWorkspace
  let destination: DetaillessDestination
  @Binding var activeSubsystemId: String?
  @Binding var backHistory: [ForgeShellHistoryEntry]
  @Binding var sidebarCollapsed: Bool
  let inspectorVisible: Binding<Bool>
  let clientMode: Binding<ForgeClientMode>
  @Binding var clientModeRaw: String
  @Binding var selectedTaskItemId: String?
  @Binding var automationTab: AutomationTab
  @Binding var extensionsTab: ExtensionsHubTab
  @Binding var settingsTab: SettingsTab
  @Binding var summonBotRequest: ForgeBotSummonRequest?
  let onSelectDestination: (DetaillessDestination) -> Void
  let onAddLocalProject: () -> Void
  let onReturnFromSettings: () -> Void

  var body: some View {
    if let subsystemId = activeSubsystemId {
      SubsystemDirectWorkspaceView(
        model: model,
        subsystemId: subsystemId,
        sidebarCollapsed: $sidebarCollapsed,
        returnLabel: destination == .plugins ? "返回扩展中心" : "关闭子系统",
        onClose: {
          activeSubsystemId = nil
          if backHistory.last?.subsystemId == nil && backHistory.last?.destination == destination {
            _ = backHistory.popLast()
          }
        }
      )
    } else {
      switch destination {
      case .bot:
        BotWorkspaceView(
          model: model, sidebarCollapsed: $sidebarCollapsed,
          inspectorVisible: inspectorVisible,
          clientMode: clientMode)
      case .requirements:
        RequirementsWorkspaceView(
          model: model, sidebarCollapsed: $sidebarCollapsed, selectedTaskId: $selectedTaskItemId,
          onContinueInBot: {
            summonBotRequest = ForgeBotSummonRequest(prompt: $0, contextTitle: "任务")
          })
      case .project:
        ProjectWorkspaceView(
          projectCatalogStore: model.projectCatalogStore,
          projects: model.projects,
          activeProject: model.project,
          activeProjectDisplayName: model.semanticProject?.displayName,
          sidebarCollapsed: $sidebarCollapsed,
          onRefresh: { await model.refresh() },
          onOpenProject: { repoId in model.openProject(repoId) },
          onRemoveProject: { repoId in model.removeProjectFromList(repoId) },
          onAddLocalProject: onAddLocalProject,
          onContinueInBot: { prompt in
            summonBotRequest = ForgeBotSummonRequest(prompt: prompt, contextTitle: "项目")
          }
        )
      case .browser:
        BrowserWorkspaceView(
          store: ForgeBrowserStore.shared,
          sidebarCollapsed: $sidebarCollapsed,
          onContinueInBot: { prompt in
            summonBotRequest = ForgeBotSummonRequest(prompt: prompt, contextTitle: "浏览器")
          }
        )
      case .workflows:
        WorkflowsWorkspaceView(
          model: model,
          repoId: model.repoId,
          activeAutopilotItems: model.cachedScopedActivityItems.filter {
            $0.actuallyRunning || $0.status == .waitingDecision
          },
          tab: $automationTab,
          sidebarCollapsed: $sidebarCollapsed,
          onContinueInBot: { prompt in
            summonBotRequest = ForgeBotSummonRequest(prompt: prompt, contextTitle: "工作流")
          }
        )
      case .knowledge:
        KnowledgeWorkspaceView(
          model: model,
          sidebarCollapsed: $sidebarCollapsed,
          onUseInBot: { memory in
            model.useKnowledgeInCurrentConversation(memory)
            onSelectDestination(.bot)
          }
        )
      case .plugins:
        ExtensionsWorkspaceView(
          model: model,
          sidebarCollapsed: $sidebarCollapsed,
          tab: $extensionsTab
        )
      case .settings:
        SettingsWorkspaceView(
          model: model,
          sidebarCollapsed: $sidebarCollapsed,
          tab: $settingsTab,
          onBackToApp: onReturnFromSettings
        )
      }
    }
  }
}
