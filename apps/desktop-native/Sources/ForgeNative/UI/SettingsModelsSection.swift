import SwiftUI

/// Model routing policy, provider profiles, connectivity tests, and managed API keys (#649 C06).
struct SettingsModelsSection: View {
  let model: NativeWorkspace
  @ObservedObject private var settingsStore: SettingsWorkspaceStore
  @ObservedObject private var routingStore: DetaillessRoutingPolicyStore = .shared
  let selectedProviderId: String
  let selectedApiModel: String
  @Environment(\.forgeTheme) private var theme

  init(
    model: NativeWorkspace,
    selectedProviderId: String,
    selectedApiModel: String
  ) {
    self.model = model
    self._settingsStore = ObservedObject(wrappedValue: model.settingsStore)
    self.selectedProviderId = selectedProviderId
    self.selectedApiModel = selectedApiModel
  }

  @State private var testingProviderId: String?
  @State private var modelStatusNotice: (text: String, isError: Bool)?
  @State private var newKeyEndpoint = ""
  @State private var newKeyLabel = ""
  @State private var showNewKeyForm = false

  var body: some View {
    let profiles = settingsStore.localApiSettings?.profiles ?? []
    let currentModelId = selectedApiModel.trimmingCharacters(in: .whitespacesAndNewlines)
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

    VStack(alignment: .leading, spacing: 26) {
      VStack(alignment: .leading, spacing: 14) {
        Text("路由策略")
          .font(.system(size: 13.5, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)

        HStack(spacing: 12) {
          Text("模式")
            .font(.system(size: 12.5))
            .foregroundStyle(theme.ink.secondary.color)
          Spacer()
          ForgeSegmentedControl(
            options: DetaillessRoutingSelectionMode.allCases,
            selection: $routingStore.policy.selectionMode,
            title: { mode in
              switch mode {
              case .auto: return "自动"
              case .preference: return "偏好"
              case .strictPin: return "锁定"
              }
            }
          )
        }

        if routingStore.policy.selectionMode == .auto {
          HStack(spacing: 12) {
            Text("目标")
              .font(.system(size: 12.5))
              .foregroundStyle(theme.ink.secondary.color)
            Spacer()
            ForgeSegmentedControl(
              options: DetaillessAutoOptimizeTarget.allCases,
              selection: $routingStore.policy.optimizeFor,
              title: { target in
                switch target {
                case .balanced: return "均衡"
                case .quality: return "质量"
                case .speed: return "速度"
                case .cost: return "成本"
                }
              }
            )
          }
        } else {
          HStack(spacing: 12) {
            Text("首选模型")
              .font(.system(size: 12.5))
              .foregroundStyle(theme.ink.secondary.color)
            Spacer()
            ForgeFlatMenuTrigger(
              systemName: "cpu",
              helpText: "选择全局首选模型",
              title: routingStore.policy.preferredModelId ?? "自动"
            ) {
              Button("自动") {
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
              Text("备选模型")
                .font(.system(size: 12.5))
                .foregroundStyle(theme.ink.secondary.color)
              Spacer()
              ForgeFlatMenuTrigger(
                systemName: "arrow.triangle.branch",
                helpText: "降级备选模型",
                title: routingStore.policy.fallbackModelId ?? "自动"
              ) {
                Button("自动") {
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

        HStack(spacing: 8) {
          Text("当前生效")
            .font(.system(size: 12.5))
            .foregroundStyle(theme.ink.secondary.color)
          Spacer()
          if let chosen = effectiveRouting.modelId, !chosen.isEmpty {
            ForgeMetaBadge(
              text: chosen,
              tone: effectiveRouting.fellBack ? .caution : .positive
            )
          } else if routingStore.policy.selectionMode == .strictPin {
            ForgeMetaBadge(text: "无匹配模型", tone: .critical)
          }
          Text(effectiveRouting.precedence)
            .font(.system(size: 11.5, design: .monospaced))
            .foregroundStyle(theme.ink.tertiary.color)
        }
      }

      if let notice = modelStatusNotice {
        HStack(spacing: 8) {
          ForgeIcon(
            systemName: notice.isError ? "exclamationmark.triangle" : "checkmark.circle", size: 11.5
          )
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

      Rectangle()
        .fill(theme.strokes.hairline.color.opacity(0.6))
        .frame(height: 0.5)

      VStack(alignment: .leading, spacing: 10) {
        Text("模型服务")
          .font(.system(size: 13.5, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)

        ForgeListContainer {
          let isCodexSelected = selectedProviderId == "codex_chatgpt"
          let codexStatus = settingsStore.codexChatgptStatus
          let codexBadge: (text: String, tone: ForgeNeutralTone) = {
            if settingsStore.codexChatgptChecking { return ("检测中", .neutral) }
            guard let codexStatus else { return ("未检测", .neutral) }
            if codexStatus.signedIn {
              if let plan = codexStatus.planType, !plan.isEmpty {
                return (plan, .positive)
              }
              return ("已登录", .positive)
            }
            return codexStatus.installed ? ("未登录", .caution) : ("未安装", .neutral)
          }()
          let codexSubtitle: String = {
            if let email = codexStatus?.email, !email.isEmpty, codexStatus?.signedIn == true {
              return email
            }
            return "Codex 订阅额度"
          }()
          ForgeListRow(showDivider: false, selected: isCodexSelected, verticalPadding: 10) {
            HStack(spacing: 10) {
              VStack(alignment: .leading, spacing: 2) {
                Text("ChatGPT · Codex")
                  .font(.system(size: 13, weight: isCodexSelected ? .semibold : .medium))
                  .foregroundStyle(theme.ink.primary.color)
                  .lineLimit(1)
                Text(codexSubtitle)
                  .font(.system(size: 11))
                  .foregroundStyle(theme.ink.tertiary.color)
                  .lineLimit(1)
              }
              Spacer(minLength: 8)
              ForgeMetaBadge(text: codexBadge.text, tone: codexBadge.tone, showDot: true)
              Button(settingsStore.codexChatgptChecking ? "检查中" : "检查") {
                Task { await model.refreshCodexChatgptStatus() }
              }
              .buttonStyle(.forgeGhost)
              .disabled(settingsStore.codexChatgptChecking || settingsStore.codexChatgptLoggingIn)

              if codexStatus?.installed == true && codexStatus?.signedIn != true {
                Button(settingsStore.codexChatgptLoggingIn ? "登录中" : "登录") {
                  Task {
                    do {
                      try await model.loginCodexChatgpt()
                      if settingsStore.codexChatgptStatus?.signedIn == true {
                        modelStatusNotice = ("ChatGPT · Codex 已登录就绪。", false)
                      } else {
                        modelStatusNotice = ("未能确认登录态，请重试。", true)
                      }
                    } catch {
                      modelStatusNotice = ("登录失败：\(error.localizedDescription)", true)
                    }
                  }
                }
                .buttonStyle(.forgePrimary)
                .disabled(settingsStore.codexChatgptLoggingIn || settingsStore.codexChatgptChecking)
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
              let isSelected = selectedProviderId == profile.providerId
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
                  || settingsStore.loading)
            }
          }
          .padding(12)
          .background(
            theme.surfaces.canvasRecessed.color,
            in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
          )
        }

        if settingsStore.managedApiCredentials.isEmpty {
          ForgeInlineEmptyNotice("暂无受管 API 密钥。")
        } else {
          ForgeListContainer {
            ForEach(
              Array(settingsStore.managedApiCredentials.enumerated()), id: \.element.credentialRef
            ) {
              idx, cred in
              ForgeListRow(
                showDivider: idx < settingsStore.managedApiCredentials.count - 1, verticalPadding: 9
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
