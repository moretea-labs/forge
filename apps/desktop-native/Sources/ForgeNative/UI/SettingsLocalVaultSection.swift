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
      L10n.t("settings.localVault.title"),
      subtitle: L10n.t("settings.localVault.sectionSubtitle")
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
          text: status.unlocked ? L10n.t("settings.localVault.unlocked") : (status.nativeOwnerAttached ? L10n.t("settings.localVault.locked") : L10n.t("settings.localVault.disconnected")),
          tone: status.unlocked ? .positive : (status.nativeOwnerAttached ? .caution : .neutral),
          showDot: true
        )
        ForgeMetaBadge(text: status.keychainLabel, tone: .neutral)
        if let expires = status.expiresSummary {
          ForgeMetaBadge(text: expires, tone: .neutral)
        }
        ForgeMetaBadge(text: L10n.t("settings.localVault.credentialsCount", "\(settingsStore.localVaultEntries.count)"), tone: .neutral)
      } else {
        ForgeMetaBadge(
          text: settingsStore.localVaultLoading ? L10n.t("settings.localVault.checkingStatus") : L10n.t("designSystem.status.unknown"),
          tone: .neutral
        )
      }
      Spacer()
    }
  }

  @ViewBuilder
  private var controlButtonsRow: some View {
    HStack(spacing: 8) {
      Button(showVaultForm ? L10n.t("settings.localVault.collapsePasswordForm") : L10n.t("settings.localVault.addOrUpdatePassword")) {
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
          Button(L10n.t("settings.localVault.lockManually")) {
            Task { await model.lockLocalVault() }
          }
          .buttonStyle(.forgeSecondary)
          .disabled(settingsStore.localVaultLoading)
        } else {
          Button(L10n.t("settings.localVault.unlockNow")) {
            Task { await model.unlockLocalVault(ttlMinutes: 60) }
          }
          .buttonStyle(.forgeSecondary)
          .disabled(settingsStore.localVaultLoading)
        }
      }

      Button(L10n.t("settings.localVault.refreshStatus")) {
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
        Text(L10n.t("settings.localVault.loadingVault"))
          .font(.system(size: 12))
          .foregroundStyle(theme.ink.secondary.color)
      }
      .padding(.vertical, 6)
    } else if settingsStore.localVaultEntries.isEmpty {
      ForgeInlineEmptyNotice(L10n.t("settings.localVault.emptyState"))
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
          Button(L10n.t("settings.localVault.updatePassword")) {
            pendingDeleteEntryId = nil
            vaultOrigin = entry.origin
            vaultAccount = entry.account
            vaultKind = entry.kind
            vaultSecret = ""
            vaultSecretVisible = false
            vaultAuthorize = true
            vaultEditingExisting = true
            showVaultForm = true
          }
          .buttonStyle(.forgeSecondary)
          .disabled(settingsStore.localVaultLoading)

          if pendingDeleteEntryId == entry.id {
            Button(L10n.t("botManagement.confirmDelete")) {
              pendingDeleteEntryId = nil
              Task { await model.deleteLocalVaultEntry(id: entry.id) }
            }
            .buttonStyle(.forgeDestructive)
            .disabled(settingsStore.localVaultLoading)

            Button(L10n.t("browser.tab.cancel")) {
              pendingDeleteEntryId = nil
            }
            .buttonStyle(.forgeGhost)
          } else {
            Button(L10n.t("historyCleanup.delete")) {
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
        TextField(L10n.t("settings.localVault.siteOriginPlaceholder"), text: $vaultOrigin)
          .textFieldStyle(.plain)
          .font(.system(size: 12))
          .padding(.horizontal, 10)
          .frame(height: 30)
          .background(
            theme.surfaces.input.color, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
          .disabled(vaultEditingExisting)
          .opacity(vaultEditingExisting ? 0.68 : 1.0)

        TextField(L10n.t("settings.localVault.loginAccountPlaceholder"), text: $vaultAccount)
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
            TextField(vaultEditingExisting ? L10n.t("settings.localVault.enterNewPasswordOverwrite") : L10n.t("settings.localVault.enterPasswordOrKey"), text: $vaultSecret)
          } else {
            SecureField(vaultEditingExisting ? L10n.t("settings.localVault.enterNewPasswordOverwrite") : L10n.t("settings.localVault.enterPasswordOrKey"), text: $vaultSecret)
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
        .help(vaultSecretVisible ? L10n.t("settings.localVault.hidePassword") : L10n.t("settings.localVault.showPassword"))
        .accessibilityLabel(vaultSecretVisible ? L10n.t("settings.localVault.hidePassword") : L10n.t("settings.localVault.showPassword"))
      }

      HStack(spacing: 8) {
        Text(L10n.t("settings.localVault.credentialType"))
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
        ForEach(
          [("password", L10n.t("credential.vault.password")), ("totp_seed", L10n.t("credential.vault.totpSecret")), ("api_token", "API Token")],
          id: \.0
        ) { kindId, label in
          Button(label) { vaultKind = kindId }
            .buttonStyle(vaultKind == kindId ? .forgePrimary : .forgeGhost)
            .disabled(vaultEditingExisting)
        }

        Spacer()

        Button(vaultAuthorize ? L10n.t("settings.localVault.syncAutofillOn") : L10n.t("settings.localVault.syncAutofillOff")) {
          vaultAuthorize.toggle()
        }
        .buttonStyle(.forgeGhost)
      }

      HStack {
        Spacer()
        Button(L10n.t("browser.tab.cancel")) {
          resetVaultForm()
        }
        .buttonStyle(.forgeGhost)

        Button(vaultEditingExisting ? L10n.t("settings.localVault.confirmOverwrite") : L10n.t("settings.localVault.encryptAndSave")) {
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
