import SwiftUI

/// Model routing policy, provider profiles, connectivity tests, and managed API keys (#649 C06).
struct SettingsModelsSection: View {
  @ObservedObject var model: NativeWorkspace
  @ObservedObject private var routingStore: DetaillessRoutingPolicyStore = .shared
  @Environment(\.forgeTheme) private var theme

  @State private var testingProviderId: String?
  @State private var modelStatusNotice: (text: String, isError: Bool)?
  @State private var newKeyEndpoint = ""
  @State private var newKeyLabel = ""
  @State private var showNewKeyForm = false

  var body: some View {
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

    VStack(alignment: .leading, spacing: 24) {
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
}
