import SwiftUI

/// Local encrypted credential vault section (#288, #649 C06):
/// manages macOS Keychain-backed local vault status, lock/unlock, and entry CRUD.
struct SettingsLocalVaultSection: View {
  let model: NativeWorkspace
  @ObservedObject private var settingsStore: SettingsWorkspaceStore
  @Environment(\.forgeTheme) private var theme

  init(model: NativeWorkspace) {
    self.model = model
    self._settingsStore = ObservedObject(wrappedValue: model.settingsStore)
  }

  @State private var showVaultForm = false
  @State private var vaultOrigin = ""
  @State private var vaultAccount = ""
  @State private var vaultKind = "password"
  @State private var vaultSecret = ""
  @State private var vaultSecretVisible = false
  @State private var vaultAuthorize = true
  @State private var vaultEditingExisting = false
  @State private var pendingDeleteEntryId: String?

  var body: some View {
    ForgeOpenSection(
      "本地加密凭据库（Local Vault）",
      subtitle: "密码通过 macOS Keychain 主密钥加密存储在本地，Runtime 启动或 TTL 到期时自动续期解锁；可在此直接更新密码或手动锁定。"
    ) {
      statusBadgesRow
      controlButtonsRow
      feedbackMessagesView
      if showVaultForm {
        localVaultUpsertForm
      }
      entriesListSection
    }
  }

  @ViewBuilder
  private var statusBadgesRow: some View {
    HStack(spacing: 8) {
      if let status = settingsStore.localVaultStatus {
        ForgeMetaBadge(
          text: status.unlocked ? "已解锁" : (status.nativeOwnerAttached ? "已锁定" : "未连接"),
          tone: status.unlocked ? .positive : (status.nativeOwnerAttached ? .caution : .neutral),
          showDot: true
        )
        ForgeMetaBadge(text: status.keychainLabel, tone: .neutral)
        if let expires = status.expiresSummary {
          ForgeMetaBadge(text: expires, tone: .neutral)
        }
        ForgeMetaBadge(text: "\(settingsStore.localVaultEntries.count) 条凭据", tone: .neutral)
      } else {
        ForgeMetaBadge(
          text: settingsStore.localVaultLoading ? "检测状态中…" : "状态未知",
          tone: .neutral
        )
      }
      Spacer()
    }
  }

  @ViewBuilder
  private var controlButtonsRow: some View {
    HStack(spacing: 8) {
      Button(showVaultForm ? "收起密码表单" : "新增 / 更新密码") {
        if showVaultForm {
          resetVaultForm()
        } else {
          resetVaultForm()
          showVaultForm = true
        }
      }
      .buttonStyle(.forgePrimary)

      if let status = settingsStore.localVaultStatus, status.nativeOwnerAttached {
        if status.unlocked {
          Button("手动锁定") {
            Task { await model.lockLocalVault() }
          }
          .buttonStyle(.forgeSecondary)
          .disabled(settingsStore.localVaultLoading)
        } else {
          Button("立即解锁") {
            Task { await model.unlockLocalVault(ttlMinutes: 60) }
          }
          .buttonStyle(.forgeSecondary)
          .disabled(settingsStore.localVaultLoading)
        }
      }

      Button("刷新状态") {
        Task { await model.loadLocalVaultState() }
      }
      .buttonStyle(.forgeSecondary)
      .disabled(settingsStore.localVaultLoading)

      Spacer()
    }
  }

  @ViewBuilder
  private var feedbackMessagesView: some View {
    if let notice = settingsStore.localVaultNotice, !notice.isEmpty {
      Text(notice)
        .font(.system(size: 11.5))
        .foregroundStyle(theme.semantic.delivered.color)
    }

    if let err = settingsStore.localVaultError, !err.isEmpty {
      Text(err)
        .font(.system(size: 11.5))
        .foregroundStyle(theme.semantic.decision.color)
    }
  }

  @ViewBuilder
  private var entriesListSection: some View {
    if settingsStore.localVaultLoading && settingsStore.localVaultEntries.isEmpty {
      HStack(spacing: 8) {
        ProgressView().controlSize(.small)
        Text("正在读取本地加密凭据库…")
          .font(.system(size: 12))
          .foregroundStyle(theme.ink.secondary.color)
      }
      .padding(.vertical, 6)
    } else if settingsStore.localVaultEntries.isEmpty {
      ForgeInlineEmptyNotice("本地加密凭据库暂无记录。点击「新增 / 更新密码」可直接录入账号密码。")
    } else {
      ForgeListContainer {
        ForEach(Array(settingsStore.localVaultEntries.enumerated()), id: \.element.id) {
          idx, entry in
          entryRow(entry, showDivider: idx < settingsStore.localVaultEntries.count - 1)
        }
      }
    }
  }

  private func entryRow(_ entry: LocalVaultEntryItem, showDivider: Bool) -> some View {
    ForgeListRow(showDivider: showDivider, verticalPadding: 10) {
      HStack(alignment: .center, spacing: 12) {
        VStack(alignment: .leading, spacing: 3) {
          HStack(spacing: 8) {
            Text(entry.origin)
              .font(.system(size: 12.5, weight: .semibold))
              .foregroundStyle(theme.ink.primary.color)
            ForgeMetaBadge(text: entry.kindLabel, tone: .neutral)
          }
          Text(
            [entry.account, entry.updatedSummary].compactMap { $0 }.joined(separator: " · ")
          )
          .font(.system(size: 11, design: .monospaced))
          .foregroundStyle(theme.ink.secondary.color)
        }
        Spacer()
        HStack(spacing: 6) {
          Button("更新密码") {
            pendingDeleteEntryId = nil
            vaultOrigin = entry.origin
            vaultAccount = entry.account
            vaultKind = entry.kind
            vaultSecret = ""
            vaultAuthorize = true
            vaultEditingExisting = true
            showVaultForm = true
          }
          .buttonStyle(.forgeSecondary)
          .disabled(settingsStore.localVaultLoading)

          if pendingDeleteEntryId == entry.id {
            Button("确认删除") {
              pendingDeleteEntryId = nil
              Task { await model.deleteLocalVaultEntry(id: entry.id) }
            }
            .buttonStyle(.forgeDestructive)
            .disabled(settingsStore.localVaultLoading)

            Button("取消") {
              pendingDeleteEntryId = nil
            }
            .buttonStyle(.forgeGhost)
          } else {
            Button("删除") {
              pendingDeleteEntryId = entry.id
            }
            .buttonStyle(.forgeGhost)
            .disabled(settingsStore.localVaultLoading)
          }
        }
      }
    }
  }

  private func resetVaultForm() {
    showVaultForm = false
    vaultOrigin = ""
    vaultAccount = ""
    vaultKind = "password"
    vaultSecret = ""
    vaultSecretVisible = false
    vaultAuthorize = true
    vaultEditingExisting = false
  }

  private var localVaultUpsertForm: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 10) {
        TextField("站点 Origin（如 https://example.com）", text: $vaultOrigin)
          .textFieldStyle(.plain)
          .font(.system(size: 12))
          .padding(.horizontal, 10)
          .frame(height: 30)
          .background(
            theme.surfaces.input.color, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
          .disabled(vaultEditingExisting)
          .opacity(vaultEditingExisting ? 0.68 : 1.0)

        TextField("登录账号（如 user@example.com）", text: $vaultAccount)
          .textFieldStyle(.plain)
          .font(.system(size: 12))
          .padding(.horizontal, 10)
          .frame(height: 30)
          .background(
            theme.surfaces.input.color, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
          .disabled(vaultEditingExisting)
          .opacity(vaultEditingExisting ? 0.68 : 1.0)
      }

      HStack(spacing: 8) {
        Group {
          if vaultSecretVisible {
            TextField(vaultEditingExisting ? "输入新密码以覆盖旧值" : "输入密码或密钥", text: $vaultSecret)
          } else {
            SecureField(vaultEditingExisting ? "输入新密码以覆盖旧值" : "输入密码或密钥", text: $vaultSecret)
          }
        }
        .textFieldStyle(.plain)
        .font(.system(size: 12))
        .padding(.horizontal, 10)
        .frame(height: 30)
        .background(
          theme.surfaces.input.color, in: RoundedRectangle(cornerRadius: 7, style: .continuous))

        Button {
          vaultSecretVisible.toggle()
        } label: {
          ForgeIcon(vaultSecretVisible ? .eyeOff : .eye, size: 13)
        }
        .buttonStyle(.forgeGhost)
        .help(vaultSecretVisible ? "隐藏密码" : "显示密码")
      }

      HStack(spacing: 8) {
        Text("凭据类型")
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
        ForEach(
          [("password", "密码"), ("totp_seed", "TOTP 密钥"), ("api_token", "API Token")],
          id: \.0
        ) { kindId, label in
          Button(label) { vaultKind = kindId }
            .buttonStyle(vaultKind == kindId ? .forgePrimary : .forgeGhost)
            .disabled(vaultEditingExisting)
        }

        Spacer()

        Button(vaultAuthorize ? "同步授权自动填充：开启" : "同步授权自动填充：关闭") {
          vaultAuthorize.toggle()
        }
        .buttonStyle(.forgeGhost)
      }

      HStack {
        Spacer()
        Button("取消") {
          resetVaultForm()
        }
        .buttonStyle(.forgeGhost)

        Button(vaultEditingExisting ? "确认覆盖更新" : "加密保存") {
          let currentOrigin = vaultOrigin
          let currentAccount = vaultAccount
          let currentKind = vaultKind
          let currentSecret = vaultSecret
          let currentAuthorize = vaultAuthorize
          Task {
            let ok = await model.upsertLocalVaultEntry(
              origin: currentOrigin,
              account: currentAccount,
              kind: currentKind,
              secret: currentSecret,
              authorize: currentAuthorize
            )
            if ok {
              resetVaultForm()
            }
          }
        }
        .buttonStyle(.forgePrimary)
        .disabled(
          vaultOrigin.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || vaultAccount.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || vaultSecret.isEmpty
            || settingsStore.localVaultLoading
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
