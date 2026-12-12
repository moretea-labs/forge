import SwiftUI

enum SettingsTab: String, CaseIterable, Identifiable {
  case general = "外观与通用"
  case bot = "Bot 协作"
  case models = "模型与路由"
  case credentials = "连接与凭据"
  case security = "权限与安全"
  case usage = "用量与预算"
  case backup = "数据与备份"
  case runtime = "高级与运行环境"
  var id: String { rawValue }
}

private enum SettingsNavGroup: String, CaseIterable, Identifiable {
  case general = "基础与协作"
  case aiAndConnections = "模型与连接"
  case securityAndSystem = "权限与系统"
  var id: String { rawValue }
}

extension SettingsTab {
  fileprivate var navGroup: SettingsNavGroup {
    switch self {
    case .general, .bot:
      return .general
    case .models, .credentials, .usage:
      return .aiAndConnections
    case .security, .backup, .runtime:
      return .securityAndSystem
    }
  }

  fileprivate var systemSymbol: String {
    switch self {
    case .general: return "slider.horizontal.3"
    case .bot: return "sparkles"
    case .models: return "cpu"
    case .credentials: return "key"
    case .security: return "checkmark.shield"
    case .usage: return "chart.bar"
    case .backup: return "externaldrive"
    case .runtime: return "stethoscope"
    }
  }

  fileprivate var subtitle: String {
    switch self {
    case .general:
      return "外观主题与基础视觉显示偏好。"
    case .bot:
      return "默认工作模式、全局 Spotlight 快捷入口与委托交互边界。"
    case .models:
      return "模型编排路由、服务配置、连通性测试与受管 API Key。"
    case .credentials:
      return "统一管理外部服务的代理凭据、身份连接、会话绑定与作用域。"
    case .security:
      return "当前工作区权威授权策略、工作流权限边界与本地安全扫描。"
    case .usage:
      return "真实可观测 Token 回执与 Autopilot 预算消耗，未上报费用与额度均标注未知。"
    case .backup:
      return "全局配置与隔离数据的灾备导出、校验及恢复预览。"
    case .runtime:
      return "本地运行环境健康度、MCP 连接状态与磁盘缓存清理。"
    }
  }

  fileprivate var searchKeywords: String {
    switch self {
    case .general:
      return "外观 主题 亮色 暗色 通用 theme appearance general"
    case .bot:
      return "bot agent 协作 委托 托管 spotlight 快捷键 菜单栏 语音 草稿 mode delegation"
    case .models:
      return "模型 路由 编排 服务 api key provider routing auto model fallback"
    case .credentials:
      return "连接 凭据 密钥 账号 登录 oauth vault credential token session mfa connections"
    case .security:
      return "权限 授权 安全 策略 矩阵 扫描 审批 请求确认 完全访问 policy security scan permissions"
    case .usage:
      return "用量 统计 预算 费用 额度 token cost quota budget usage autopilot"
    case .backup:
      return "数据 备份 恢复 灾备 迁移 导出 backup restore export migration data"
    case .runtime:
      return "高级 运行 环境 诊断 清理 缓存 连接 runtime diagnostics cleanup mcp advanced"
    }
  }

  func matchesSearch(_ query: String) -> Bool {
    let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !q.isEmpty else { return true }
    return rawValue.lowercased().contains(q)
      || subtitle.lowercased().contains(q)
      || searchKeywords.lowercased().contains(q)
      || navGroup.rawValue.lowercased().contains(q)
  }
}

/// Scalable two-column open-canvas Settings workspace (#649 C06):
/// General / Bot / Models / Connections / Permissions / Usage / Data / Advanced.
struct SettingsWorkspaceView: View {
  @ObservedObject var model: NativeWorkspace
  @Binding var sidebarCollapsed: Bool
  @Binding var tab: SettingsTab
  @EnvironmentObject private var appearanceStore: ForgeAppearanceStore
  @Environment(\.forgeTheme) private var theme

  @State private var settingsSearchQuery = ""
  @State private var backupLoading = false
  @State private var backupRefreshToken = 0

  private var isCurrentTabLoading: Bool {
    switch tab {
    case .general, .bot, .usage:
      return false
    case .models:
      return model.settingsLoading
    case .credentials:
      return model.brokeredCredentialsLoading
    case .security:
      return model.workflowGovernanceLoading || model.securityScanLoading
    case .backup:
      return backupLoading
    case .runtime:
      return model.runtimeLoading || model.connectionLoading
    }
  }

  private var filteredSettingsTabs: [SettingsTab] {
    SettingsTab.allCases.filter { $0.matchesSearch(settingsSearchQuery) }
  }

  var body: some View {
    ForgePageShell(
      title: "设置",
      metaBadge: model.selectedProviderReady ? (.positive, "服务就绪") : (.neutral, "待配置"),
      leadingExtra: {
        if sidebarCollapsed {
          ForgeFlatIconButton(systemName: "sidebar.left", helpText: "展开侧栏 (⌘\\)") {
            sidebarCollapsed = false
          }
        }
      },
      trailing: {
        HStack(spacing: 8) {
          ForgeMetaBadge(text: tab.rawValue, tone: .neutral)
          if tab != .general && tab != .bot && tab != .usage {
            ForgeFlatIconButton(
              systemName: "arrow.clockwise",
              helpText: "刷新当前设置页",
              isLoading: isCurrentTabLoading
            ) {
              Task { await loadDataForTab(tab) }
            }
          }
        }
      }
    ) {
      HStack(spacing: 0) {
        settingsNavigationColumn
          .frame(width: 216)
          .frame(maxHeight: .infinity)

        Rectangle()
          .fill(theme.strokes.hairline.color)
          .frame(width: 0.5)

        ScrollView {
          VStack(alignment: .leading, spacing: 24) {
            settingsDetailHeader

            switch tab {
            case .general:
              generalSection
            case .bot:
              SettingsBotSection(model: model)
            case .models:
              SettingsModelsSection(model: model)
            case .credentials:
              SettingsConnectionsSection(model: model)
            case .security:
              SettingsPermissionsSection(model: model)
            case .usage:
              SettingsUsageSection(model: model)
            case .backup:
              SettingsBackupSection(
                model: model,
                refreshToken: backupRefreshToken,
                isLoading: $backupLoading
              )
            case .runtime:
              SettingsRuntimeSection(model: model)
            }
          }
          .frame(maxWidth: 820, alignment: .leading)
          .padding(theme.metrics.canvasPadding)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
      }
      .task(id: tab) {
        await loadDataForTab(tab)
      }
    }
  }

  private var settingsNavigationColumn: some View {
    let matches = filteredSettingsTabs
    let trimmed = settingsSearchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    return VStack(alignment: .leading, spacing: 0) {
      ForgeSearchField(placeholder: "搜索设置…", text: $settingsSearchQuery)
        .onSubmit {
          if let first = matches.first {
            tab = first
          }
        }
        .padding(.horizontal, 12)
        .padding(.top, 12)
        .padding(.bottom, 8)

      ScrollView {
        VStack(alignment: .leading, spacing: 14) {
          if matches.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
              Text("未找到与「\(trimmed)」匹配的设置项。")
                .font(.system(size: 11.5))
                .foregroundStyle(theme.ink.tertiary.color)
                .fixedSize(horizontal: false, vertical: true)
              Button("清空搜索") {
                settingsSearchQuery = ""
              }
              .buttonStyle(.forgeSecondary)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
          } else {
            ForEach(SettingsNavGroup.allCases) { group in
              let groupTabs = matches.filter { $0.navGroup == group }
              if !groupTabs.isEmpty {
                VStack(alignment: .leading, spacing: 2) {
                  Text(group.rawValue)
                    .font(.system(size: 10.5, weight: .semibold))
                    .foregroundStyle(theme.ink.tertiary.color)
                    .padding(.horizontal, 10)
                    .padding(.bottom, 2)

                  ForEach(groupTabs) { item in
                    settingsNavRow(item)
                  }
                }
              }
            }
          }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 6)
      }
    }
    .background(theme.surfaces.canvasRecessed.color.opacity(0.45))
  }

  private func settingsNavRow(_ item: SettingsTab) -> some View {
    let isSelected = tab == item
    return Button {
      tab = item
    } label: {
      HStack(spacing: 8) {
        Image(systemName: item.systemSymbol)
          .font(.system(size: 12, weight: isSelected ? .semibold : .regular))
          .foregroundStyle(
            isSelected ? theme.semantic.accent.color : theme.ink.secondary.color
          )
          .frame(width: 16)
        Text(item.rawValue)
          .font(.system(size: 12.5, weight: isSelected ? .semibold : .regular))
          .foregroundStyle(isSelected ? theme.ink.primary.color : theme.ink.secondary.color)
          .lineLimit(1)
        Spacer(minLength: 4)
        if item == .models {
          Circle()
            .fill(
              model.selectedProviderReady
                ? theme.semantic.delivered.color : theme.semantic.decision.color
            )
            .frame(width: 6, height: 6)
        } else if item == .credentials && !model.brokeredCredentials.isEmpty {
          Text("\(model.brokeredCredentials.count)")
            .font(.system(size: 10.5, design: .monospaced))
            .foregroundStyle(theme.ink.tertiary.color)
        }
      }
      .padding(.horizontal, 10)
      .frame(height: 30)
      .background(
        isSelected ? theme.surfaces.sidebarSelection.color : .clear,
        in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
      )
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .forgeHoverFill(cornerRadius: theme.radii.control)
  }

  private var settingsDetailHeader: some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 8) {
        Image(systemName: tab.systemSymbol)
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(theme.semantic.accent.color)
        Text(tab.rawValue)
          .font(.system(size: 16, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
      }
      Text(tab.subtitle)
        .font(.system(size: 12))
        .foregroundStyle(theme.ink.secondary.color)
      Rectangle()
        .fill(theme.strokes.hairline.color)
        .frame(height: 0.5)
        .padding(.top, 6)
    }
  }

  private func loadDataForTab(_ current: SettingsTab) async {
    switch current {
    case .general, .bot, .usage:
      break
    case .models:
      await model.loadSettingsPage()
    case .credentials:
      await model.loadBrokeredCredentials()
    case .security:
      await model.loadWorkflowGovernance()
    case .backup:
      backupRefreshToken += 1
    case .runtime:
      await model.loadRuntimePage()
    }
  }

  // MARK: - General

  private var generalSection: some View {
    VStack(alignment: .leading, spacing: 22) {
      ForgeOpenSection(
        "外观主题",
        subtitle: "亮色（Precision Porcelain）与暗色（Precision Graphite）保持对称的开放画布层级。"
      ) {
        ForgeSegmentedControl(
          options: ForgeAppearanceMode.allCases,
          selection: $appearanceStore.mode,
          title: { $0.title }
        )
      }
    }
  }
}
