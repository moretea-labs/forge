import SwiftUI

enum ForgeSettingsCategoryGroup: String, CaseIterable, Identifiable {
  case preferences = "偏好设置"
  case aiAndCapabilities = "AI 与能力"
  case securityAndGovernance = "安全与治理"
  case systemAndRuntime = "系统与连接"

  var id: String { rawValue }
}

enum ForgeSettingsHubTab: String, CaseIterable, Identifiable, Hashable {
  case appearanceAndPreferences = "外观与布局"
  case routingAndModels = "模型与路由"
  case computerAndPermissions = "Computer 与权限"
  case credentials = "凭据与密钥"
  case authorizations = "授权与安全"
  case runtimeAndConnections = "连接与运行时"

  var id: String { rawValue }

  var symbol: String {
    switch self {
    case .appearanceAndPreferences: return "paintbrush"
    case .routingAndModels: return "cpu"
    case .computerAndPermissions: return "desktopcomputer"
    case .credentials: return "key.horizontal"
    case .authorizations: return "checkmark.shield"
    case .runtimeAndConnections: return "network"
    }
  }

  var group: ForgeSettingsCategoryGroup {
    switch self {
    case .appearanceAndPreferences: return .preferences
    case .routingAndModels, .computerAndPermissions: return .aiAndCapabilities
    case .credentials, .authorizations: return .securityAndGovernance
    case .runtimeAndConnections: return .systemAndRuntime
    }
  }
}

/// Categorized macOS System Settings Workspace for Forge:
/// Left category navigation rail + right detail surface.
/// Scales cleanly across Appearance, Models, Computer Permissions,
/// Credentials Vault, Authorizations/Security, and Runtime/Connections.
struct ForgeUnifiedSettingsHubView: View {
  @ObservedObject var model: NativeWorkspace
  @Binding var selectedTab: ForgeSettingsHubTab
  @EnvironmentObject private var appearanceStore: ForgeAppearanceStore
  @AppStorage("forge.shell.sidebarWidth") private var preferredSidebarWidth: Double = 0
  @AppStorage("forge.agent.inspectorWidth") private var preferredInspectorWidth: Double = 0
  @Environment(\.forgeTheme) private var theme

  init(model: NativeWorkspace, selectedTab: Binding<ForgeSettingsHubTab>? = nil) {
    self.model = model
    self._selectedTab = selectedTab ?? .constant(.routingAndModels)
  }

  var body: some View {
    ForgeUnifiedPageChrome(
      breadcrumb: "System / Settings / \(selectedTab.group.rawValue)",
      title: selectedTab.rawValue,
      statusPill: model.selectedProviderReady
        ? (.delivered, "Provider 就绪")
        : (.waitingDecision, "待配置 Provider")
    ) {
      EmptyView()
    } content: {
      HStack(spacing: 0) {
        categorySidebar
          .frame(width: 204)
          .frame(maxHeight: .infinity, alignment: .topLeading)

        Rectangle()
          .fill(theme.strokes.hairline.color)
          .frame(width: 0.5)

        Group {
          switch selectedTab {
          case .appearanceAndPreferences:
            appearancePreferencesView
          case .routingAndModels:
            SettingsPane(model: model)
          case .computerAndPermissions:
            ForgeSettingsComputerView(model: model)
          case .credentials:
            ForgeSettingsCredentialsView(model: model)
          case .authorizations:
            ForgeSettingsAuthorizationsView(model: model)
          case .runtimeAndConnections:
            ForgeSettingsRuntimeView(model: model)
          }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
      }
    }
    .accessibilityIdentifier("forge.unified.settings.hub")
  }

  private var activeCredentialCount: Int {
    model.brokeredCredentials.filter(\.isActive).count
  }

  private var securityWarningCount: Int {
    model.securityScanReport?.activeHigh ?? 0
  }

  private var categorySidebar: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 14) {
        ForEach(ForgeSettingsCategoryGroup.allCases) { group in
          let tabs = ForgeSettingsHubTab.allCases.filter { $0.group == group }
          VStack(alignment: .leading, spacing: 3) {
            Text(group.rawValue)
              .font(.system(size: 10.5, weight: .semibold))
              .foregroundStyle(theme.ink.tertiary.color)
              .padding(.horizontal, 10)
              .padding(.bottom, 2)
            ForEach(tabs) { tab in
              let isSelected = selectedTab == tab
              Button {
                selectedTab = tab
              } label: {
                HStack(spacing: 8) {
                  Image(systemName: tab.symbol)
                    .font(.system(size: 12, weight: isSelected ? .semibold : .regular))
                    .foregroundStyle(isSelected ? theme.ink.primary.color : theme.ink.secondary.color)
                    .frame(width: 16)
                  Text(tab.rawValue)
                    .font(.system(size: 12, weight: isSelected ? .semibold : .regular))
                    .foregroundStyle(isSelected ? theme.ink.primary.color : theme.ink.secondary.color)
                    .lineLimit(1)
                  Spacer(minLength: 4)
                  categoryBadge(for: tab)
                }
                .padding(.horizontal, 10)
                .frame(height: 30)
                .background(
                  isSelected ? theme.surfaces.sidebarSelection.color : .clear,
                  in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
                )
                .contentShape(RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous))
                .forgeHoverFill(cornerRadius: theme.radii.control)
              }
              .buttonStyle(.plain)
              .accessibilityIdentifier("forge.settings.category.\(tab.rawValue)")
            }
          }
        }
      }
      .padding(.horizontal, 10)
      .padding(.vertical, 14)
    }
  }

  @ViewBuilder
  private func categoryBadge(for tab: ForgeSettingsHubTab) -> some View {
    switch tab {
    case .routingAndModels:
      Circle()
        .fill(model.selectedProviderReady ? theme.semantic.delivered.color : theme.semantic.decision.color)
        .frame(width: 6.5, height: 6.5)
    case .credentials where activeCredentialCount > 0:
      Text("\(activeCredentialCount)")
        .font(.system(size: 9.5, weight: .semibold).monospacedDigit())
        .foregroundStyle(theme.ink.secondary.color)
        .padding(.horizontal, 5.5)
        .padding(.vertical, 1.5)
        .background(theme.surfaces.cardElevated.color, in: Capsule())
    case .authorizations where securityWarningCount > 0:
      Text("\(securityWarningCount)")
        .font(.system(size: 9.5, weight: .semibold).monospacedDigit())
        .foregroundStyle(theme.semantic.decision.color)
        .padding(.horizontal, 5.5)
        .padding(.vertical, 1.5)
        .background(theme.semantic.decision.color.opacity(0.16), in: Capsule())
    default:
      EmptyView()
    }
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
          HStack(alignment: .center, spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
              Text("三栏工作区布局")
                .font(.system(size: 13.5, weight: .semibold))
                .foregroundStyle(theme.ink.primary.color)
              Text("支持拖拽左/右栏边界调整宽度，双击分隔条或点击右侧按钮可恢复默认比例。")
                .font(.system(size: 11.5))
                .foregroundStyle(theme.ink.secondary.color)
            }
            Spacer(minLength: 12)
            Button("恢复默认栏宽") {
              preferredSidebarWidth = 0
              preferredInspectorWidth = 0
            }
            .buttonStyle(.forgeSecondary)
            .disabled(preferredSidebarWidth == 0 && preferredInspectorWidth == 0)
          }
        }

        ForgeSurfaceCard {
          VStack(alignment: .leading, spacing: 8) {
            Text("常用快捷键")
              .font(.system(size: 12.5, weight: .semibold))
              .foregroundStyle(theme.ink.primary.color)
            shortcutRow("⌘N", "新建会话")
            shortcutRow("⌘K", "全局命令面板（页面 / 设置 / 会话 / 项目）")
            shortcutRow("⌘\\", "折叠 / 展开左侧导航栏")
            shortcutRow("⌘]", "打开 / 关闭右侧检查栏")
            shortcutRow("⌘1 – ⌘8", "快速切换主导航与 Library 页面")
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

  private func shortcutRow(_ keys: String, _ label: String) -> some View {
    HStack {
      Text(label)
        .font(.system(size: 11.5))
        .foregroundStyle(theme.ink.secondary.color)
      Spacer()
      Text(keys)
        .font(.system(size: 10.5, weight: .medium, design: .monospaced))
        .foregroundStyle(theme.ink.primary.color)
        .padding(.horizontal, 7)
        .padding(.vertical, 3)
        .background(
          theme.surfaces.cardElevated.color,
          in: RoundedRectangle(cornerRadius: 6, style: .continuous)
        )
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
