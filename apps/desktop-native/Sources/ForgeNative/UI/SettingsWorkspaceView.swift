import AppKit
import SwiftUI

enum SettingsTab: String, CaseIterable, Identifiable {
  case general = "外观与通用"
  case models = "模型服务"
  case credentials = "凭据与密钥"
  case security = "授权与安全"
  case backup = "数据与备份"
  case runtime = "运行环境"
  var id: String { rawValue }
}

private enum SettingsNavGroup: String, CaseIterable, Identifiable {
  case general = "基础与体验"
  case aiAndConnections = "智能体与连接"
  case securityAndSystem = "安全与系统"
  var id: String { rawValue }
}

extension SettingsTab {
  fileprivate var navGroup: SettingsNavGroup {
    switch self {
    case .general:
      return .general
    case .models, .credentials:
      return .aiAndConnections
    case .security, .backup, .runtime:
      return .securityAndSystem
    }
  }

  fileprivate var systemSymbol: String {
    switch self {
    case .general: return "slider.horizontal.3"
    case .models: return "cpu"
    case .credentials: return "key"
    case .security: return "checkmark.shield"
    case .backup: return "externaldrive"
    case .runtime: return "stethoscope"
    }
  }

  fileprivate var subtitle: String {
    switch self {
    case .general:
      return "外观主题与当前工作区默认授权策略。"
    case .models:
      return "模型编排路由、服务配置、连通性测试与受管 API Key。"
    case .credentials:
      return "统一管理外部服务的代理凭据、会话绑定与作用域。"
    case .security:
      return "工作流外发审批策略、本地安全扫描与权限边界。"
    case .backup:
      return "全局配置与隔离数据的灾备导出、校验及恢复预览。"
    case .runtime:
      return "本地运行环境健康度、MCP 连接状态与磁盘缓存清理。"
    }
  }

  fileprivate var searchKeywords: String {
    switch self {
    case .general:
      return "外观 主题 亮色 暗色 通用 权限 请求确认 完全访问 theme appearance permission general"
    case .models:
      return "模型 路由 编排 服务 api key provider routing auto model fallback"
    case .credentials:
      return "凭据 密钥 账号 登录 oauth vault credential token session mfa"
    case .security:
      return "授权 安全 策略 矩阵 扫描 审批 policy security scan workflow approval"
    case .backup:
      return "数据 备份 恢复 灾备 迁移 导出 backup restore export migration"
    case .runtime:
      return "运行 环境 诊断 清理 缓存 连接 runtime diagnostics cleanup mcp"
    }
  }

  fileprivate func matchesSearch(_ query: String) -> Bool {
    let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !q.isEmpty else { return true }
    return rawValue.lowercased().contains(q)
      || subtitle.lowercased().contains(q)
      || searchKeywords.lowercased().contains(q)
      || navGroup.rawValue.lowercased().contains(q)
  }
}

private enum BackupExportModeOption: String, CaseIterable, Identifiable {
  case fullBackup = "full_backup"
  case designOnly = "design_only"
  var id: String { rawValue }
  var title: String {
    switch self {
    case .fullBackup: return "完整灾备包（含隔离数据）"
    case .designOnly: return "轻量迁移包（仅配置与设计）"
    }
  }
}

private struct BackupDomainRowItem: Identifiable {
  let id: String
  let title: String
  let description: String
  let supported: Bool
  let itemCount: Int
  let totalBytes: Int64
  let dataPath: String
  let includesSensitiveData: Bool
}

private struct RecentBackupRowItem: Identifiable {
  let id: String
  let bundleDir: String
  let mode: String
  let createdAt: String
  let domains: [String]
}

private struct BackupRestoreDomainPreviewItem: Identifiable {
  let id: String
  let title: String
  let supported: Bool
  let itemCount: Int
  let willAddCount: Int
  let willOverwriteCount: Int
  let summary: String
}

private struct BackupRestorePreviewState {
  let bundleDir: String
  let backupId: String
  let sourceKind: String
  let mode: String
  let createdAt: String
  let valid: Bool
  let errors: [String]
  let domains: [BackupRestoreDomainPreviewItem]
}


/// Scalable two-column open-canvas Settings workspace:
/// grouped searchable navigation sidebar on the left + focused open-canvas detail on the right.
struct SettingsWorkspaceView: View {
  @ObservedObject var model: NativeWorkspace
  @Binding var sidebarCollapsed: Bool
  @Binding var tab: SettingsTab
  @ObservedObject private var routingStore: DetaillessRoutingPolicyStore = .shared
  @EnvironmentObject private var appearanceStore: ForgeAppearanceStore
  @Environment(\.forgeTheme) private var theme
  @State private var settingsSearchQuery = ""

  // Model testing & credential management state
  @State private var testingProviderId: String?
  @State private var modelStatusNotice: (text: String, isError: Bool)?
  @State private var newKeyEndpoint = ""
  @State private var newKeyLabel = ""
  @State private var showNewKeyForm = false

  // Brokered Credential Vault enroll form state
  @State private var showEnrollForm = false
  @State private var enrollOrigin = ""
  @State private var enrollProtocol = "browser_session"
  @State private var enrollProvider = ""
  @State private var enrollAccount = ""
  @State private var enrollScopes: Set<String> = ["read"]
  @State private var enrollMfaRequired = true

  // Runtime cleanup state
  @State private var cleanupLoading = false
  @State private var cleanupError: String?
  @State private var cleanupSafeCount = 0
  @State private var cleanupTotalCount = 0
  @State private var cleanupBytes: Int64 = 0
  @State private var cleanupCandidates:
    [(id: String, title: String, kind: String, reason: String, safe: Bool)] = []
  @State private var cleanupNotice: String?

  // Global Data & Backup state
  @State private var backupLoading = false
  @State private var backupDomains: [BackupDomainRowItem] = []
  @State private var selectedBackupDomains: Set<String> = ["extensions"]
  @State private var backupExportMode: BackupExportModeOption = .fullBackup
  @State private var backupRootPath: String?
  @State private var recentBackups: [RecentBackupRowItem] = []
  @State private var lastExportedBackupPath: String?
  @State private var restorePreview: BackupRestorePreviewState?
  @State private var backupBanner: (text: String, isError: Bool)?

  private let availableProtocols: [(id: String, label: String)] = [
    ("browser_session", "浏览器会话"),
    ("oauth2", "OAuth 2.0"),
    ("api_key", "API Key"),
    ("imap_smtp", "IMAP / SMTP"),
    ("local_vault", "本地凭据库"),
    ("totp", "TOTP 双因素"),
  ]

  private let availableScopes: [(id: String, label: String)] = [
    ("read", "读取"),
    ("draft", "草稿"),
    ("publish", "发布"),
    ("delete", "删除"),
    ("payment", "支付"),
  ]

  private var enrollHasHighRisk: Bool {
    enrollScopes.contains("publish") || enrollScopes.contains("delete")
      || enrollScopes.contains("payment")
  }

  private var isCurrentTabLoading: Bool {
    switch tab {
    case .general:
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
          if tab != .general {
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
            case .models:
              modelsSection
            case .credentials:
              credentialsVaultSection
            case .security:
              securityAndPoliciesSection
            case .backup:
              backupSection
            case .runtime:
              runtimeSection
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
    case .general:
      break
    case .models:
      await model.loadSettingsPage()
    case .credentials:
      await model.loadBrokeredCredentials()
    case .security:
      await model.loadWorkflowGovernance()
    case .backup:
      await loadBackupSnapshot()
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

      ForgeOpenSection(
        "仓库默认权限",
        subtitle: "控制智能体访问当前项目工作区时的授权策略。",
        showTopDivider: true
      ) {
        HStack(spacing: 8) {
          Button("请求确认") {
            Task { _ = await model.setRepositoryAccessMode("request") }
          }
          .buttonStyle(model.repositoryAccessMode == "request" ? .forgePrimary : .forgeSecondary)

          Button("完全访问") {
            Task { _ = await model.setRepositoryAccessMode("full_access") }
          }
          .buttonStyle(
            model.repositoryAccessMode == "full_access" ? .forgePrimary : .forgeSecondary)
        }
      }
    }
  }

  // MARK: - Models, Routing & Managed API Keys

  private var modelsSection: some View {
    let profiles = model.localApiSettings?.profiles ?? []
    let currentModelId = model.selectedApiModel.trimmingCharacters(in: .whitespacesAndNewlines)
    let profileModelIds = profiles.map(\.model).filter {
      !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
    let availableModelIds: [String] = {
      var seen = Set<String>()
      var ordered: [String] = []
      for id in ([currentModelId] + profileModelIds) where !id.isEmpty {
        if seen.insert(id).inserted { ordered.append(id) }
      }
      return ordered
    }()
    let effectiveRouting = routingStore.policy.resolveEffectiveSelection(
      availableModelIds: availableModelIds)
    return VStack(alignment: .leading, spacing: 24) {
      ForgeOpenSection(
        "智能模型编排与路由",
        subtitle: "默认由 Forge 按任务复杂度自动匹配模型，也可固定偏好或严格锁定单一模型。"
      ) {
        VStack(alignment: .leading, spacing: 12) {
          HStack(spacing: 12) {
            Text("路由模式")
              .font(.system(size: 12, weight: .medium))
              .foregroundStyle(theme.ink.secondary.color)
              .frame(width: 72, alignment: .leading)
            ForgeSegmentedControl(
              options: DetaillessRoutingSelectionMode.allCases,
              selection: $routingStore.policy.selectionMode,
              title: { $0.label }
            )
          }

          if routingStore.policy.selectionMode == .auto {
            HStack(spacing: 12) {
              Text("Auto 目标")
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(theme.ink.secondary.color)
                .frame(width: 72, alignment: .leading)
              ForgeSegmentedControl(
                options: DetaillessAutoOptimizeTarget.allCases,
                selection: $routingStore.policy.optimizeFor,
                title: { $0.label }
              )
            }
          } else {
            HStack(spacing: 12) {
              Text("首选模型")
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(theme.ink.secondary.color)
                .frame(width: 72, alignment: .leading)
              ForgeFlatMenuTrigger(
                systemName: "cpu",
                helpText: "选择全局首选模型",
                title: routingStore.policy.preferredModelId ?? "未指定（回退 Auto）"
              ) {
                Button("清除首选（回退 Auto）") {
                  routingStore.policy.preferredModelId = nil
                }
                if !availableModelIds.isEmpty {
                  Divider()
                  ForEach(availableModelIds, id: \.self) { modelId in
                    Button {
                      routingStore.policy.preferredModelId = modelId
                    } label: {
                      if routingStore.policy.preferredModelId == modelId {
                        Label(modelId, systemImage: "checkmark")
                      } else {
                        Text(modelId)
                      }
                    }
                  }
                }
              }
            }

            if routingStore.policy.selectionMode == .preference {
              HStack(spacing: 12) {
                Text("降级备选")
                  .font(.system(size: 12, weight: .medium))
                  .foregroundStyle(theme.ink.secondary.color)
                  .frame(width: 72, alignment: .leading)
                ForgeFlatMenuTrigger(
                  systemName: "arrow.triangle.branch",
                  helpText: "当首选模型不可用时的降级模型",
                  title: routingStore.policy.fallbackModelId ?? "自动选择可用模型"
                ) {
                  Button("自动选择可用模型") {
                    routingStore.policy.fallbackModelId = nil
                  }
                  if !availableModelIds.isEmpty {
                    Divider()
                    ForEach(availableModelIds, id: \.self) { modelId in
                      Button {
                        routingStore.policy.fallbackModelId = modelId
                      } label: {
                        if routingStore.policy.fallbackModelId == modelId {
                          Label(modelId, systemImage: "checkmark")
                        } else {
                          Text(modelId)
                        }
                      }
                    }
                  }
                }
              }
            }
          }

          ForgeListContainer {
            ForgeListRow(verticalPadding: 8) {
              HStack {
                Text("当前生效策略")
                  .font(.system(size: 12))
                  .foregroundStyle(theme.ink.secondary.color)
                Spacer()
                HStack(spacing: 6) {
                  if let chosen = effectiveRouting.modelId, !chosen.isEmpty {
                    ForgeMetaBadge(
                      text: chosen,
                      tone: effectiveRouting.fellBack ? .caution : .positive
                    )
                  } else if routingStore.policy.selectionMode == .strictPin {
                    ForgeMetaBadge(text: "无匹配模型（fail-closed）", tone: .critical)
                  }
                  Text(effectiveRouting.precedence)
                    .font(.system(size: 11.5, design: .monospaced))
                    .foregroundStyle(theme.ink.primary.color)
                }
              }
            }
            ForgeListRow(showDivider: false, verticalPadding: 8) {
              HStack {
                Text("优先级顺序")
                  .font(.system(size: 12))
                  .foregroundStyle(theme.ink.secondary.color)
                Spacer()
                Text(DetaillessRoutingPolicy.precedenceOrder.joined(separator: " > "))
                  .font(.system(size: 10.5, design: .monospaced))
                  .foregroundStyle(theme.ink.tertiary.color)
              }
            }
          }
        }
      }

      if let notice = modelStatusNotice {
        HStack(spacing: 8) {
          Image(systemName: notice.isError ? "exclamationmark.triangle" : "checkmark.circle")
            .font(.system(size: 11.5))
            .foregroundStyle(
              notice.isError ? theme.semantic.decision.color : theme.semantic.delivered.color)
          Text(notice.text)
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.secondary.color)
          Spacer()
          Button("关闭") { modelStatusNotice = nil }
            .buttonStyle(.forgeGhost)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(
          theme.surfaces.canvasRecessed.color,
          in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
        )
      }

      ForgeOpenSection(
        "已配置模型服务",
        subtitle: "选择当前对话默认模型服务，或发起最小化连通性探测。"
      ) {
        ForgeListContainer {
          let isCodexSelected = model.selectedProvider == "codex_chatgpt"
          let codexStatus = model.codexChatgptStatus
          let codexBadge: (text: String, tone: ForgeNeutralTone) = {
            if model.codexChatgptChecking { return ("检测中…", .neutral) }
            guard let codexStatus else { return ("未检测", .neutral) }
            if codexStatus.signedIn {
              if let plan = codexStatus.planType, !plan.isEmpty {
                return ("已登录 · \(plan)", .positive)
              }
              return ("已登录", .positive)
            }
            return codexStatus.installed ? ("未登录 ChatGPT", .caution) : ("未检测到 Codex", .neutral)
          }()
          let codexSubtitle: String = {
            if let email = codexStatus?.email, !email.isEmpty, codexStatus?.signedIn == true {
              return "账号：\(email) · 工具执行全走 Forge 底层控制面"
            }
            return "通过本地 Codex App Server 登录态调用，工具执行全走 Forge 底层控制面"
          }()
          ForgeListRow(showDivider: false, selected: isCodexSelected, verticalPadding: 10) {
            HStack(spacing: 10) {
              VStack(alignment: .leading, spacing: 2) {
                Text("ChatGPT（Codex 订阅额度）")
                  .font(.system(size: 12.5, weight: isCodexSelected ? .semibold : .medium))
                  .foregroundStyle(theme.ink.primary.color)
                Text(codexSubtitle)
                  .font(.system(size: 10.5))
                  .foregroundStyle(theme.ink.tertiary.color)
                  .lineLimit(1)
                  .truncationMode(.middle)
              }
              Spacer()
              ForgeMetaBadge(text: codexBadge.text, tone: codexBadge.tone, showDot: true)
              Button(model.codexChatgptChecking ? "检查中…" : "检查") {
                Task { await model.refreshCodexChatgptStatus() }
              }
              .buttonStyle(.forgeGhost)
              .disabled(model.codexChatgptChecking || model.codexChatgptLoggingIn)

              if codexStatus?.installed == true && codexStatus?.signedIn != true {
                Button(model.codexChatgptLoggingIn ? "登录中…" : "登录 ChatGPT") {
                  Task {
                    do {
                      try await model.loginCodexChatgpt()
                      if model.codexChatgptStatus?.signedIn == true {
                        modelStatusNotice = ("ChatGPT（Codex 订阅额度）已登录就绪。", false)
                      } else {
                        modelStatusNotice = ("未能确认 ChatGPT 登录态，请重试。", true)
                      }
                    } catch {
                      modelStatusNotice = ("ChatGPT 登录失败：\(error.localizedDescription)", true)
                    }
                  }
                }
                .buttonStyle(.forgeSecondary)
                .disabled(model.codexChatgptLoggingIn || model.codexChatgptChecking)
              }

              if codexStatus?.signedIn == true {
                Button(testingProviderId == "codex_chatgpt" ? "测试中…" : "测试") {
                  testingProviderId = "codex_chatgpt"
                  Task {
                    do {
                      try await model.testCodexChatgpt()
                      modelStatusNotice = ("模型服务「ChatGPT（Codex 订阅额度）」连通性探测通过。", false)
                    } catch {
                      modelStatusNotice = ("测试失败：\(error.localizedDescription)", true)
                    }
                    testingProviderId = nil
                  }
                }
                .buttonStyle(.forgeGhost)
                .disabled(testingProviderId != nil)
              }

              if !isCodexSelected {
                Button("选用") {
                  model.selectThreadProvider("codex_chatgpt")
                }
                .buttonStyle(.forgeSecondary)
              }
            }
          }
        }
        if profiles.isEmpty {
          ForgeInlineEmptyNotice("暂无本地模型服务配置。")
        } else {
          ForgeListContainer {
            ForEach(Array(profiles.enumerated()), id: \.element.id) { idx, profile in
              let isSelected = model.selectedProvider == profile.providerId
              ForgeListRow(
                showDivider: idx < profiles.count - 1, selected: isSelected, verticalPadding: 10
              ) {
                HStack(spacing: 10) {
                  VStack(alignment: .leading, spacing: 2) {
                    Text(profile.label)
                      .font(.system(size: 12.5, weight: isSelected ? .semibold : .medium))
                      .foregroundStyle(theme.ink.primary.color)
                    Text("\(profile.model) · \(profile.apiProtocol) · \(profile.endpoint)")
                      .font(.system(size: 10.5, design: .monospaced))
                      .foregroundStyle(theme.ink.tertiary.color)
                      .lineLimit(1)
                      .truncationMode(.middle)
                  }
                  Spacer()
                  ForgeMetaBadge(
                    text: profile.endpointReady ? "可用" : "未就绪",
                    tone: profile.endpointReady ? .positive : .neutral,
                    showDot: true
                  )
                  Button(testingProviderId == profile.providerId ? "测试中…" : "测试") {
                    testingProviderId = profile.providerId
                    Task {
                      do {
                        try await model.testSavedApiProfile(providerId: profile.providerId)
                        modelStatusNotice = ("模型服务「\(profile.label)」连通性探测通过。", false)
                      } catch {
                        modelStatusNotice = ("测试失败：\(error.localizedDescription)", true)
                      }
                      testingProviderId = nil
                    }
                  }
                  .buttonStyle(.forgeGhost)
                  .disabled(!profile.endpointReady || testingProviderId != nil)

                  if !isSelected {
                    Button("选用") {
                      model.selectThreadProvider(profile.providerId)
                    }
                    .buttonStyle(.forgeSecondary)
                  }
                }
              }
            }
          }
        }
      }

      ForgeOpenSection(
        "受管 API 密钥",
        subtitle: "由本地受管凭据存储安全保管的模型接口密钥，支持轮换、启停授权与删除。",
        showTopDivider: true
      ) {
        HStack {
          Button(showNewKeyForm ? "收起新建表单" : "新建受管密钥") {
            showNewKeyForm.toggle()
          }
          .buttonStyle(.forgeSecondary)
          Spacer()
        }

        if showNewKeyForm {
          VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 10) {
              TextField("Endpoint URL（例如 https://api.openai.com/v1）", text: $newKeyEndpoint)
                .textFieldStyle(.plain)
                .font(.system(size: 12))
                .padding(.horizontal, 10)
                .frame(height: 30)
                .background(
                  theme.surfaces.input.color,
                  in: RoundedRectangle(cornerRadius: 7, style: .continuous))

              TextField("标签名称（可选）", text: $newKeyLabel)
                .textFieldStyle(.plain)
                .font(.system(size: 12))
                .padding(.horizontal, 10)
                .frame(width: 180, height: 30)
                .background(
                  theme.surfaces.input.color,
                  in: RoundedRectangle(cornerRadius: 7, style: .continuous))

              Button("创建并授权") {
                let ep = newKeyEndpoint.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !ep.isEmpty else { return }
                Task {
                  if let ref = await model.createManagedApiCredential(
                    endpoint: ep,
                    label: newKeyLabel.isEmpty ? nil : newKeyLabel
                  ) {
                    modelStatusNotice = ("已创建受管密钥：\(ref)", false)
                    newKeyEndpoint = ""
                    newKeyLabel = ""
                    showNewKeyForm = false
                  }
                }
              }
              .buttonStyle(.forgePrimary)
              .disabled(
                newKeyEndpoint.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                  || model.settingsLoading)
            }
          }
          .padding(12)
          .background(
            theme.surfaces.canvasRecessed.color,
            in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
          )
        }

        if model.managedApiCredentials.isEmpty {
          ForgeInlineEmptyNotice("暂无受管 API 密钥。")
        } else {
          ForgeListContainer {
            ForEach(Array(model.managedApiCredentials.enumerated()), id: \.element.credentialRef) {
              idx, cred in
              ForgeListRow(
                showDivider: idx < model.managedApiCredentials.count - 1, verticalPadding: 9
              ) {
                HStack(spacing: 10) {
                  VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                      Text(cred.label)
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(theme.ink.primary.color)
                      ForgeMetaBadge(
                        text: cred.authorized ? "已授权" : "未授权",
                        tone: cred.authorized ? .positive : .neutral,
                        showDot: true
                      )
                    }
                    Text("\(cred.endpoint) · \(cred.credentialRef)")
                      .font(.system(size: 10.5, design: .monospaced))
                      .foregroundStyle(theme.ink.tertiary.color)
                      .lineLimit(1)
                      .truncationMode(.middle)
                  }
                  Spacer()
                  Button(cred.authorized ? "撤销授权" : "授权") {
                    Task {
                      _ = await model.setManagedApiCredentialAuthorization(
                        cred.credentialRef, authorized: !cred.authorized)
                    }
                  }
                  .buttonStyle(.forgeGhost)
                  Button("轮换") {
                    Task { _ = await model.rotateManagedApiCredential(cred.credentialRef) }
                  }
                  .buttonStyle(.forgeGhost)
                  Button("删除") {
                    Task { _ = await model.deleteManagedApiCredential(cred.credentialRef) }
                  }
                  .buttonStyle(.forgeDestructive)
                }
              }
            }
          }
        }
      }
    }
  }

  // MARK: - Brokered Credential Vault

  private var credentialsVaultSection: some View {
    VStack(alignment: .leading, spacing: 20) {
      ForgeOpenSection(
        "代理凭据库（Brokered Credential Vault）",
        subtitle: "所有外部站点与服务凭据均隔离在本地代理层，模型与工作流无法读取明文密码或会话 Cookie。"
      ) {
        HStack(spacing: 8) {
          Button(showEnrollForm ? "收起登记表单" : "登记新凭据连接") {
            showEnrollForm.toggle()
          }
          .buttonStyle(.forgePrimary)

          Button("刷新列表") {
            Task { await model.loadBrokeredCredentials() }
          }
          .buttonStyle(.forgeSecondary)
          .disabled(model.brokeredCredentialsLoading)

          Spacer()
        }

        if let err = model.brokeredCredentialsError, !err.isEmpty {
          Text(err)
            .font(.system(size: 11.5))
            .foregroundStyle(theme.semantic.decision.color)
        }

        if showEnrollForm {
          enrollCredentialForm
        }

        if model.brokeredCredentials.isEmpty {
          ForgeInlineEmptyNotice("尚未登记代理凭据连接。点击上方「登记新凭据连接」添加 OAuth、浏览器会话或邮箱连接。")
        } else {
          ForgeListContainer {
            ForEach(Array(model.brokeredCredentials.enumerated()), id: \.element.id) { idx, item in
              ForgeListRow(
                showDivider: idx < model.brokeredCredentials.count - 1, verticalPadding: 10
              ) {
                HStack(alignment: .top, spacing: 12) {
                  VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 8) {
                      Text(item.provider)
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(theme.ink.primary.color)
                      ForgeMetaBadge(
                        text: item.isActive ? "生效中" : "已吊销",
                        tone: item.isActive ? .positive : .neutral,
                        showDot: true
                      )
                      ForgeMetaBadge(text: item.protocolLabel, tone: .neutral)
                      if item.mfaOrHumanGateRequiredForHighRisk {
                        ForgeMetaBadge(text: "高危需人工确认", tone: .caution)
                      }
                    }

                    Text(
                      [item.origin, item.account, item.expirySummary].compactMap { $0 }.joined(
                        separator: " · ")
                    )
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(theme.ink.secondary.color)

                    if !item.allowedBusinessScopes.isEmpty {
                      Text("允许范围：\(item.allowedBusinessScopes.joined(separator: ", "))")
                        .font(.system(size: 11))
                        .foregroundStyle(theme.ink.tertiary.color)
                    }
                  }
                  Spacer()
                  if item.isActive {
                    HStack(spacing: 6) {
                      Button("续期 90 天") {
                        Task {
                          await model.refreshBrokeredCredential(item.credentialRef, ttlDays: 90)
                        }
                      }
                      .buttonStyle(.forgeSecondary)
                      .disabled(model.brokeredCredentialsLoading)

                      Button("吊销") {
                        Task {
                          await model.revokeBrokeredCredential(
                            item.credentialRef, reason: "Revoked in Settings")
                        }
                      }
                      .buttonStyle(.forgeDestructive)
                      .disabled(model.brokeredCredentialsLoading)
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  private var enrollCredentialForm: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 10) {
        TextField("服务商名称（如 GitHub、Gmail、Notion）", text: $enrollProvider)
          .textFieldStyle(.plain)
          .font(.system(size: 12))
          .padding(.horizontal, 10)
          .frame(height: 30)
          .background(
            theme.surfaces.input.color, in: RoundedRectangle(cornerRadius: 7, style: .continuous))

        TextField("目标站点 Origin（如 https://github.com）", text: $enrollOrigin)
          .textFieldStyle(.plain)
          .font(.system(size: 12))
          .padding(.horizontal, 10)
          .frame(height: 30)
          .background(
            theme.surfaces.input.color, in: RoundedRectangle(cornerRadius: 7, style: .continuous))

        TextField("账号标识（可选）", text: $enrollAccount)
          .textFieldStyle(.plain)
          .font(.system(size: 12))
          .padding(.horizontal, 10)
          .frame(width: 170, height: 30)
          .background(
            theme.surfaces.input.color, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
      }

      HStack(spacing: 8) {
        Text("接入协议")
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
        ForEach(availableProtocols, id: \.id) { proto in
          Button(proto.label) {
            enrollProtocol = proto.id
          }
          .buttonStyle(enrollProtocol == proto.id ? .forgePrimary : .forgeGhost)
        }
      }

      HStack(spacing: 8) {
        Text("业务范围")
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
        ForEach(availableScopes, id: \.id) { scope in
          let selected = enrollScopes.contains(scope.id)
          Button(scope.label) {
            if selected {
              if enrollScopes.count > 1 { enrollScopes.remove(scope.id) }
            } else {
              enrollScopes.insert(scope.id)
            }
            if enrollHasHighRisk { enrollMfaRequired = true }
          }
          .buttonStyle(selected ? .forgeSecondary : .forgeGhost)
        }
        Spacer()
        if enrollHasHighRisk {
          ForgeMetaBadge(text: "含高危操作 · 已锁定人工确认门禁", tone: .caution)
        } else {
          Button(enrollMfaRequired ? "高危确认：开启" : "高危确认：关闭") {
            enrollMfaRequired.toggle()
          }
          .buttonStyle(.forgeGhost)
        }
      }

      HStack {
        Spacer()
        Button("取消") { showEnrollForm = false }
          .buttonStyle(.forgeGhost)
        Button("确认登记") {
          Task {
            let ok = await model.enrollBrokeredCredential(
              origin: enrollOrigin,
              protocolKind: enrollProtocol,
              provider: enrollProvider,
              account: enrollAccount.isEmpty ? nil : enrollAccount,
              allowedBusinessScopes: Array(enrollScopes).sorted(),
              mfaOrHumanGateRequiredForHighRisk: enrollHasHighRisk ? true : enrollMfaRequired,
              ttlDays: 90
            )
            if ok {
              enrollOrigin = ""
              enrollProvider = ""
              enrollAccount = ""
              enrollScopes = ["read"]
              showEnrollForm = false
            }
          }
        }
        .buttonStyle(.forgePrimary)
        .disabled(
          enrollOrigin.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || enrollProvider.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || model.brokeredCredentialsLoading
        )
      }
    }
    .padding(14)
    .background(
      theme.surfaces.canvasRecessed.color,
      in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
    )
  }

  // MARK: - Security & Workflow Policy Matrix

  private var securityAndPoliciesSection: some View {
    VStack(alignment: .leading, spacing: 24) {
      ForgeOpenSection(
        "工作流权限与动态绑定概览",
        subtitle: "各工作流包自主声明的权限边界、风险审批门禁与凭据绑定状态（在「工作流」页中按声明动态配置）。"
      ) {
        if model.workflowCatalog.isEmpty {
          ForgeInlineEmptyNotice("当前尚未安装任何工作流包；安装后将在此展示其声明权限与绑定状态。")
        } else {
          ForgeListContainer {
            ForEach(Array(model.workflowCatalog.enumerated()), id: \.element.id) { idx, wf in
              ForgeListRow(showDivider: idx < model.workflowCatalog.count - 1, verticalPadding: 10) {
                HStack(spacing: 12) {
                  VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                      Text(wf.displayTitle)
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(theme.ink.primary.color)
                      ForgeMetaBadge(
                        text: wf.isActive ? "已启用" : "已停用",
                        tone: wf.isActive ? .positive : .neutral
                      )
                      if let risk = wf.riskLevel, !risk.isEmpty {
                        ForgeMetaBadge(
                          text: wf.requiresApproval ? "\(risk) · 需审批" : risk,
                          tone: wf.requiresApproval ? .caution : .neutral
                        )
                      }
                    }
                    HStack(spacing: 8) {
                      Text(wf.workflowId)
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundStyle(theme.ink.tertiary.color)
                      if !wf.permissions.isEmpty {
                        Text("权限：\(wf.permissions.joined(separator: ", "))")
                          .font(.system(size: 10.5))
                          .foregroundStyle(theme.ink.secondary.color)
                          .lineLimit(1)
                      }
                    }
                  }

                  Spacer()

                  if !wf.bindingsContract.isEmpty {
                    ForgeMetaBadge(
                      text: "绑定 \(wf.boundCount)/\(wf.bindingsContract.count)",
                      tone: wf.boundCount >= wf.bindingsContract.filter(\.required).count
                        ? .positive : .caution
                    )
                  }
                  if !wf.configSchema.isEmpty {
                    ForgeMetaBadge(
                      text: "参数 \(wf.config?.values.count ?? 0)/\(wf.configSchema.count)",
                      tone: .neutral
                    )
                  }
                }
              }
            }
          }
        }
      }

      ForgeOpenSection(
        "本地安全配置扫描",
        subtitle: "检测本机配置文件与仓库中的明文密钥、危险权限放行及未审查暴露面。",
        showTopDivider: true
      ) {
        HStack(spacing: 10) {
          Button(model.securityScanLoading ? "扫描中…" : "立即扫描本地安全配置") {
            Task { await model.runLocalSecurityScan() }
          }
          .buttonStyle(.forgePrimary)
          .disabled(model.securityScanLoading)

          if let report = model.securityScanReport {
            ForgeMetaBadge(
              text: report.statusLabel,
              tone: report.status == "ok" ? .positive : .caution,
              showDot: true
            )
            Text(
              "高危 \(report.activeHigh) · 中危 \(report.activeMedium) · 已审查 \(report.reviewedCount) · 检查文件 \(report.existingFileCount)"
            )
            .font(.system(size: 11, design: .monospaced))
            .foregroundStyle(theme.ink.secondary.color)
          }
          Spacer()
        }

        if let err = model.securityScanError, !err.isEmpty {
          Text(err)
            .font(.system(size: 11.5))
            .foregroundStyle(theme.semantic.decision.color)
        }

        if let report = model.securityScanReport {
          if report.activeFindings.isEmpty {
            ForgeInlineEmptyNotice("未发现未处理的风险项。")
          } else {
            ForgeListContainer {
              ForEach(Array(report.activeFindings.enumerated()), id: \.element.id) { idx, finding in
                ForgeDisclosureRow(showDivider: idx < report.activeFindings.count - 1) {
                  HStack(spacing: 8) {
                    ForgeMetaBadge(
                      text: finding.severity.uppercased(),
                      tone: finding.severity.lowercased() == "high" ? .caution : .neutral
                    )
                    Text(finding.title)
                      .font(.system(size: 12.5, weight: .medium))
                      .foregroundStyle(theme.ink.primary.color)
                      .lineLimit(1)
                    Spacer()
                    Text(finding.ruleId)
                      .font(.system(size: 10.5, design: .monospaced))
                      .foregroundStyle(theme.ink.tertiary.color)
                  }
                } detail: {
                  Text(finding.detail)
                    .font(.system(size: 11.5))
                    .foregroundStyle(theme.ink.secondary.color)
                  Text(finding.filePath)
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(theme.ink.tertiary.color)
                    .textSelection(.enabled)
                  if !finding.snippet.isEmpty {
                    Text(finding.snippet)
                      .font(.system(size: 10.5, design: .monospaced))
                      .foregroundStyle(theme.ink.secondary.color)
                      .padding(8)
                      .frame(maxWidth: .infinity, alignment: .leading)
                      .background(
                        theme.surfaces.canvasRecessed.color,
                        in: RoundedRectangle(cornerRadius: 6, style: .continuous)
                      )
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  // MARK: - Runtime & Diagnostics

  private var runtimeSection: some View {
    VStack(alignment: .leading, spacing: 22) {
      ForgeOpenSection(
        "本地运行环境与连接",
        subtitle: "展示当前 Forge Controller 运行状态、隧道健康度与自愈修复。"
      ) {
        ForgeListContainer {
          ForgeListRow {
            HStack {
              Text("运行状态")
                .font(.system(size: 12.5))
                .foregroundStyle(theme.ink.secondary.color)
              Spacer()
              ForgeMetaBadge(
                text: model.runtimeStatus?.label ?? "未读取",
                tone: (model.runtimeStatus?.ready == true) ? .positive : .neutral,
                showDot: true
              )
            }
          }
          if let conn = model.connectionStatus {
            ForgeListRow {
              HStack {
                Text(conn.controller.title)
                  .font(.system(size: 12.5))
                  .foregroundStyle(theme.ink.secondary.color)
                Spacer()
                ForgeMetaBadge(
                  text: conn.controller.ready ? "就绪" : "未就绪",
                  tone: conn.controller.ready ? .positive : .caution,
                  showDot: true
                )
              }
            }
            ForgeListRow(showDivider: model.runtimeStatus?.detail.isEmpty == false) {
              HStack {
                Text(conn.tunnel.title)
                  .font(.system(size: 12.5))
                  .foregroundStyle(theme.ink.secondary.color)
                Spacer()
                ForgeMetaBadge(
                  text: conn.tunnel.ready ? "就绪" : "未连接",
                  tone: conn.tunnel.ready ? .positive : .neutral,
                  showDot: true
                )
              }
            }
          }
          if let detail = model.runtimeStatus?.detail, !detail.isEmpty {
            ForgeListRow(showDivider: false) {
              Text(detail)
                .font(.system(size: 11.5))
                .foregroundStyle(theme.ink.secondary.color)
            }
          }
        }

        HStack(spacing: 8) {
          Button("刷新状态") {
            Task { await model.loadRuntimePage() }
          }
          .buttonStyle(.forgeSecondary)
          .disabled(model.runtimeLoading)

          Button(model.runtimeLoading ? "诊断中…" : "运行诊断") {
            Task { await model.diagnoseRuntime() }
          }
          .buttonStyle(.forgeSecondary)
          .disabled(model.runtimeLoading)

          if model.connectionStatus?.repairAvailable == true {
            Button(model.connectionStatus?.repairLabel ?? "修复连接") {
              Task { await model.repairControllerConnection() }
            }
            .buttonStyle(.forgePrimary)
            .disabled(model.connectionLoading)
          }
          Spacer()
        }
      }

      if let diag = model.runtimeDiagnostics {
        ForgeOpenSection(
          "诊断探针结果（通过 \(diag.passed) / 失败 \(diag.failed)）",
          showTopDivider: true
        ) {
          ForgeListContainer {
            ForEach(Array(diag.probes.enumerated()), id: \.element.id) { idx, probe in
              ForgeListRow(showDivider: idx < diag.probes.count - 1, verticalPadding: 7) {
                HStack {
                  Text(probe.label)
                    .font(.system(size: 12))
                    .foregroundStyle(theme.ink.primary.color)
                  Spacer()
                  ForgeMetaBadge(
                    text: probe.ok ? "通过" : "失败",
                    tone: probe.ok ? .positive : .caution,
                    showDot: true
                  )
                }
              }
            }
          }
        }
      }

      runtimeCleanupSection
    }
  }

  private var runtimeCleanupSection: some View {
    ForgeOpenSection(
      "本地运行环境清理",
      subtitle: "扫描并安全清理当前工作区的临时目录、已结束任务、旧版运行记录与历史提醒。",
      showTopDivider: true
    ) {
      HStack(spacing: 8) {
        Button(cleanupLoading ? "扫描中…" : "扫描可清理项") {
          Task { await previewRuntimeCleanup() }
        }
        .buttonStyle(.forgeSecondary)
        .disabled(cleanupLoading || model.repoId == nil)

        if cleanupSafeCount > 0 {
          Button("清理安全项（\(cleanupSafeCount)）") {
            Task { await applyRuntimeCleanup() }
          }
          .buttonStyle(.forgeDestructive)
          .disabled(cleanupLoading)
        }

        if cleanupTotalCount > 0 {
          let formattedSize = ByteCountFormatter.string(
            fromByteCount: cleanupBytes, countStyle: .file)
          Text("共 \(cleanupTotalCount) 项 · 可安全清理 \(cleanupSafeCount) 项（\(formattedSize)）")
            .font(.system(size: 11, design: .monospaced))
            .foregroundStyle(theme.ink.secondary.color)
        }
        Spacer()
      }

      if let cleanupNotice, !cleanupNotice.isEmpty {
        Text(cleanupNotice)
          .font(.system(size: 11.5))
          .foregroundStyle(theme.semantic.delivered.color)
      }

      if let cleanupError, !cleanupError.isEmpty {
        Text(cleanupError)
          .font(.system(size: 11.5))
          .foregroundStyle(theme.semantic.decision.color)
      }

      if !cleanupCandidates.isEmpty {
        ForgeListContainer {
          ForEach(Array(cleanupCandidates.prefix(15).enumerated()), id: \.element.id) { idx, item in
            ForgeListRow(
              showDivider: idx < min(cleanupCandidates.count, 15) - 1, verticalPadding: 7
            ) {
              HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                  HStack(spacing: 6) {
                    Text(item.title)
                      .font(.system(size: 12, weight: .medium))
                      .foregroundStyle(theme.ink.primary.color)
                      .lineLimit(1)
                    ForgeMetaBadge(text: item.kind, tone: .neutral)
                  }
                  Text(item.reason)
                    .font(.system(size: 10.5))
                    .foregroundStyle(theme.ink.tertiary.color)
                    .lineLimit(1)
                }
                Spacer()
                ForgeMetaBadge(
                  text: item.safe ? "可安全清理" : "占用中",
                  tone: item.safe ? .positive : .caution
                )
              }
            }
          }
        }
      }
    }
  }

  private func previewRuntimeCleanup() async {
    guard let repoId = model.repoId else { return }
    cleanupLoading = true
    cleanupError = nil
    cleanupNotice = nil
    defer { cleanupLoading = false }
    do {
      let raw = try await ForgeBridge.request(
        "runtime_cleanup_preview",
        [
          "repoId": repoId,
          "minAgeMinutes": 30,
          "includeTempDirs": true,
          "includeTerminalLocalJobs": true,
          "includeLegacyRuns": true,
          "includeHistoricalAttention": true,
          "maxCandidates": 50,
          "applyMode": "sync",
        ]
      )
      let summary = raw["summary"] as? [String: Any] ?? [:]
      cleanupTotalCount = summary["total"] as? Int ?? 0
      cleanupSafeCount = summary["safe"] as? Int ?? 0
      cleanupBytes = (summary["logicalBytes"] as? NSNumber)?.int64Value ?? 0
      let rows = raw["candidates"] as? [[String: Any]] ?? []
      cleanupCandidates = rows.compactMap { row in
        guard let kind = row["kind"] as? String,
          let reason = row["reason"] as? String,
          let safe = row["safe"] as? Bool
        else { return nil }
        let cid = row["id"] as? String
        let pathStr = row["path"] as? String
        let title =
          (cid?.isEmpty == false ? cid : nil)
          ?? (pathStr.map { URL(fileURLWithPath: $0).lastPathComponent })
          ?? kind
        let kindLabel: String = {
          switch kind {
          case "temp_dir": return "临时目录"
          case "local_job": return "Local Job"
          case "legacy_run": return "Legacy Run"
          case "attention_marker": return "历史提醒"
          default: return kind
          }
        }()
        return (
          id: "\(kind):\(cid ?? pathStr ?? reason)", title: title, kind: kindLabel, reason: reason,
          safe: safe
        )
      }
      if cleanupCandidates.isEmpty {
        cleanupNotice = "当前工作区运行环境很干净，没有可清理的冗余项。"
      }
    } catch {
      cleanupError = "扫描失败：\(error.localizedDescription)"
    }
  }

  private func applyRuntimeCleanup() async {
    guard let repoId = model.repoId else { return }
    cleanupLoading = true
    cleanupError = nil
    cleanupNotice = nil
    defer { cleanupLoading = false }
    do {
      let raw = try await ForgeBridge.request(
        "runtime_cleanup_apply",
        [
          "repoId": repoId,
          "minAgeMinutes": 30,
          "includeTempDirs": true,
          "includeTerminalLocalJobs": true,
          "includeLegacyRuns": true,
          "includeHistoricalAttention": true,
          "maxCandidates": 50,
          "confirmCleanup": true,
          "requestId": "native-cleanup-\(UUID().uuidString)",
          "applyMode": "sync",
        ]
      )
      let removed = raw["removed"] as? Int ?? 0
      let failed = raw["failed"] as? Int ?? 0
      cleanupNotice =
        failed > 0
        ? "清理完成：已移除 \(removed) 项，\(failed) 项未能清理。"
        : "清理完成：已安全移除 \(removed) 项冗余运行数据。"
      cleanupCandidates = []
      cleanupSafeCount = 0
      cleanupTotalCount = 0
      cleanupBytes = 0
    } catch {
      cleanupError = "执行清理失败：\(error.localizedDescription)"
    }
  }

  // MARK: - Data & Backup

  private var backupSection: some View {
    VStack(alignment: .leading, spacing: 24) {
      if let banner = backupBanner {
        HStack(spacing: 8) {
          Image(systemName: banner.isError ? "exclamationmark.triangle" : "checkmark.circle")
            .font(.system(size: 11.5))
            .foregroundStyle(
              banner.isError ? theme.semantic.decision.color : theme.semantic.delivered.color)
          Text(banner.text)
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.secondary.color)
            .lineLimit(3)
          Spacer()
          if let exportedPath = lastExportedBackupPath, !banner.isError {
            Button("在 Finder 中显示") {
              NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: exportedPath)])
            }
            .buttonStyle(.forgeGhost)
          }
          Button("关闭") { backupBanner = nil }
            .buttonStyle(.forgeGhost)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(
          theme.surfaces.canvasRecessed.color,
          in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
        )
      }

      ForgeOpenSection(
        "全局数据域概览",
        subtitle: "统一管理 Controller Home 下各数据域的本地存储、完整灾备与换机迁移。凭据密钥不随备份明文导出。"
      ) {
        if backupDomains.isEmpty {
          HStack(spacing: 8) {
            Text(backupLoading ? "正在扫描数据域…" : "尚未加载数据域信息。")
              .font(.system(size: 12))
              .foregroundStyle(theme.ink.secondary.color)
            Spacer()
            Button("刷新") {
              Task { await loadBackupSnapshot() }
            }
            .buttonStyle(.forgeSecondary)
            .disabled(backupLoading)
          }
        } else {
          ForgeListContainer {
            ForEach(Array(backupDomains.enumerated()), id: \.element.id) { idx, domain in
              ForgeListRow(showDivider: idx < backupDomains.count - 1, verticalPadding: 9) {
                HStack(spacing: 10) {
                  Button {
                    guard domain.supported else { return }
                    if selectedBackupDomains.contains(domain.id) {
                      selectedBackupDomains.remove(domain.id)
                    } else {
                      selectedBackupDomains.insert(domain.id)
                    }
                  } label: {
                    Image(
                      systemName: !domain.supported
                        ? "minus.square"
                        : (selectedBackupDomains.contains(domain.id)
                          ? "checkmark.square.fill" : "square")
                    )
                    .font(.system(size: 13))
                    .foregroundStyle(
                      !domain.supported
                        ? theme.ink.tertiary.color
                        : (selectedBackupDomains.contains(domain.id)
                          ? theme.semantic.accent.color : theme.ink.secondary.color)
                    )
                  }
                  .buttonStyle(.plain)
                  .disabled(!domain.supported)

                  VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                      Text(domain.title)
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(theme.ink.primary.color)
                      ForgeMetaBadge(
                        text: domain.supported ? "可备份与恢复" : "即将接入",
                        tone: domain.supported ? .positive : .neutral
                      )
                    }
                    Text(domain.description)
                      .font(.system(size: 11))
                      .foregroundStyle(theme.ink.secondary.color)
                      .lineLimit(2)
                  }

                  Spacer(minLength: 8)

                  VStack(alignment: .trailing, spacing: 2) {
                    Text("\(domain.itemCount) 项")
                      .font(.system(size: 11.5, weight: .medium).monospacedDigit())
                      .foregroundStyle(theme.ink.primary.color)
                    Text(
                      ByteCountFormatter.string(
                        fromByteCount: domain.totalBytes, countStyle: .file)
                    )
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(theme.ink.tertiary.color)
                  }
                }
              }
            }
          }
        }
      }

      ForgeOpenSection(
        "全局导出",
        subtitle: "导出带 SHA-256 校验清单的备份包；如需仅分享单个组件或子系统模板，请在「扩展」页面点击单品「导出蓝图」。",
        showTopDivider: true
      ) {
        VStack(alignment: .leading, spacing: 12) {
          ForgeSegmentedControl(
            options: BackupExportModeOption.allCases,
            selection: $backupExportMode,
            title: { $0.title }
          )

          HStack(spacing: 8) {
            Button(backupLoading ? "导出中…" : "立即导出备份") {
              Task { await exportGlobalBackup() }
            }
            .buttonStyle(.forgePrimary)
            .disabled(backupLoading || selectedBackupDomains.isEmpty)

            if let backupRootPath, !backupRootPath.isEmpty {
              Button("打开备份目录") {
                NSWorkspace.shared.open(URL(fileURLWithPath: backupRootPath))
              }
              .buttonStyle(.forgeSecondary)
            }

            Spacer()

            Button("刷新概览") {
              Task { await loadBackupSnapshot() }
            }
            .buttonStyle(.forgeGhost)
            .disabled(backupLoading)
          }
        }
      }

      ForgeOpenSection(
        "安全恢复（Dry-Run 预检）",
        subtitle: "选择备份目录后先校验 SHA-256 与变更差异；确认恢复前会自动为当前数据创建一份恢复前快照。",
        showTopDivider: true
      ) {
        VStack(alignment: .leading, spacing: 12) {
          HStack(spacing: 8) {
            Button("选择备份目录预检") {
              chooseAndPreviewBackupRestore()
            }
            .buttonStyle(.forgeSecondary)
            .disabled(backupLoading)

            if restorePreview != nil {
              Button("清除预检") {
                restorePreview = nil
              }
              .buttonStyle(.forgeGhost)
            }
            Spacer()
          }

          if let preview = restorePreview {
            ForgeListContainer {
              ForgeListRow(showDivider: true, verticalPadding: 9) {
                HStack(spacing: 8) {
                  VStack(alignment: .leading, spacing: 2) {
                    Text(preview.backupId)
                      .font(.system(size: 12.5, weight: .semibold, design: .monospaced))
                      .foregroundStyle(theme.ink.primary.color)
                    Text(
                      "\(preview.mode == "design_only" ? "轻量迁移包" : "完整灾备包") · \(preview.createdAt)"
                    )
                    .font(.system(size: 11))
                    .foregroundStyle(theme.ink.secondary.color)
                  }
                  Spacer()
                  ForgeMetaBadge(
                    text: preview.valid ? "SHA-256 校验通过" : "校验失败",
                    tone: preview.valid ? .positive : .caution,
                    showDot: true
                  )
                }
              }

              ForEach(Array(preview.domains.enumerated()), id: \.element.id) { idx, item in
                ForgeListRow(showDivider: idx < preview.domains.count - 1, verticalPadding: 8) {
                  HStack(spacing: 8) {
                    Text(item.title)
                      .font(.system(size: 12, weight: .medium))
                      .foregroundStyle(theme.ink.primary.color)
                    Spacer()
                    Text(item.summary)
                      .font(.system(size: 11.5))
                      .foregroundStyle(theme.ink.secondary.color)
                  }
                }
              }
            }

            if !preview.errors.isEmpty {
              Text(preview.errors.joined(separator: "\n"))
                .font(.system(size: 11, design: .monospaced))
                .foregroundStyle(theme.semantic.decision.color)
            }

            if preview.valid {
              HStack(spacing: 8) {
                Button(backupLoading ? "恢复中…" : "确认恢复（自动创建恢复前快照）") {
                  Task { await applyGlobalBackupRestore(bundleDir: preview.bundleDir) }
                }
                .buttonStyle(.forgePrimary)
                .disabled(backupLoading)
                Spacer()
              }
            }
          }
        }
      }

      if !recentBackups.isEmpty {
        ForgeOpenSection("最近本地备份", showTopDivider: true) {
          ForgeListContainer {
            ForEach(Array(recentBackups.enumerated()), id: \.element.id) { idx, item in
              ForgeListRow(showDivider: idx < recentBackups.count - 1, verticalPadding: 8) {
                HStack(spacing: 8) {
                  VStack(alignment: .leading, spacing: 2) {
                    Text(item.id)
                      .font(.system(size: 12, weight: .medium, design: .monospaced))
                      .foregroundStyle(theme.ink.primary.color)
                    Text(
                      "\(item.mode == "design_only" ? "轻量迁移包" : "完整灾备包") · \(item.createdAt)"
                    )
                    .font(.system(size: 10.5))
                    .foregroundStyle(theme.ink.tertiary.color)
                  }
                  Spacer()
                  Button("预检恢复") {
                    Task { await previewBackupRestore(bundleDir: item.bundleDir) }
                  }
                  .buttonStyle(.forgeGhost)
                  .disabled(backupLoading)

                  Button("显示") {
                    NSWorkspace.shared.activateFileViewerSelecting([
                      URL(fileURLWithPath: item.bundleDir)
                    ])
                  }
                  .buttonStyle(.forgeGhost)
                }
              }
            }
          }
        }
      }
    }
  }

  private func loadBackupSnapshot() async {
    backupLoading = true
    defer { backupLoading = false }
    do {
      let raw = try await ForgeBridge.request("global_backup", ["action": "inspect"])
      backupRootPath = raw["backupsRoot"] as? String
      let domainRows = raw["domains"] as? [[String: Any]] ?? []
      let parsedDomains = domainRows.compactMap { row -> BackupDomainRowItem? in
        guard let id = row["id"] as? String,
          let title = row["title"] as? String
        else { return nil }
        return BackupDomainRowItem(
          id: id,
          title: title,
          description: row["description"] as? String ?? "",
          supported: row["supported"] as? Bool ?? false,
          itemCount: row["itemCount"] as? Int ?? 0,
          totalBytes: (row["totalBytes"] as? NSNumber)?.int64Value ?? 0,
          dataPath: row["dataPath"] as? String ?? "",
          includesSensitiveData: row["includesSensitiveData"] as? Bool ?? false
        )
      }
      backupDomains = parsedDomains
      let supportedIds = Set(parsedDomains.filter(\.supported).map(\.id))
      selectedBackupDomains = selectedBackupDomains.intersection(supportedIds)
      if selectedBackupDomains.isEmpty {
        selectedBackupDomains = supportedIds
      }

      let recentRows = raw["recentBackups"] as? [[String: Any]] ?? []
      recentBackups = recentRows.compactMap { row in
        guard let id = row["backupId"] as? String,
          let bundleDir = row["bundleDir"] as? String
        else { return nil }
        return RecentBackupRowItem(
          id: id,
          bundleDir: bundleDir,
          mode: row["mode"] as? String ?? "full_backup",
          createdAt: row["createdAt"] as? String ?? "",
          domains: row["domains"] as? [String] ?? []
        )
      }
    } catch {
      backupBanner = ("加载备份概览失败：\(error.localizedDescription)", true)
    }
  }

  private func exportGlobalBackup() async {
    backupLoading = true
    defer { backupLoading = false }
    do {
      let raw = try await ForgeBridge.request(
        "global_backup",
        [
          "action": "export",
          "mode": backupExportMode.rawValue,
          "domains": Array(selectedBackupDomains).sorted(),
        ]
      )
      let bundleDir = raw["bundleDir"] as? String
      lastExportedBackupPath = bundleDir
      backupBanner = (
        bundleDir.map { "全局备份已导出：\($0)" } ?? "全局备份导出完成",
        false
      )
      await loadBackupSnapshot()
    } catch {
      backupBanner = ("导出备份失败：\(error.localizedDescription)", true)
    }
  }

  private func chooseAndPreviewBackupRestore() {
    let panel = NSOpenPanel()
    panel.canChooseDirectories = true
    panel.canChooseFiles = false
    panel.allowsMultipleSelection = false
    panel.prompt = "选择备份目录进行预检"
    guard panel.runModal() == .OK, let url = panel.url else { return }
    Task { await previewBackupRestore(bundleDir: url.path) }
  }

  private func previewBackupRestore(bundleDir: String) async {
    backupLoading = true
    defer { backupLoading = false }
    do {
      let raw = try await ForgeBridge.request(
        "global_backup",
        ["action": "preview_restore", "bundleDir": bundleDir]
      )
      let domainRows = raw["domains"] as? [[String: Any]] ?? []
      let items = domainRows.compactMap { row -> BackupRestoreDomainPreviewItem? in
        guard let domain = row["domain"] as? String,
          let title = row["title"] as? String
        else { return nil }
        return BackupRestoreDomainPreviewItem(
          id: domain,
          title: title,
          supported: row["supported"] as? Bool ?? false,
          itemCount: row["itemCount"] as? Int ?? 0,
          willAddCount: row["willAddCount"] as? Int ?? 0,
          willOverwriteCount: row["willOverwriteCount"] as? Int ?? 0,
          summary: row["summary"] as? String ?? ""
        )
      }
      restorePreview = BackupRestorePreviewState(
        bundleDir: bundleDir,
        backupId: raw["backupId"] as? String ?? URL(fileURLWithPath: bundleDir).lastPathComponent,
        sourceKind: raw["sourceKind"] as? String ?? "global_manifest",
        mode: raw["mode"] as? String ?? "full_backup",
        createdAt: raw["createdAt"] as? String ?? "",
        valid: raw["valid"] as? Bool ?? false,
        errors: raw["errors"] as? [String] ?? [],
        domains: items
      )
    } catch {
      restorePreview = nil
      backupBanner = ("预检失败：\(error.localizedDescription)", true)
    }
  }

  private func applyGlobalBackupRestore(bundleDir: String) async {
    backupLoading = true
    defer { backupLoading = false }
    do {
      let raw = try await ForgeBridge.request(
        "global_backup",
        ["action": "restore", "bundleDir": bundleDir]
      )
      let pending = raw["pendingRestartIds"] as? [String] ?? []
      let snapshotDir = raw["preRestoreSnapshotDir"] as? String
      var message = "安全恢复完成"
      if let snapshotDir, !snapshotDir.isEmpty {
        message += "（已自动备份恢复前快照：\(URL(fileURLWithPath: snapshotDir).lastPathComponent)）"
      }
      if !pending.isEmpty {
        message += "；以下高阶扩展重启后生效：\(pending.joined(separator: ", "))"
      }
      backupBanner = (message, false)
      restorePreview = nil
      await model.refreshExtensionCatalog()
      await loadBackupSnapshot()
    } catch {
      backupBanner = ("执行恢复失败：\(error.localizedDescription)", true)
    }
  }
}
