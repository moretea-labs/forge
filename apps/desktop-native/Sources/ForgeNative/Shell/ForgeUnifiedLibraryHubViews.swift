import SwiftUI

enum ForgeKnowledgeMode: String, CaseIterable, Identifiable, Hashable {
  case memory = "认知记忆"
  case assets = "文件与图片"
  var id: String { rawValue }
}

/// First-class Knowledge & Assets Hub promoted out of Settings.
struct ForgeUnifiedKnowledgeHubView: View {
  @ObservedObject var model: NativeWorkspace
  @Binding var assetsSelectedRepoId: String
  @Binding var assetsShowLocalResources: Bool
  @Binding var assetsShowRemoteImages: Bool
  @Binding var assetsSearchQuery: String
  @Binding var assetsReturnResourceID: String?
  @State private var mode: ForgeKnowledgeMode = .memory

  var body: some View {
    ForgeUnifiedPageChrome(
      breadcrumb: "Library / Knowledge",
      title: mode.rawValue
    ) {
      ForgeSegmentedControl(
        options: ForgeKnowledgeMode.allCases,
        selection: $mode,
        title: { $0.rawValue }
      )
    } content: {
      switch mode {
      case .memory:
        KnowledgePane(model: model)
      case .assets:
        AgentAssetsDashboard(
          model: model,
          selectedRepoId: $assetsSelectedRepoId,
          showLocalResources: $assetsShowLocalResources,
          showRemoteImages: $assetsShowRemoteImages,
          searchQuery: $assetsSearchQuery,
          selectedResourceID: $assetsReturnResourceID
        )
      }
    }
    .accessibilityIdentifier("forge.unified.knowledge.hub")
  }
}

/// First-class Plugins & Capabilities Hub promoted out of Settings.
struct ForgeUnifiedPluginsHubView: View {
  @ObservedObject var model: NativeWorkspace

  var body: some View {
    ForgeUnifiedPageChrome(
      breadcrumb: "Library / Plugins",
      title: "Plugins",
      statusPill: (.delivered, "能力扩展")
    ) {
      EmptyView()
    } content: {
      PluginsPane(model: model)
    }
    .accessibilityIdentifier("forge.unified.plugins.hub")
  }
}

/// First-class Usage & Cost Analytics Hub promoted out of Settings.
struct ForgeUnifiedUsageHubView: View {
  @ObservedObject var model: NativeWorkspace
  @Binding var usageDays: Int
  @Binding var usageSelectedProjectId: String
  @Binding var usageSelectedProviderId: String
  @Binding var usageReturnEntryID: String?

  var body: some View {
    ForgeUnifiedPageChrome(
      breadcrumb: "Library / Usage",
      title: "Usage"
    ) {
      EmptyView()
    } content: {
      AgentUsageDashboard(
        model: model,
        days: $usageDays,
        selectedProjectId: $usageSelectedProjectId,
        selectedProviderId: $usageSelectedProviderId,
        selectedEntryID: $usageReturnEntryID
      )
    }
    .accessibilityIdentifier("forge.unified.usage.hub")
  }
}
