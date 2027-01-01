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

  private var availableProtocols: [(id: String, label: String)] {
    [
      ("browser_session", L10n.t("credential.vault.browserSession")),
      ("oauth2", "OAuth 2.0"),
      ("api_key", "API Key"),
      ("imap_smtp", "IMAP / SMTP"),
      ("local_vault", L10n.t("credential.vault.localVault")),
      ("totp", L10n.t("credential.vault.totp2fa")),
    ]
  }

  private var availableScopes: [(id: String, label: String)] {
    [
      ("read", L10n.t("settings.connections.read")),
      ("draft", L10n.t("settings.connections.draft")),
      ("publish", L10n.t("settings.connections.publish")),
      ("delete", L10n.t("historyCleanup.delete")),
      ("payment", L10n.t("settings.connections.payment")),
    ]
  }

  private var enrollHasHighRisk: Bool {
    enrollScopes.contains("publish") || enrollScopes.contains("delete")
      || enrollScopes.contains("payment")
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 24) {
      SettingsLocalVaultSection(model: model)

      ForgeOpenSection(
        L10n.t("settings.connections.brokeredVaultTitle"),
        subtitle: L10n.t("settings.connections.sectionSubtitle")
      ) {
        HStack(spacing: 8) {
          Button(showEnrollForm ? L10n.t("settings.connections.collapseForm") : L10n.t("settings.connections.registerNew")) {
            showEnrollForm.toggle()
          }
          .buttonStyle(.forgePrimary)

          Button(L10n.t("settings.connections.manageActiveGrants")) {
            ForgeWindowRouter.shared.openSettings(.security)
          }
          .buttonStyle(.forgeSecondary)
          .accessibilityIdentifier("settings.connections.manageActiveGrants")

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
            Text(L10n.t("settings.connections.loadingCredentials"))
              .font(.system(size: 12))
              .foregroundStyle(theme.ink.secondary.color)
          }
          .padding(.vertical, 8)
        } else if settingsStore.brokeredCredentials.isEmpty {
          ForgeInlineEmptyNotice(L10n.t("settings.connections.emptyState"))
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
                        text: item.isActive ? L10n.t("settings.connections.active") : L10n.t("settings.connections.revoked"),
                        tone: item.isActive ? .positive : .neutral,
                        showDot: true
                      )
                      ForgeMetaBadge(text: item.protocolLabel, tone: .neutral)
                      if item.mfaOrHumanGateRequiredForHighRisk {
                        ForgeMetaBadge(text: L10n.t("settings.connections.highRiskRequiresHuman"), tone: .caution)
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
                      Text(L10n.t("settings.connections.allowedScope", "\(item.allowedBusinessScopes.joined(separator: ", "))"))
                        .font(.system(size: 11))
                        .foregroundStyle(theme.ink.tertiary.color)
                        .lineLimit(1)
                    }
                  }
                  Spacer(minLength: 8)
                  if item.isActive {
                    HStack(spacing: 6) {
                      Button(L10n.t("settings.connections.renew90Days")) {
                        pendingRevokeCredentialRef = nil
                        Task {
                          await model.refreshBrokeredCredential(item.credentialRef, ttlDays: 90)
                        }
                      }
                      .buttonStyle(.forgeSecondary)
                      .disabled(settingsStore.brokeredCredentialsLoading)

                      if pendingRevokeCredentialRef == item.credentialRef {
                        Button(L10n.t("settings.connections.confirmRevoke")) {
                          pendingRevokeCredentialRef = nil
                          Task {
                            await model.revokeBrokeredCredential(
                              item.credentialRef, reason: "Revoked in Settings")
                          }
                        }
                        .buttonStyle(.forgeDestructive)
                        .disabled(settingsStore.brokeredCredentialsLoading)

                        Button(L10n.t("browser.tab.cancel")) {
                          pendingRevokeCredentialRef = nil
                        }
                        .buttonStyle(.forgeGhost)
                      } else {
                        Button(L10n.t("settings.connections.revoke")) {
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
        TextField(L10n.t("settings.connections.providerNamePlaceholder"), text: $enrollProvider)
          .textFieldStyle(.plain)
          .font(.system(size: 12))
          .padding(.horizontal, 10)
          .frame(height: 30)
          .background(
            theme.surfaces.input.color, in: RoundedRectangle(cornerRadius: 7, style: .continuous))

        TextField(L10n.t("settings.connections.accountIdentifierOptional"), text: $enrollAccount)
          .textFieldStyle(.plain)
          .font(.system(size: 12))
          .padding(.horizontal, 10)
          .frame(minWidth: 140, maxWidth: 190, minHeight: 30, maxHeight: 30)
          .background(
            theme.surfaces.input.color, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
      }

      TextField(L10n.t("settings.connections.targetOriginPlaceholder"), text: $enrollOrigin)
        .textFieldStyle(.plain)
        .font(.system(size: 12))
        .padding(.horizontal, 10)
        .frame(height: 30)
        .background(
          theme.surfaces.input.color, in: RoundedRectangle(cornerRadius: 7, style: .continuous))

      VStack(alignment: .leading, spacing: 6) {
        Text(L10n.t("settings.connections.protocol"))
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
        ForgeFlowLayout(alignment: .leading, spacing: 6) {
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
          Text(L10n.t("settings.connections.businessScope"))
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
            ForgeMetaBadge(text: L10n.t("settings.connections.highRiskGateLocked"), tone: .caution)
          } else {
            Button(enrollMfaRequired ? L10n.t("settings.connections.highRiskConfirmOn") : L10n.t("settings.connections.highRiskConfirmOff")) {
              enrollMfaRequired.toggle()
            }
            .buttonStyle(.forgeGhost)
          }
          Spacer(minLength: 0)
        }
      }

      HStack {
        Spacer()
        Button(L10n.t("browser.tab.cancel")) { showEnrollForm = false }
          .buttonStyle(.forgeGhost)
        Button(L10n.t("settings.connections.confirmRegister")) {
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
        Text(L10n.t("bot.intent.credentials.title"))
          .font(.system(size: 16, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        let totalCredentials =
          settingsStore.localVaultEntries.count + settingsStore.brokeredCredentials.count
        if totalCredentials > 0 {
          ForgeMetaBadge(text: L10n.t("settings.backup.itemCount", "\(totalCredentials)"), tone: .neutral)
        }
        Spacer()
        ForgeFlatIconButton(
          systemName: "arrow.clockwise",
          helpText: L10n.t("settings.connections.refreshCredentials"),
          isLoading: settingsStore.localVaultLoading || settingsStore.brokeredCredentialsLoading
        ) {
          refreshCredentials()
        }
        Button(L10n.t("settings.connections.goToSettings")) {
          dismiss()
          ForgeWindowRouter.shared.openSettings(SettingsTab.credentials)
        }
        .buttonStyle(.forgeGhost)
        Button(L10n.t("botComposerRouting.close")) { dismiss() }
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

  private func refreshCredentials() {
    Task {
      async let vaultTask: Void = model.loadLocalVaultState()
      async let brokeredTask: Void = model.loadBrokeredCredentials()
      _ = await (vaultTask, brokeredTask)
    }
  }
}
