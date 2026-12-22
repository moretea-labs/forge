import ForgeExtensionHost
import SwiftUI

struct BotInlineProviderSetupBody: View {
  let item: BotInlineSystemItem
  let context: BotInlineCardContext

  @State private var labelText = ApiProviderConfigHelpers.quickPresets[0].label
  @State private var endpointText = ApiProviderConfigHelpers.quickPresets[0].endpoint
  @State private var modelText = ApiProviderConfigHelpers.quickPresets[0].model
  @State private var apiProtocol = ApiProviderConfigHelpers.quickPresets[0].apiProtocol
  @State private var apiKeyText = ""
  @State private var selectedCredentialRef: String = ""
  @State private var saving = false
  @State private var codexBusy = false
  @State private var feedback: (text: String, isError: Bool)?
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      if let resolved = item.resolvedSummary {
        HStack(spacing: 6) {
          ForgeIcon(.checkCircle, size: 13)
            .foregroundStyle(theme.semantic.delivered.color)
          Text(resolved)
            .font(.system(size: 12.5, weight: .medium))
            .foregroundStyle(theme.ink.primary.color)
        }
      }

      if let feedback {
        HStack(spacing: 6) {
          ForgeIcon(
            feedback.isError ? .alertTriangle : .checkCircle,
            size: 11.5
          )
          .foregroundStyle(
            feedback.isError ? theme.semantic.decision.color : theme.semantic.delivered.color)
          Text(feedback.text)
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.secondary.color)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(
          theme.surfaces.canvasRecessed.color,
          in: RoundedRectangle(cornerRadius: 8, style: .continuous)
        )
      }

      // 1. ChatGPT · Codex quick status row
      HStack(spacing: 8) {
        VStack(alignment: .leading, spacing: 2) {
          HStack(spacing: 6) {
            Text("ChatGPT · Codex")
              .font(.system(size: 12, weight: .semibold))
              .foregroundStyle(theme.ink.primary.color)
            if context.codexStatus?.signedIn == true {
              ForgeMetaBadge(
                text: context.codexStatus?.planType ?? L10n.t("botProviderSetup.signedIn"),
                tone: .positive,
                showDot: true
              )
            } else {
              ForgeMetaBadge(
                text: context.codexStatus?.installed == true ? L10n.t("botProviderSetup.signedOut") : L10n.t("botProviderSetup.unchecked"),
                tone: .caution,
                showDot: true
              )
            }
          }
          Text(context.codexStatus?.email ?? L10n.t("botProviderSetup.useCodexSubscription"))
            .font(.system(size: 11))
            .foregroundStyle(theme.ink.tertiary.color)
            .lineLimit(1)
        }
        Spacer(minLength: 4)
        Button(codexBusy ? L10n.t("botActivityStrip.processing") : L10n.t("botProviderSetup.check")) {
          codexBusy = true
          Task {
            await context.onCheckCodexStatus()
            codexBusy = false
          }
        }
        .buttonStyle(.forgeGhost)
        .disabled(codexBusy)

        let isCodexActive = context.modelOptions.first(where: {
          $0.providerId == "codex_chatgpt"
        })?.isActive == true
        if context.codexStatus?.signedIn == true && !isCodexActive {
          Button(L10n.t("activitySchedules.enable")) {
            context.onSelectModelRoute(
              BotModelRouteOption(
                id: "codex_chatgpt",
                providerId: "codex_chatgpt",
                title: "ChatGPT · Codex",
                subtitle: L10n.t("botProviderSetup.codexOAuthSession"),
                isActive: true,
                cooldownSeconds: nil
              )
            )
            feedback = (L10n.t("botProviderSetup.switchedToCodex"), false)
          }
          .buttonStyle(.forgeSecondary)
        } else if context.codexStatus?.signedIn == true && isCodexActive {
          ForgeMetaBadge(text: L10n.t("settings.models.currentlyActive"), tone: .positive)
        } else if context.codexStatus?.installed == true {
          Button(codexBusy ? L10n.t("botProviderSetup.signingIn") : L10n.t("botProviderSetup.signIn")) {
            codexBusy = true
            Task {
              let err = await context.onLoginCodex()
              codexBusy = false
              if let err {
                feedback = (err, true)
              } else {
                feedback = (L10n.t("botProviderSetup.codexLoginSuccess"), false)
              }
            }
          }
          .buttonStyle(.forgeSecondary)
          .disabled(codexBusy)
        }
      }
      .padding(10)
      .background(
        theme.surfaces.canvasRecessed.color,
        in: RoundedRectangle(cornerRadius: 10, style: .continuous)
      )

      // 2. Quick API Provider inline form
      ApiProviderProfileForm(
        label: $labelText,
        endpoint: $endpointText,
        model: $modelText,
        apiProtocol: $apiProtocol,
        apiKey: $apiKeyText,
        credentialRef: $selectedCredentialRef,
        authOptional: .constant(false),
        title: L10n.t("botProviderSetup.quickSetupApiProvider"),
        managedCredentials: context.managedCredentials,
        onOpenCredentialVault: context.onOpenCredentialVault,
        compact: true
      )

      HStack(spacing: 8) {
        Button(saving ? L10n.t("botProviderSetup.saving") : L10n.t("botProviderSetup.saveAndEnable")) {
          let label = labelText.trimmingCharacters(in: .whitespacesAndNewlines)
          let ep = endpointText.trimmingCharacters(in: .whitespacesAndNewlines)
          let mod = modelText.trimmingCharacters(in: .whitespacesAndNewlines)
          let key = apiKeyText.trimmingCharacters(in: .whitespacesAndNewlines)
          guard !ep.isEmpty, !mod.isEmpty else {
            feedback = (L10n.t("botProviderSetup.missingEndpointOrModel"), true)
            return
          }
          saving = true
          Task {
            let err = await context.onSaveQuickProvider(
              label.isEmpty ? mod : label,
              ep,
              mod,
              apiProtocol,
              key.isEmpty ? nil : key,
              selectedCredentialRef.isEmpty ? nil : selectedCredentialRef
            )
            saving = false
            if let err {
              feedback = (err, true)
            } else {
              apiKeyText = ""
              feedback = (L10n.t("botProviderSetup.savedAndEnabled", "\(label.isEmpty ? mod : label)", "\(mod)"), false)
            }
          }
        }
        .buttonStyle(.forgePrimary)
        .disabled(saving)

        Button(L10n.t("botProviderSetup.goToAdvancedSettings")) {
          context.onOpenSettingsModels()
        }
        .buttonStyle(.forgeSecondary)
      }
    }
  }
}
