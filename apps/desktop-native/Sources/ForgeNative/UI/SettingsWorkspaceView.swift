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
      return "外观主题与界面显示偏好。"
    case .bot:
      return "Bot 默认模式、快捷唤起与协作边界。"
    case .models:
      return "模型选择、服务连接与 API 密钥。"
    case .credentials:
      return "外部服务账号连接与会话凭据。"
    case .security:
      return "工作区授权规则与本地安全检查。"
    case .usage:
      return "Token 消耗统计与自动化预算上限。"
    case .backup:
      return "配置与对话数据的导出、校验与恢复。"
    case .runtime:
      return "本地服务状态、MCP 连接与缓存清理。"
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
    let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !q.isEmpty else { return true }
    return rawValue.localizedCaseInsensitiveContains(q)
      || subtitle.localizedCaseInsensitiveContains(q)
      || searchKeywords.localizedCaseInsensitiveContains(q)
      || navGroup.rawValue.localizedCaseInsensitiveContains(q)
  }
}

/// Dedicated full-takeover Settings workspace (Codex-style, #649 C06):
/// replaces the main app sidebar with a single translucent Settings sidebar
/// (`← 返回应用`, search, active Bot profile, and grouped navigation) alongside a clean matte detail canvas.
struct SettingsWorkspaceView: View {
  @ObservedObject var model: NativeWorkspace
  @ObservedObject private var runtimeStore: RuntimeConnectionStore
  @ObservedObject private var settingsStore: SettingsWorkspaceStore
  @ObservedObject private var governanceStore: WorkflowGovernanceStore
  @Binding var sidebarCollapsed: Bool
  @Binding var tab: SettingsTab
  let onBackToApp: () -> Void
  @EnvironmentObject private var appearanceStore: ForgeAppearanceStore
  @Environment(\.forgeTheme) private var theme

  init(
    model: NativeWorkspace,
    sidebarCollapsed: Binding<Bool>,
    tab: Binding<SettingsTab>,
    onBackToApp: @escaping () -> Void = {}
  ) {
    self._model = ObservedObject(wrappedValue: model)
    self._runtimeStore = ObservedObject(wrappedValue: model.runtimeStore)
    self._settingsStore = ObservedObject(wrappedValue: model.settingsStore)
    self._governanceStore = ObservedObject(wrappedValue: model.governanceStore)
    self._sidebarCollapsed = sidebarCollapsed
    self._tab = tab
    self.onBackToApp = onBackToApp
  }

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
    HStack(spacing: 0) {
      settingsNavigationColumn
        .frame(width: 232)
        .frame(maxHeight: .infinity)
        .forgeSidebarGlass(theme: theme)

      ForgePageShell(
        title: "",
        showHeaderDivider: false,
        reserveActivityCornerSpace: false,
        trailing: {
          if tab != .general && tab != .bot && tab != .usage {
            ForgeFlatIconButton(
              systemName: "arrow.clockwise",
              helpText: "刷新",
              isLoading: isCurrentTabLoading
            ) {
              Task { await loadDataForTab(tab) }
            }
          }
        }
      ) {
        ForgeScrollView {
          VStack(alignment: .leading, spacing: 26) {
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
          .frame(maxWidth: 760, alignment: .leading)
          .padding(.horizontal, 40)
          .padding(.top, 12)
          .padding(.bottom, 36)
          .frame(maxWidth: .infinity, alignment: .center)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
      }
      .environment(\.forgeSidebarCollapsed, false)
    }
    .task(id: tab) {
      await loadDataForTab(tab)
    }
  }

  private var settingsNavigationColumn: some View {
    let matches = filteredSettingsTabs
    let trimmed = settingsSearchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    return VStack(alignment: .leading, spacing: 0) {
      // Traffic-light clearance + "← 返回应用" (Codex-style)
      Button(action: onBackToApp) {
        HStack(alignment: .center, spacing: 8) {
          ForgeIcon(.arrowRight, size: 13)
            .scaleEffect(x: -1, y: 1)
            .foregroundStyle(theme.ink.secondary.color)
            .frame(width: ForgeRhythm.navIconBox, height: ForgeRhythm.navIconBox)
          Text("返回应用")
            .font(.system(size: ForgeRhythm.navTextSize, weight: .medium))
            .foregroundStyle(theme.ink.primary.color)
          Spacer(minLength: 4)
        }
        .padding(.horizontal, 10)
        .frame(height: 32)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .forgeHoverFill(cornerRadius: theme.radii.control)
      .padding(.horizontal, 8)
      .padding(.top, 40)
      .help("返回应用 (⌘,)")
      .accessibilityIdentifier("settings.backToApp")

      ForgeSearchField(placeholder: "搜索设置…", text: $settingsSearchQuery)
        .onSubmit {
          if let first = matches.first {
            tab = first
          }
        }
        .padding(.horizontal, 12)
        .padding(.top, 8)
        .padding(.bottom, 10)

      ForgeScrollView {
        VStack(alignment: .leading, spacing: 16) {
          if trimmed.isEmpty {
            VStack(alignment: .leading, spacing: 2) {
              Text("当前助手")
                .font(.system(size: 10.5, weight: .semibold))
                .foregroundStyle(theme.ink.tertiary.color)
                .padding(.horizontal, 10)
                .padding(.bottom, 2)

              Button {
                tab = .bot
              } label: {
                HStack(alignment: .center, spacing: 8) {
                  ForgeBotMascotView(
                    isTyping: model.busy,
                    overrideStyle: model.activeBotMascotStyle,
                    scale: 0.18
                  )
                  .frame(width: 18, height: 18)
                  Text(model.activeBot.name)
                    .font(.system(size: ForgeRhythm.navTextSize, weight: .medium))
                    .foregroundStyle(theme.ink.primary.color)
                    .lineLimit(1)
                  Spacer(minLength: 4)
                  ForgeIcon(.arrowUpRight, size: 11)
                    .foregroundStyle(theme.ink.tertiary.color)
                }
                .padding(.horizontal, 10)
                .frame(height: 32)
                .contentShape(Rectangle())
              }
              .buttonStyle(.plain)
              .forgeHoverFill(cornerRadius: theme.radii.control)
            }
          }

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
                    SettingsNavRow(
                      item: item,
                      isSelected: tab == item,
                      providerReady: model.selectedProviderReady,
                      credentialCount: model.brokeredCredentials.count
                    ) {
                      tab = item
                    }
                  }
                }
              }
            }
          }
        }
        .padding(.horizontal, 8)
        .padding(.top, 4)
        .padding(.bottom, 16)
      }
    }
  }

  private var settingsDetailHeader: some View {
    VStack(alignment: .leading, spacing: 6) {
      Text(tab.rawValue)
        .font(.system(size: 22, weight: .semibold))
        .foregroundStyle(theme.ink.primary.color)
      Text(tab.subtitle)
        .font(.system(size: 12.5))
        .foregroundStyle(theme.ink.secondary.color)
        .fixedSize(horizontal: false, vertical: true)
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
    VStack(alignment: .leading, spacing: 24) {
      HStack(spacing: 16) {
        VStack(alignment: .leading, spacing: 3) {
          Text("外观")
            .font(.system(size: 13.5, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          Text("选择浅色、深色或跟随系统外观。")
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.tertiary.color)
        }
        Spacer()
        ForgeSegmentedControl(
          options: ForgeAppearanceMode.allCases,
          selection: $appearanceStore.mode,
          title: { $0.title }
        )
      }

      Rectangle()
        .fill(theme.strokes.hairline.color.opacity(0.6))
        .frame(height: 0.5)

      HStack(spacing: 16) {
        VStack(alignment: .leading, spacing: 3) {
          Text("主按钮颜色")
            .font(.system(size: 13.5, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          Text("自定义应用内主要操作按钮的强调色。")
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.tertiary.color)
        }
        Spacer()
        HStack(spacing: 8) {
          ForEach(ForgeButtonColorPreset.allCases.filter { $0 != .custom }) { preset in
            let isSelected = appearanceStore.buttonColorPreset == preset
            let spec = preset.swatchSpec(
              isDark: theme.isDark, customHex: appearanceStore.customButtonColorHex)
            Button {
              appearanceStore.buttonColorPreset = preset
            } label: {
              Circle()
                .fill(spec.color)
                .frame(width: 20, height: 20)
                .overlay(
                  Circle()
                    .strokeBorder(
                      isSelected ? theme.strokes.focusRing.color : theme.strokes.hairline.color,
                      lineWidth: isSelected ? 2 : 0.75
                    )
                    .padding(-3)
                )
                .overlay {
                  if isSelected {
                    ForgeIcon(.check, size: 10)
                      .foregroundStyle(
                        spec.relativeLuminance > 0.56
                          ? ForgeColorSpec(hex: 0x151821).color
                          : .white
                      )
                  }
                }
            }
            .buttonStyle(.plain)
            .help(preset.title)
          }

          ColorPicker("", selection: $appearanceStore.customSwiftUIColor, supportsOpacity: false)
            .labelsHidden()
            .frame(width: 24, height: 22)
            .help("自定义主按钮颜色")

          Button("示例") {}
            .buttonStyle(.forgePrimary)
            .allowsHitTesting(false)
        }
      }

      Rectangle()
        .fill(theme.strokes.hairline.color.opacity(0.6))
        .frame(height: 0.5)

      ForgeMascotPickerGallery()
      SettingsSidebarPreferencesRow()
    }
  }
}

private struct SettingsNavRow: View {
  let item: SettingsTab
  let isSelected: Bool
  let providerReady: Bool
  let credentialCount: Int
  let action: () -> Void
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    Button(action: action) {
      HStack(alignment: .center, spacing: ForgeRhythm.navIconTextGap) {
        ForgeIcon(systemName: item.systemSymbol, size: ForgeRhythm.navIconSize)
          .foregroundStyle(isSelected ? theme.ink.primary.color : theme.ink.secondary.color)
          .frame(width: ForgeRhythm.navIconBox, height: ForgeRhythm.navIconBox, alignment: .center)
        Text(item.rawValue)
          .font(.system(size: ForgeRhythm.navTextSize, weight: isSelected ? .medium : .regular))
          .foregroundStyle(isSelected ? theme.ink.primary.color : theme.ink.secondary.color)
          .lineLimit(1)
        Spacer(minLength: 4)
        if item == .models {
          Circle()
            .fill(providerReady ? theme.semantic.delivered.color : theme.semantic.decision.color)
            .frame(width: 6, height: 6)
        } else if item == .credentials && credentialCount > 0 {
          Text("\(credentialCount)")
            .font(.system(size: 10.5, design: .monospaced))
            .foregroundStyle(theme.ink.tertiary.color)
        }
      }
      .padding(.horizontal, 10)
      .frame(height: ForgeRhythm.navRowHeight)
      .background(
        isSelected ? theme.surfaces.sidebarSelection.color : .clear,
        in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
      )
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .contentShape(Rectangle())
    .forgeHoverFill(cornerRadius: theme.radii.control)
  }
}
