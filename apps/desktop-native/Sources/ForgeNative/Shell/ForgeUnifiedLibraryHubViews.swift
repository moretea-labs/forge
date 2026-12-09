import SwiftUI

enum ForgeKnowledgeMode: String, CaseIterable, Identifiable, Hashable {
  case memory = "认知记忆"
  case assets = "文件与图片"
  var id: String { rawValue }
}

private enum ForgeUsageRangePreset: Int, CaseIterable, Identifiable {
  case week = 7
  case month = 30
  case quarter = 90

  var id: Int { rawValue }
  var title: String {
    switch self {
    case .week: return "近 7 天"
    case .month: return "近 30 天"
    case .quarter: return "近 90 天"
    }
  }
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
  @Environment(\.forgeTheme) private var theme

  private var knowledgeReloadKey: String {
    "\(model.repoId ?? "")|\(model.checkoutId ?? "")|\(mode.rawValue)"
  }

  var body: some View {
    ForgeUnifiedPageChrome(
      breadcrumb: "Library / Knowledge",
      title: mode.rawValue,
      statusPill: model.project.map { (.idleRequirement, $0.label) }
    ) {
      HStack(spacing: 8) {
        ForgeSegmentedControl(
          options: ForgeKnowledgeMode.allCases,
          selection: $mode,
          title: { $0.rawValue }
        )

        Button {
          Task { await reloadKnowledge() }
        } label: {
          if model.knowledgeLoading {
            ProgressView()
              .controlSize(.small)
              .frame(width: 28, height: 28)
              .forgeChromeSurface(cornerRadius: 7)
          } else {
            Image(systemName: "arrow.clockwise")
              .font(.system(size: 11.5, weight: .medium))
              .foregroundStyle(theme.ink.secondary.color)
              .frame(width: 28, height: 28)
              .forgeChromeSurface(cornerRadius: 7)
          }
        }
        .buttonStyle(.plain)
        .disabled(model.knowledgeLoading)
        .help("刷新知识与资产")
        .accessibilityLabel("刷新知识与资产")
      }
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
    .task(id: knowledgeReloadKey) {
      await reloadKnowledge()
    }
    .accessibilityIdentifier("forge.unified.knowledge.hub")
  }

  private func reloadKnowledge() async {
    guard mode == .memory else { return }
    if model.page != .knowledge {
      model.page = .knowledge
    }
    await model.searchKnowledge()
  }
}

/// First-class Plugins & Capabilities Hub promoted out of Settings.
struct ForgeUnifiedPluginsHubView: View {
  @ObservedObject var model: NativeWorkspace
  @State private var hubMode: ForgePluginsHubMode = .plugins
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    ForgeUnifiedPageChrome(
      breadcrumb: "Library / Plugins",
      title: hubMode.rawValue,
      statusPill: (.delivered, "能力扩展")
    ) {
      HStack(spacing: 8) {
        ForgeSegmentedControl(
          options: ForgePluginsHubMode.allCases,
          selection: $hubMode,
          title: { $0.rawValue }
        )

        Button("系统权限") {
          NotificationCenter.default.post(
            name: .forgeOpenSettingsTab,
            object: ForgeSettingsHubTab.computerAndPermissions
          )
        }
        .buttonStyle(.forgeSecondary)
        .help("前往设置管理 Computer 辅助功能与录屏权限")

        Button("凭据库") {
          NotificationCenter.default.post(
            name: .forgeOpenSettingsTab,
            object: ForgeSettingsHubTab.credentials
          )
        }
        .buttonStyle(.forgeSecondary)
        .help("前往设置管理托管凭据")

        Button {
          Task { await reloadPlugins() }
        } label: {
          if model.pluginsLoading || model.pluginManagementLoading {
            ProgressView()
              .controlSize(.small)
              .frame(width: 28, height: 28)
              .forgeChromeSurface(cornerRadius: 7)
          } else {
            Image(systemName: "arrow.clockwise")
              .font(.system(size: 11.5, weight: .medium))
              .foregroundStyle(theme.ink.secondary.color)
              .frame(width: 28, height: 28)
              .forgeChromeSurface(cornerRadius: 7)
          }
        }
        .buttonStyle(.plain)
        .disabled(model.pluginsLoading || model.pluginManagementLoading)
        .help("刷新插件与能力状态")
        .accessibilityLabel("刷新插件与能力状态")
      }
    } content: {
      switch hubMode {
      case .plugins:
        PluginsPane(model: model)
      case .components:
        ForgeExtensionsHubPane(model: model, filterKind: .component)
      case .subsystems:
        ForgeExtensionsHubPane(model: model, filterKind: .subsystem)
      }
    }
    .task(id: model.repoId ?? "") {
      await reloadPlugins()
    }
    .accessibilityIdentifier("forge.unified.plugins.hub")
  }

  private func reloadPlugins() async {
    if model.page != .plugins {
      model.page = .plugins
    }
    await model.loadPluginsPage()
  }
}

/// First-class Usage & Cost Analytics Hub promoted out of Settings.
struct ForgeUnifiedUsageHubView: View {
  @ObservedObject var model: NativeWorkspace
  @Binding var usageDays: Int
  @Binding var usageSelectedProjectId: String
  @Binding var usageSelectedProviderId: String
  @Binding var usageReturnEntryID: String?
  @Environment(\.forgeTheme) private var theme

  private var presetBinding: Binding<ForgeUsageRangePreset> {
    Binding(
      get: { ForgeUsageRangePreset(rawValue: usageDays) ?? .month },
      set: { usageDays = $0.rawValue }
    )
  }

  var body: some View {
    ForgeUnifiedPageChrome(
      breadcrumb: "Library / Usage",
      title: "Usage"
    ) {
      HStack(spacing: 8) {
        ForgeSegmentedControl(
          options: ForgeUsageRangePreset.allCases,
          selection: presetBinding,
          title: { $0.title }
        )
        .accessibilityIdentifier("agent.usage.range-filter")

        Button("模型配置") {
          NotificationCenter.default.post(
            name: .forgeOpenSettingsTab,
            object: ForgeSettingsHubTab.routingAndModels
          )
        }
        .buttonStyle(.forgeSecondary)

        Button {
          Task { await model.refresh() }
        } label: {
          Image(systemName: "arrow.clockwise")
            .font(.system(size: 11.5, weight: .medium))
            .foregroundStyle(theme.ink.secondary.color)
            .frame(width: 28, height: 28)
            .forgeChromeSurface(cornerRadius: 7)
        }
        .buttonStyle(.plain)
        .help("刷新用量统计")
        .accessibilityLabel("刷新用量统计")
      }
    } content: {
      AgentUsageDashboard(
        model: model,
        days: $usageDays,
        selectedProjectId: $usageSelectedProjectId,
        selectedProviderId: $usageSelectedProviderId,
        selectedEntryID: $usageReturnEntryID,
        showRangeFilter: false
      )
    }
    .accessibilityIdentifier("forge.unified.usage.hub")
  }
}
