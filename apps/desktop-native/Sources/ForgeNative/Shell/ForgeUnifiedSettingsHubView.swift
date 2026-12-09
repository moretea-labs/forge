import SwiftUI

enum ForgeSettingsHubTab: String, CaseIterable, Identifiable {
  case routingAndRuntime = "模型与运行时"
  case plugins = "插件与能力"
  case resources = "资源与记忆"
  case analytics = "用量统计"
  var id: String { rawValue }
}

/// Unified Scheme 1 Settings & Workspace Hub:
/// Consolidates all lower-frequency utility pages (`Settings`, `Plugins`,
/// `Assets/Knowledge`, `Usage Analytics`) under one clean tabbed canvas so the
/// primary sidebar stays focused on `Bot · Activity · Project · Inbox` + `Settings`.
struct ForgeUnifiedSettingsHubView: View {
  @ObservedObject var model: NativeWorkspace
  @Binding var assetsSelectedRepoId: String
  @Binding var assetsShowLocalResources: Bool
  @Binding var assetsShowRemoteImages: Bool
  @Binding var assetsSearchQuery: String
  @Binding var assetsReturnResourceID: String?
  @Binding var usageDays: Int
  @Binding var usageSelectedProjectId: String
  @Binding var usageSelectedProviderId: String
  @Binding var usageReturnEntryID: String?

  @State private var selectedTab: ForgeSettingsHubTab = .routingAndRuntime
  @State private var resourceMode: Int = 0
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    ForgeUnifiedPageChrome(
      breadcrumb: "Workspace / Settings",
      title: selectedTab.rawValue,
      statusPill: model.selectedProviderReady
        ? (.delivered, "Provider 就绪")
        : (.waitingDecision, "待配置 Provider")
    ) {
      Picker("设置分区", selection: $selectedTab) {
        ForEach(ForgeSettingsHubTab.allCases) { tab in
          Text(tab.rawValue).tag(tab)
        }
      }
      .pickerStyle(.segmented)
      .labelsHidden()
      .frame(maxWidth: 380)
    } content: {
      switch selectedTab {
      case .routingAndRuntime:
        SettingsPane(model: model)
      case .plugins:
        PluginsPane(model: model)
      case .resources:
        VStack(spacing: 0) {
          HStack {
            Picker("资源类型", selection: $resourceMode) {
              Text("文件与图片").tag(0)
              Text("认知记忆").tag(1)
            }
            .pickerStyle(.segmented)
            .labelsHidden()
            .frame(width: 220)
            Spacer()
          }
          .padding(.horizontal, theme.metrics.canvasPadding)
          .padding(.top, 12)
          if resourceMode == 0 {
            AgentAssetsDashboard(
              model: model,
              selectedRepoId: $assetsSelectedRepoId,
              showLocalResources: $assetsShowLocalResources,
              showRemoteImages: $assetsShowRemoteImages,
              searchQuery: $assetsSearchQuery,
              selectedResourceID: $assetsReturnResourceID
            )
          } else {
            KnowledgePane(model: model)
          }
        }
      case .analytics:
        AgentUsageDashboard(
          model: model,
          days: $usageDays,
          selectedProjectId: $usageSelectedProjectId,
          selectedProviderId: $usageSelectedProviderId,
          selectedEntryID: $usageReturnEntryID
        )
      }
    }
    .accessibilityIdentifier("forge.unified.settings.hub")
  }
}
