import SwiftUI

/// Managed API keys vault section extracted as a standalone view so its @State stays private.
struct SettingsManagedApiKeysSection: View {
  let model: NativeWorkspace
  @ObservedObject var settingsStore: SettingsWorkspaceStore
  @Environment(\.forgeTheme) private var theme

  @State private var managedKeyNotice: (text: String, isError: Bool)?
  @State private var newKeyEndpoint = ""
  @State private var newKeyLabel = ""
  @State private var newKeySecret = ""
  @State private var showNewKeyForm = false
  @State private var confirmingDeleteRef: String?

  var body: some View {
    ForgeOpenSection(
      L10n.t("settings.managedKeys.title"),
      subtitle: L10n.t("settings.managedKeys.sectionSubtitle"),
      showTopDivider: true
    ) {
      HStack {
        Button(
          showNewKeyForm
            ? L10n.t("settings.managedKeys.collapseForm") : L10n.t("settings.managedKeys.newKey")
        ) {
          showNewKeyForm.toggle()
        }
        .buttonStyle(.forgeSecondary)
        Spacer()
      }

      if let notice = managedKeyNotice {
        HStack(spacing: 8) {
          ForgeIcon(
            notice.isError ? .alertTriangle : .checkCircle,
            size: 11.5
          )
          .foregroundStyle(
            notice.isError ? theme.semantic.decision.color : theme.semantic.delivered.color)
          Text(
            notice.isError
              ? ForgeBridgeErrorLocalizer.presentableNotice(notice.text).message
              : notice.text
          )
          .font(.system(size: 11.5))
          .foregroundStyle(theme.ink.secondary.color)
          Spacer()
          Button(L10n.t("botComposerRouting.close")) { managedKeyNotice = nil }
            .buttonStyle(.forgeGhost)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(
          theme.surfaces.canvasRecessed.color,
          in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
        )
      }

      if showNewKeyForm {
        VStack(alignment: .leading, spacing: 8) {
          HStack(spacing: 8) {
            TextField(L10n.t("settings.managedKeys.endpointPlaceholder"), text: $newKeyEndpoint)
              .textFieldStyle(.plain)
              .font(.system(size: 12, design: .monospaced))
              .padding(.horizontal, 10)
              .frame(height: 30)
              .background(
                theme.surfaces.input.color,
                in: RoundedRectangle(cornerRadius: 7, style: .continuous))

            TextField(L10n.t("settings.managedKeys.labelOptionalPlaceholder"), text: $newKeyLabel)
              .textFieldStyle(.plain)
              .font(.system(size: 12))
              .padding(.horizontal, 10)
              .frame(width: 170, height: 30)
              .background(
                theme.surfaces.input.color,
                in: RoundedRectangle(cornerRadius: 7, style: .continuous))
          }

          HStack(spacing: 8) {
            SecureField(L10n.t("settings.managedKeys.secretPlaceholder"), text: $newKeySecret)
              .textFieldStyle(.plain)
              .font(.system(size: 12, design: .monospaced))
              .padding(.horizontal, 10)
              .frame(height: 30)
              .background(
                theme.surfaces.input.color,
                in: RoundedRectangle(cornerRadius: 7, style: .continuous))

            Button(L10n.t("settings.managedKeys.createAndAuthorize")) {
              let ep = newKeyEndpoint.trimmingCharacters(in: .whitespacesAndNewlines)
              let trimmedLabel = newKeyLabel.trimmingCharacters(in: .whitespacesAndNewlines)
              let secret = newKeySecret.trimmingCharacters(in: .whitespacesAndNewlines)
              guard !ep.isEmpty else { return }
              managedKeyNotice = nil
              Task {
                if let ref = await model.createManagedApiCredential(
                  endpoint: ep,
                  label: trimmedLabel.isEmpty ? nil : trimmedLabel,
                  secret: secret.isEmpty ? nil : secret
                ) {
                  managedKeyNotice = (
                    L10n.t("settings.managedKeys.createdSuccess", "\(ref)"), false
                  )
                  newKeyEndpoint = ""
                  newKeyLabel = ""
                  newKeySecret = ""
                  showNewKeyForm = false
                } else {
                  managedKeyNotice = (
                    model.error ?? L10n.t("settings.managedKeys.createFailed"), true
                  )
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
        ForgeInlineEmptyNotice(L10n.t("settings.managedKeys.emptyState"))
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
                      text: cred.authorized
                        ? L10n.t("botInlineCard.authorized") : L10n.t("botInlineCard.unauthorized"),
                      tone: cred.authorized ? .positive : .neutral,
                      showDot: true
                    )
                  }
                  Text(cred.endpoint)
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(theme.ink.tertiary.color)
                    .lineLimit(1)
                    .truncationMode(.middle)
                }
                Spacer()
                Button(
                  cred.authorized
                    ? L10n.t("settings.managedKeys.revokeAuthorization")
                    : L10n.t("botInlineCard.authorize")
                ) {
                  toggleManagedKeyAuthorization(
                    credentialRef: cred.credentialRef,
                    label: cred.label,
                    targetAuthorized: !cred.authorized
                  )
                }
                .buttonStyle(.forgeGhost)
                .disabled(settingsStore.loading)
                Button(L10n.t("settings.managedKeys.rotate")) {
                  managedKeyNotice = nil
                  Task {
                    let ok = await model.rotateManagedApiCredential(cred.credentialRef)
                    if ok {
                      managedKeyNotice = (
                        L10n.t("settings.managedKeys.rotatedSuccess", "\(cred.label)"), false
                      )
                    } else {
                      managedKeyNotice = (
                        model.error ?? L10n.t("settings.managedKeys.rotateFailed"), true
                      )
                    }
                  }
                }
                .buttonStyle(.forgeGhost)
                .disabled(settingsStore.loading)
                if confirmingDeleteRef == cred.credentialRef {
                  Button(L10n.t("botManagement.confirmDelete")) {
                    confirmingDeleteRef = nil
                    managedKeyNotice = nil
                    Task {
                      let ok = await model.deleteManagedApiCredential(cred.credentialRef)
                      if ok {
                        managedKeyNotice = (
                          L10n.t("settings.managedKeys.deletedSuccess", "\(cred.label)"), false
                        )
                      } else {
                        managedKeyNotice = (
                          model.error ?? L10n.t("settings.managedKeys.deleteFailed"), true
                        )
                      }
                    }
                  }
                  .buttonStyle(.forgeDestructive)
                  .disabled(settingsStore.loading)
                  Button(L10n.t("browser.tab.cancel")) {
                    confirmingDeleteRef = nil
                  }
                  .buttonStyle(.forgeGhost)
                } else {
                  Button(L10n.t("historyCleanup.delete")) {
                    confirmingDeleteRef = cred.credentialRef
                  }
                  .buttonStyle(.forgeDestructive)
                  .disabled(settingsStore.loading)
                }
              }
            }
          }
        }
      }
    }
  }

  private func toggleManagedKeyAuthorization(
    credentialRef: String,
    label: String,
    targetAuthorized: Bool
  ) {
    managedKeyNotice = nil
    Task {
      let ok = await model.setManagedApiCredentialAuthorization(
        credentialRef, authorized: targetAuthorized)
      if ok {
        managedKeyNotice = (
          targetAuthorized
            ? L10n.t("settings.managedKeys.authorizedSuccess", "\(label)")
            : L10n.t("settings.managedKeys.revokedSuccess", "\(label)"),
          false
        )
      } else {
        managedKeyNotice = (
          model.error
            ?? (targetAuthorized
              ? L10n.t("settings.managedKeys.authorizeFailed")
              : L10n.t("settings.managedKeys.revokeFailed")),
          true
        )
      }
    }
  }
}
