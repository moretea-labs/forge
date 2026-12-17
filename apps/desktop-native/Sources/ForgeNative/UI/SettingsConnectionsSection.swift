import SwiftUI

/// Connections & brokered identity vault (#649 C06, #288).
struct SettingsConnectionsSection: View {
  let model: NativeWorkspace
  @ObservedObject private var settingsStore: SettingsWorkspaceStore
  @Environment(\.forgeTheme) private var theme

  init(model: NativeWorkspace) {
    self.model = model
    self._settingsStore = ObservedObject(wrappedValue: model.settingsStore)
  }

  @State private var showEnrollForm = false
  @State private var enrollOrigin = ""
  @State private var enrollProtocol = "browser_session"
  @State private var enrollProvider = ""
  @State private var enrollAccount = ""
  @State private var enrollScopes: Set<String> = ["read"]
  @State private var enrollMfaRequired = true
  @State private var pendingRevokeCredentialRef: String?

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

  var body: some View {
    VStack(alignment: .leading, spacing: 24) {
      SettingsLocalVaultSection(model: model)

      ForgeOpenSection(
        "代理凭据库（Brokered Credential Vault）",
        subtitle: "统一管理外部服务的身份连接与会话绑定；明文密码与会话 Cookie 隔离在本地代理层，模型与工作流无法读取。"
      ) {
        HStack(spacing: 8) {
          Button(showEnrollForm ? "收起登记表单" : "登记新凭据连接") {
            showEnrollForm.toggle()
          }
          .buttonStyle(.forgePrimary)

          Spacer()
        }

        if let err = settingsStore.brokeredCredentialsError, !err.isEmpty {
          Text(err)
            .font(.system(size: 11.5))
            .foregroundStyle(theme.semantic.decision.color)
        }

        if showEnrollForm {
          enrollCredentialForm
        }

        if settingsStore.brokeredCredentialsLoading && settingsStore.brokeredCredentials.isEmpty {
          HStack(spacing: 8) {
            ProgressView().controlSize(.small)
            Text("正在加载凭据列表…")
              .font(.system(size: 12))
              .foregroundStyle(theme.ink.secondary.color)
          }
          .padding(.vertical, 8)
        } else if settingsStore.brokeredCredentials.isEmpty {
          ForgeInlineEmptyNotice("尚未登记代理凭据连接。点击上方「登记新凭据连接」添加 OAuth、浏览器会话或邮箱连接。")
        } else {
          ForgeListContainer {
            ForEach(Array(settingsStore.brokeredCredentials.enumerated()), id: \.element.id) {
              idx, item in
              ForgeListRow(
                showDivider: idx < settingsStore.brokeredCredentials.count - 1, verticalPadding: 10
              ) {
                HStack(alignment: .top, spacing: 12) {
                  VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                      Text(item.provider)
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(theme.ink.primary.color)
                        .lineLimit(1)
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
                    .lineLimit(1)
                    .truncationMode(.middle)

                    if !item.allowedBusinessScopes.isEmpty {
                      Text("允许范围：\(item.allowedBusinessScopes.joined(separator: ", "))")
                        .font(.system(size: 11))
                        .foregroundStyle(theme.ink.tertiary.color)
                        .lineLimit(1)
                    }
                  }
                  Spacer(minLength: 8)
                  if item.isActive {
                    HStack(spacing: 6) {
                      Button("续期 90 天") {
                        pendingRevokeCredentialRef = nil
                        Task {
                          await model.refreshBrokeredCredential(item.credentialRef, ttlDays: 90)
                        }
                      }
                      .buttonStyle(.forgeSecondary)
                      .disabled(settingsStore.brokeredCredentialsLoading)

                      if pendingRevokeCredentialRef == item.credentialRef {
                        Button("确认吊销") {
                          pendingRevokeCredentialRef = nil
                          Task {
                            await model.revokeBrokeredCredential(
                              item.credentialRef, reason: "Revoked in Settings")
                          }
                        }
                        .buttonStyle(.forgeDestructive)
                        .disabled(settingsStore.brokeredCredentialsLoading)

                        Button("取消") {
                          pendingRevokeCredentialRef = nil
                        }
                        .buttonStyle(.forgeGhost)
                      } else {
                        Button("吊销") {
                          pendingRevokeCredentialRef = item.credentialRef
                        }
                        .buttonStyle(.forgeGhost)
                        .disabled(settingsStore.brokeredCredentialsLoading)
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

        TextField("账号标识（可选）", text: $enrollAccount)
          .textFieldStyle(.plain)
          .font(.system(size: 12))
          .padding(.horizontal, 10)
          .frame(minWidth: 140, maxWidth: 190, minHeight: 30, maxHeight: 30)
          .background(
            theme.surfaces.input.color, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
      }

      TextField("目标站点 Origin（如 https://github.com）", text: $enrollOrigin)
        .textFieldStyle(.plain)
        .font(.system(size: 12))
        .padding(.horizontal, 10)
        .frame(height: 30)
        .background(
          theme.surfaces.input.color, in: RoundedRectangle(cornerRadius: 7, style: .continuous))

      VStack(alignment: .leading, spacing: 6) {
        Text("接入协议")
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
        LazyVGrid(
          columns: [GridItem(.adaptive(minimum: 100), spacing: 6, alignment: .leading)],
          alignment: .leading,
          spacing: 6
        ) {
          ForEach(availableProtocols, id: \.id) { proto in
            Button(proto.label) {
              enrollProtocol = proto.id
            }
            .buttonStyle(enrollProtocol == proto.id ? .forgePrimary : .forgeGhost)
          }
        }
      }

      VStack(alignment: .leading, spacing: 8) {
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
          Spacer(minLength: 0)
        }

        HStack(spacing: 8) {
          if enrollHasHighRisk {
            ForgeMetaBadge(text: "含高危操作 · 已锁定人工确认门禁", tone: .caution)
          } else {
            Button(enrollMfaRequired ? "高危确认：开启" : "高危确认：关闭") {
              enrollMfaRequired.toggle()
            }
            .buttonStyle(.forgeGhost)
          }
          Spacer(minLength: 0)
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
            || settingsStore.brokeredCredentialsLoading
        )
      }
    }
    .padding(14)
    .background(
      theme.surfaces.canvasRecessed.color,
      in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
    )
  }
}

/// Reusable modal sheet so Credential Vault can be opened directly from Workflows,
/// Extensions, Command Palette, or any contextual surface—not only inside Settings.
struct CredentialVaultSheet: View {
  let model: NativeWorkspace
  @ObservedObject private var settingsStore: SettingsWorkspaceStore
  @Environment(\.dismiss) private var dismiss
  @Environment(\.forgeTheme) private var theme

  init(model: NativeWorkspace) {
    self.model = model
    self._settingsStore = ObservedObject(wrappedValue: model.settingsStore)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      HStack(spacing: 10) {
        ForgeIcon(.key, size: 16)
          .foregroundStyle(theme.ink.primary.color)
        Text("凭据管理")
          .font(.system(size: 16, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        let totalCredentials =
          settingsStore.localVaultEntries.count + settingsStore.brokeredCredentials.count
        if totalCredentials > 0 {
          ForgeMetaBadge(text: "\(totalCredentials) 项", tone: .neutral)
        }
        Spacer()
        ForgeFlatIconButton(
          systemName: "arrow.clockwise",
          helpText: "刷新凭据",
          isLoading: settingsStore.localVaultLoading || settingsStore.brokeredCredentialsLoading
        ) {
          Task {
            async let vaultTask: Void = model.loadLocalVaultState()
            async let brokeredTask: Void = model.loadBrokeredCredentials()
            _ = await (vaultTask, brokeredTask)
          }
        }
        Button("前往设置页") {
          dismiss()
          ForgeWindowRouter.shared.openSettings(SettingsTab.credentials)
        }
        .buttonStyle(.forgeGhost)
        Button("关闭") { dismiss() }
          .buttonStyle(.forgeSecondary)
      }

      Rectangle()
        .fill(theme.strokes.hairline.color)
        .frame(height: 0.5)

      ForgeScrollView {
        SettingsConnectionsSection(model: model)
          .padding(.vertical, 4)
      }
      .frame(maxHeight: 460)
    }
    .padding(20)
    .frame(width: 660)
    .task {
      async let vaultTask: Void = model.loadLocalVaultState()
      async let brokeredTask: Void = model.loadBrokeredCredentials()
      _ = await (vaultTask, brokeredTask)
    }
  }
}
