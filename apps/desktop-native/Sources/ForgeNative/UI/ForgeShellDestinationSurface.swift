import ForgeExtensionHost
import SwiftUI

/// Routes the active destination or direct Subsystem host inside `ForgeShellView`.
struct ForgeShellDestinationSurface: View {
  @ObservedObject var model: NativeWorkspace
  let destination: DetaillessDestination
  @Binding var activeSubsystemId: String?
  @Binding var backHistory: [ForgeShellHistoryEntry]
  @Binding var sidebarCollapsed: Bool
  let inspectorVisible: Binding<Bool>
  let clientMode: Binding<ForgeClientMode>
  @Binding var clientModeRaw: String
  @Binding var selectedTaskItemId: String?
  @Binding var activityFilter: ActivityFilterTab
  @Binding var selectedActivityItemId: String?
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
      case .activity:
        ActivityWorkspaceView(
          model: model,
          sidebarCollapsed: $sidebarCollapsed,
          filter: $activityFilter,
          selectedItemId: $selectedActivityItemId,
          onContinueInBot: { prompt in
            summonBotRequest = ForgeBotSummonRequest(prompt: prompt, contextTitle: "活动")
          },
          onContinueTask: { requirementId in
            guard await model.prepareGlobalTaskConversation(requirementId) else { return false }
            clientModeRaw = ForgeClientMode.bot.rawValue
            onSelectDestination(.bot)
            return true
          }
        )
      case .project:
        ProjectWorkspaceView(
          model: model,
          sidebarCollapsed: $sidebarCollapsed,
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
      case .inbox:
        InboxWorkspaceView(
          model: model,
          sidebarCollapsed: $sidebarCollapsed,
          onContinueInBot: { prompt in
            summonBotRequest = ForgeBotSummonRequest(prompt: prompt, contextTitle: "收件箱")
          }
        )
      case .workflows:
        WorkflowsWorkspaceView(
          model: model, tab: $automationTab,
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
      case .usage:
        SettingsWorkspaceView(
          model: model,
          sidebarCollapsed: $sidebarCollapsed,
          tab: .constant(.usage),
          onBackToApp: onReturnFromSettings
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
