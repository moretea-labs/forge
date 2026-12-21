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

  private var matchingCredentials: [ManagedApiCredentialDetail] {
    let ep = endpointText.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !ep.isEmpty else { return context.managedCredentials }
    let origin = ApiProviderConfigHelpers.endpointOriginKey(ep)
    return context.managedCredentials.filter { cred in
      if let origin, let credOrigin = ApiProviderConfigHelpers.endpointOriginKey(cred.endpoint) {
        return origin == credOrigin
      }
      return cred.endpoint == ep
    }
  }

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
      VStack(alignment: .leading, spacing: 7) {
        HStack(spacing: 6) {
          Text(L10n.t("botProviderSetup.quickSetupApiProvider"))
            .font(.system(size: 11.5, weight: .semibold))
            .foregroundStyle(theme.ink.secondary.color)
          Spacer(minLength: 4)
          ForEach(ApiProviderConfigHelpers.quickPresets) { preset in
            let isMatch = endpointText.trimmingCharacters(in: .whitespacesAndNewlines) == preset.endpoint
            Button(preset.label) {
              labelText = preset.label
              endpointText = preset.endpoint
              modelText = preset.model
              apiProtocol = preset.apiProtocol
              selectedCredentialRef = ""
            }
            .buttonStyle(.plain)
            .font(.system(size: 10, weight: isMatch ? .semibold : .medium))
            .foregroundStyle(isMatch ? theme.semantic.accent.color : theme.ink.tertiary.color)
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .background(
              isMatch ? theme.semantic.accentSoft.color : theme.surfaces.canvasRecessed.color,
              in: Capsule()
            )
          }
        }

        HStack(spacing: 6) {
          TextField(L10n.t("botProviderSetup.namePlaceholder"), text: $labelText)
            .textFieldStyle(.plain)
            .font(.system(size: 12))
            .padding(.horizontal, 9)
            .frame(height: 28)
            .background(
              theme.surfaces.input.color, in: RoundedRectangle(cornerRadius: 7, style: .continuous))

          TextField(L10n.t("botProviderSetup.modelPlaceholder"), text: $modelText)
            .textFieldStyle(.plain)
            .font(.system(size: 12, design: .monospaced))
            .padding(.horizontal, 9)
            .frame(height: 28)
            .background(
              theme.surfaces.input.color, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
        }

        TextField(L10n.t("botProviderSetup.endpointUrlPlaceholder"), text: $endpointText)
          .textFieldStyle(.plain)
          .font(.system(size: 11.5, design: .monospaced))
          .padding(.horizontal, 9)
          .frame(height: 28)
          .background(
            theme.surfaces.input.color, in: RoundedRectangle(cornerRadius: 7, style: .continuous))

        if !ApiProviderConfigHelpers.isLocalOrPrivateEndpoint(endpointText) {
          SecureField(L10n.t("settings.models.apiKeyPlaceholder"), text: $apiKeyText)
            .textFieldStyle(.plain)
            .font(.system(size: 11.5, design: .monospaced))
            .padding(.horizontal, 9)
            .frame(height: 28)
            .background(
              theme.surfaces.input.color, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
        }

        HStack(spacing: 5) {
          ForEach(ApiProviderConfigHelpers.protocolOptions, id: \.id) { proto in
            let selected = apiProtocol == proto.id
            Button(proto.title) {
              apiProtocol = proto.id
            }
            .buttonStyle(.plain)
            .font(.system(size: 10.5, weight: selected ? .semibold : .medium))
            .foregroundStyle(selected ? theme.semantic.accent.color : theme.ink.secondary.color)
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(
              selected ? theme.semantic.accentSoft.color : theme.surfaces.canvasRecessed.color,
              in: Capsule()
            )
          }
        }

        if apiProtocol == "anthropic" {
          HStack(spacing: 5) {
            ForgeIcon(.info, size: 10.5)
              .foregroundStyle(theme.ink.tertiary.color)
            Text(L10n.t("settings.models.anthropicAutopilotNotice"))
              .font(.system(size: 10.5))
              .foregroundStyle(theme.ink.tertiary.color)
          }
        }

        if !matchingCredentials.isEmpty && apiKeyText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
          HStack(spacing: 6) {
            Text(L10n.t("botProviderSetup.linkedCredential"))
              .font(.system(size: 11))
              .foregroundStyle(theme.ink.tertiary.color)
            ForgeFlatMenuTrigger(
              systemName: "key",
              helpText: L10n.t("botProviderSetup.selectManagedApiKey"),
              title: matchingCredentials.first(where: {
                $0.credentialRef == selectedCredentialRef
              })?.label ?? L10n.t("botProviderSetup.noBindingLocalOnly")
            ) {
              Button(L10n.t("botProviderSetup.noBindingLocalOnly")) { selectedCredentialRef = "" }
              Divider()
              ForEach(matchingCredentials, id: \.credentialRef) { cred in
                Button(cred.label) { selectedCredentialRef = cred.credentialRef }
              }
            }
            Spacer(minLength: 0)
            Button(L10n.t("bot.intent.credentials.title")) { context.onOpenCredentialVault() }
              .buttonStyle(.forgeGhost)
          }
        }
      }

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
