import SwiftUI

enum ForgeSettingsHubTab: String, CaseIterable, Identifiable, Hashable {
  case appearanceAndPreferences = "外观与偏好"
  case routingAndRuntime = "模型与运行时"
  var id: String { rawValue }
}

/// Pure System Settings Hub:
/// Focused strictly on Appearance (System / Light / Dark), Global Model Routing (#743),
/// Provider Accounts (#288), and Runtime Maintenance.
/// Library capabilities (Knowledge, Plugins, Usage) live in the primary sidebar instead.
struct ForgeUnifiedSettingsHubView: View {
  @ObservedObject var model: NativeWorkspace
  @EnvironmentObject private var appearanceStore: ForgeAppearanceStore
  @State private var selectedTab: ForgeSettingsHubTab = .routingAndRuntime
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    ForgeUnifiedPageChrome(
      breadcrumb: "System / Settings",
      title: selectedTab.rawValue,
      statusPill: model.selectedProviderReady
        ? (.delivered, "Provider 就绪")
        : (.waitingDecision, "待配置 Provider")
    ) {
      ForgeSegmentedControl(
        options: ForgeSettingsHubTab.allCases,
        selection: $selectedTab,
        title: { $0.rawValue }
      )
    } content: {
      switch selectedTab {
      case .appearanceAndPreferences:
        appearancePreferencesView
      case .routingAndRuntime:
        SettingsPane(model: model)
      }
    }
    .accessibilityIdentifier("forge.unified.settings.hub")
  }

  private var appearancePreferencesView: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: theme.metrics.sectionGap) {
        ForgeSurfaceCard {
          HStack(alignment: .center, spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
              Text("外观主题")
                .font(.system(size: 13.5, weight: .semibold))
                .foregroundStyle(theme.ink.primary.color)
              Text("支持亮色（Precision Porcelain）与暗色（Precision Graphite）双语义主题，默认跟随 macOS 系统外观。")
                .font(.system(size: 11.5))
                .foregroundStyle(theme.ink.secondary.color)
                .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 16)
            ForgeSegmentedControl(
              options: ForgeAppearanceMode.allCases,
              selection: $appearanceStore.mode,
              title: { $0.title }
            )
          }
        }

        ForgeSurfaceCard {
          VStack(alignment: .leading, spacing: 8) {
            Text("当前主题令牌预览")
              .font(.system(size: 12.5, weight: .semibold))
              .foregroundStyle(theme.ink.primary.color)
            HStack(spacing: 10) {
              themeSwatch(label: "主画布", color: theme.surfaces.canvasOpaque.color)
              themeSwatch(label: "扁平卡片", color: theme.surfaces.card.color)
              themeSwatch(label: "主强调色", color: theme.semantic.accent.color)
              themeSwatch(label: "运行态", color: theme.semantic.running.color)
              themeSwatch(label: "待决策", color: theme.semantic.decision.color)
              themeSwatch(label: "已交付", color: theme.semantic.delivered.color)
            }
          }
        }
      }
      .padding(theme.metrics.canvasPadding)
      .frame(maxWidth: 820, alignment: .leading)
      .frame(maxWidth: .infinity, alignment: .center)
    }
  }

  private func themeSwatch(label: String, color: Color) -> some View {
    VStack(spacing: 5) {
      RoundedRectangle(cornerRadius: 8, style: .continuous)
        .fill(color)
        .frame(width: 44, height: 28)
        .overlay {
          RoundedRectangle(cornerRadius: 8, style: .continuous)
            .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.75)
        }
      Text(label)
        .font(.system(size: 10.5))
        .foregroundStyle(theme.ink.secondary.color)
    }
  }
}
