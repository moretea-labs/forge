import SwiftUI

enum SettingsTab: String, CaseIterable, Identifiable {
  case general = "外观与通用"
  case models = "模型服务"
  case credentials = "凭据与密钥"
  case security = "授权与安全"
  case runtime = "运行环境"
  var id: String { rawValue }
}

private struct WorkflowPolicyTarget: Identifiable {
  let workflowId: String
  let title: String
  let isRegistered: Bool
  var id: String { workflowId }
}

/// Open-canvas Settings view: 5 unified tabs in the 44pt header, zero enclosing card walls.
struct SettingsWorkspaceView: View {
  @ObservedObject var model: NativeWorkspace
  @Binding var sidebarCollapsed: Bool
  @Binding var tab: SettingsTab
  @ObservedObject private var routingStore: DetaillessRoutingPolicyStore = .shared
  @EnvironmentObject private var appearanceStore: ForgeAppearanceStore
  @Environment(\.forgeTheme) private var theme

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

  // Workflow policy saving state
  @State private var savingPolicyId: String?

  // Runtime cleanup state
  @State private var cleanupLoading = false
  @State private var cleanupError: String?
  @State private var cleanupSafeCount = 0
  @State private var cleanupTotalCount = 0
  @State private var cleanupBytes: Int64 = 0
  @State private var cleanupCandidates:
    [(id: String, title: String, kind: String, reason: String, safe: Bool)] = []
  @State private var cleanupNotice: String?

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

  private var workflowPolicyTargets: [WorkflowPolicyTarget] {
    let presets: [(String, String)] = [
      ("content-publish", "内容发布与跨平台同步"),
      ("daily-inbox-brief", "每日收件箱与待办晨报"),
      ("repo-review-verify", "代码改动审查与自动化验证"),
    ]
    var seen = Set<String>()
    var list: [WorkflowPolicyTarget] = []
    for wf in model.workflowCatalog {
      if seen.insert(wf.workflowId).inserted {
        list.append(
          WorkflowPolicyTarget(
            workflowId: wf.workflowId, title: wf.displayTitle, isRegistered: true))
      }
    }
    for (id, title) in presets {
      if seen.insert(id).inserted {
        list.append(WorkflowPolicyTarget(workflowId: id, title: title, isRegistered: false))
      }
    }
    return list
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
        ForgeInlineTabBar(
          options: SettingsTab.allCases,
          selection: $tab,
          title: { $0.rawValue }
        )
      }
    ) {
      ScrollView {
        VStack(alignment: .leading, spacing: 24) {
          switch tab {
          case .general:
            generalSection
          case .models:
            modelsSection
          case .credentials:
            credentialsVaultSection
          case .security:
            securityAndPoliciesSection
          case .runtime:
            runtimeSection
          }
        }
        .frame(maxWidth: 820, alignment: .leading)
        .padding(theme.metrics.canvasPadding)
      }
      .task(id: tab) {
        await loadDataForTab(tab)
      }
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
        "工作流授权策略矩阵",
        subtitle: "为每个工作流独立控制是否允许代理自动登录，以及对外写入前是否强制经过人工审批。"
      ) {
        ForgeListContainer {
          ForEach(Array(workflowPolicyTargets.enumerated()), id: \.element.id) { idx, target in
            let policy = model.workflowPolicy(for: target.workflowId)
            let isSaving = savingPolicyId == target.workflowId
            ForgeListRow(showDivider: idx < workflowPolicyTargets.count - 1, verticalPadding: 10) {
              HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 2) {
                  HStack(spacing: 6) {
                    Text(target.title)
                      .font(.system(size: 12.5, weight: .semibold))
                      .foregroundStyle(theme.ink.primary.color)
                    ForgeMetaBadge(
                      text: target.isRegistered ? "已注册" : "蓝图预设",
                      tone: target.isRegistered ? .positive : .neutral
                    )
                  }
                  Text(target.workflowId)
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(theme.ink.tertiary.color)
                }

                Spacer()

                Button(policy.allowAutoLogin ? "自动登录：开" : "自动登录：关") {
                  savingPolicyId = target.workflowId
                  Task {
                    await model.saveWorkflowPolicy(
                      workflowId: target.workflowId,
                      allowAutoLogin: !policy.allowAutoLogin,
                      requireApprovalBeforeExternalWrite: policy.requireApprovalBeforeExternalWrite,
                      notes: policy.notes
                    )
                    savingPolicyId = nil
                  }
                }
                .buttonStyle(policy.allowAutoLogin ? .forgePrimary : .forgeSecondary)
                .disabled(isSaving)

                Button(policy.requireApprovalBeforeExternalWrite ? "外发确认：开" : "外发确认：关") {
                  savingPolicyId = target.workflowId
                  Task {
                    await model.saveWorkflowPolicy(
                      workflowId: target.workflowId,
                      allowAutoLogin: policy.allowAutoLogin,
                      requireApprovalBeforeExternalWrite: !policy
                        .requireApprovalBeforeExternalWrite,
                      notes: policy.notes
                    )
                    savingPolicyId = nil
                  }
                }
                .buttonStyle(
                  policy.requireApprovalBeforeExternalWrite ? .forgeSecondary : .forgeDestructive
                )
                .disabled(isSaving)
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
}
