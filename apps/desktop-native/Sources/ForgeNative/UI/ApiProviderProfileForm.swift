import SwiftUI

/// Shared API provider profile configuration form reused by SettingsModelsSection
/// and BotInlineProviderSetupBody.
struct ApiProviderProfileForm: View {
  @Binding var label: String
  @Binding var endpoint: String
  @Binding var model: String
  @Binding var apiProtocol: String
  @Binding var apiKey: String
  @Binding var credentialRef: String
  @Binding var authOptional: Bool

  let title: String
  var showPresets: Bool = true
  var isEditing: Bool = false
  var hasExistingKey: Bool = false
  var availableModels: [String] = []
  var fetchingModels: Bool = false
  var onFetchModels: (() -> Void)?
  var onEndpointOrProtocolChanged: (() -> Void)?
  var showAuthOptionalToggle: Bool = false
  var managedCredentials: [ManagedApiCredentialDetail] = []
  var onOpenCredentialVault: (() -> Void)?
  var compact: Bool = false

  @Environment(\.forgeTheme) private var theme
  @State private var lastObservedEndpoint: String?

  private var trimmedEndpoint: String {
    endpoint.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  private var effectiveHasExistingKey: Bool {
    hasExistingKey && !credentialRef.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  private var matchingCredentials: [ManagedApiCredentialDetail] {
    guard !trimmedEndpoint.isEmpty else { return managedCredentials }
    let originKey = ApiProviderConfigHelpers.endpointOriginKey(trimmedEndpoint)
    return managedCredentials.filter { cred in
      if let originKey, let credOrigin = ApiProviderConfigHelpers.endpointOriginKey(cred.endpoint) {
        return originKey == credOrigin
      }
      return cred.endpoint == trimmedEndpoint
    }
  }

  private var fieldHeight: CGFloat { compact ? 28 : 30 }
  private var fieldHorizontalPadding: CGFloat { compact ? 9 : 10 }
  private var fieldFontSize: CGFloat { compact ? 11.5 : 12 }
  private var canShowManagedKeyPicker: Bool {
    !matchingCredentials.isEmpty
      && apiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      && !authOptional
  }

  var body: some View {
    VStack(alignment: .leading, spacing: compact ? 7 : 10) {
      HStack(spacing: compact ? 6 : 8) {
        Text(title)
          .font(.system(size: compact ? 11.5 : 12.5, weight: .semibold))
          .foregroundStyle(compact ? theme.ink.secondary.color : theme.ink.primary.color)
        Spacer(minLength: compact ? 4 : 8)
        if showPresets && !isEditing {
          HStack(spacing: compact ? 4 : 5) {
            ForEach(ApiProviderConfigHelpers.quickPresets) { preset in
              let isMatch = trimmedEndpoint == preset.endpoint
              Button(preset.label) {
                label = preset.label
                endpoint = preset.endpoint
                model = preset.model
                apiProtocol = preset.apiProtocol
                credentialRef = ""
                if showAuthOptionalToggle {
                  authOptional = ApiProviderConfigHelpers.isLocalOrPrivateEndpoint(preset.endpoint)
                }
                onEndpointOrProtocolChanged?()
              }
              .buttonStyle(.plain)
              .font(.system(size: compact ? 10 : 10.5, weight: isMatch ? .semibold : .medium))
              .foregroundStyle(
                isMatch
                  ? theme.semantic.accent.color
                  : (compact ? theme.ink.tertiary.color : theme.ink.secondary.color)
              )
              .padding(.horizontal, compact ? 7 : 8)
              .padding(.vertical, 3)
              .background(
                isMatch
                  ? theme.semantic.accentSoft.color
                  : (compact ? theme.surfaces.canvasRecessed.color : theme.surfaces.input.color),
                in: Capsule()
              )
            }
          }
        }
      }

      HStack(spacing: compact ? 6 : 8) {
        TextField(L10n.t("botProviderSetup.namePlaceholder"), text: $label)
          .textFieldStyle(.plain)
          .font(.system(size: 12))
          .padding(.horizontal, fieldHorizontalPadding)
          .frame(height: fieldHeight)
          .background(
            theme.surfaces.input.color,
            in: RoundedRectangle(cornerRadius: 7, style: .continuous))

        TextField(L10n.t("botProviderSetup.modelPlaceholder"), text: $model)
          .textFieldStyle(.plain)
          .font(.system(size: 12, design: .monospaced))
          .padding(.horizontal, fieldHorizontalPadding)
          .frame(height: fieldHeight)
          .background(
            theme.surfaces.input.color,
            in: RoundedRectangle(cornerRadius: 7, style: .continuous))

        if onFetchModels != nil {
          if !availableModels.isEmpty {
            ForgeFlatMenuTrigger(
              systemName: "list.bullet",
              helpText: L10n.t("settings.models.chooseFetchedModel"),
              title: L10n.t("settings.models.modelsCountBadge", availableModels.count)
            ) {
              ForEach(availableModels, id: \.self) { modelId in
                Button {
                  model = modelId
                } label: {
                  if model == modelId {
                    ForgeLabel(modelId, icon: .check)
                  } else {
                    Text(modelId)
                  }
                }
              }
            }
          }

          Button(
            fetchingModels
              ? L10n.t("settings.models.fetchingModels")
              : L10n.t("settings.models.fetchModels")
          ) {
            onFetchModels?()
          }
          .buttonStyle(.forgeSecondary)
          .disabled(fetchingModels || trimmedEndpoint.isEmpty)
        }
      }

      TextField(L10n.t("botProviderSetup.endpointUrlPlaceholder"), text: $endpoint)
        .textFieldStyle(.plain)
        .font(.system(size: fieldFontSize, design: .monospaced))
        .padding(.horizontal, fieldHorizontalPadding)
        .frame(height: fieldHeight)
        .background(
          theme.surfaces.input.color,
          in: RoundedRectangle(cornerRadius: 7, style: .continuous))

      if showAuthOptionalToggle {
        Toggle(L10n.t("settings.models.authOptionalToggle"), isOn: $authOptional)
          .toggleStyle(.switch)
          .controlSize(.mini)
          .font(.system(size: 11.5))
          .foregroundStyle(theme.ink.secondary.color)
      }

      if !authOptional {
        SecureField(
          isEditing && effectiveHasExistingKey
            ? L10n.t("settings.models.apiKeyKeepExistingPlaceholder")
            : L10n.t("settings.models.apiKeyPlaceholder"),
          text: $apiKey
        )
        .textFieldStyle(.plain)
        .font(.system(size: fieldFontSize, design: .monospaced))
        .padding(.horizontal, fieldHorizontalPadding)
        .frame(height: fieldHeight)
        .background(
          theme.surfaces.input.color,
          in: RoundedRectangle(cornerRadius: 7, style: .continuous))
      }

      HStack(spacing: compact ? 5 : 8) {
        HStack(spacing: 5) {
          ForEach(ApiProviderConfigHelpers.protocolOptions, id: \.id) { proto in
            let selected = apiProtocol == proto.id
            Button(proto.title) {
              apiProtocol = proto.id
            }
            .buttonStyle(.plain)
            .font(.system(size: compact ? 10.5 : 11, weight: selected ? .semibold : .medium))
            .foregroundStyle(selected ? theme.semantic.accent.color : theme.ink.secondary.color)
            .padding(.horizontal, compact ? 8 : 9)
            .padding(.vertical, 4)
            .background(
              selected
                ? theme.semantic.accentSoft.color
                : (compact ? theme.surfaces.canvasRecessed.color : theme.surfaces.input.color),
              in: Capsule()
            )
          }
        }

        if !compact {
          Spacer()
          if canShowManagedKeyPicker {
            managedCredentialMenu(
              emptyTitle: L10n.t("settings.models.reuseManagedKey")
            )
          }
        }
      }

      if apiProtocol == "anthropic" {
        HStack(spacing: compact ? 5 : 6) {
          ForgeIcon(.info, size: compact ? 10.5 : 11)
            .foregroundStyle(theme.ink.tertiary.color)
          Text(L10n.t("settings.models.anthropicAutopilotNotice"))
            .font(.system(size: compact ? 10.5 : 11))
            .foregroundStyle(theme.ink.tertiary.color)
        }
      }

      if compact && canShowManagedKeyPicker {
        HStack(spacing: 6) {
          Text(L10n.t("botProviderSetup.linkedCredential"))
            .font(.system(size: 11))
            .foregroundStyle(theme.ink.tertiary.color)
          managedCredentialMenu(
            emptyTitle: L10n.t("botProviderSetup.noBindingLocalOnly")
          )
          Spacer(minLength: 0)
          if let onOpenCredentialVault {
            Button(L10n.t("bot.intent.credentials.title"), action: onOpenCredentialVault)
              .buttonStyle(.forgeGhost)
          }
        }
      }
    }
    .onAppear {
      lastObservedEndpoint = endpoint.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    .onChange(of: endpoint) { newValue in
      let oldTrimmed = lastObservedEndpoint ?? ""
      let newTrimmed = newValue.trimmingCharacters(in: .whitespacesAndNewlines)
      lastObservedEndpoint = newTrimmed
      if oldTrimmed != newTrimmed {
        let currentRef = credentialRef.trimmingCharacters(in: .whitespacesAndNewlines)
        if !currentRef.isEmpty {
          let matchedCred = managedCredentials.first(where: { $0.credentialRef == currentRef })
          let originChanged =
            !oldTrimmed.isEmpty
            && !ApiProviderConfigHelpers.isCredentialOriginCompatible(
              credentialEndpoint: oldTrimmed,
              targetEndpoint: newTrimmed
            )
          let credIncompatible =
            matchedCred.map {
              !ApiProviderConfigHelpers.isCredentialOriginCompatible(
                credentialEndpoint: $0.endpoint,
                targetEndpoint: newTrimmed
              )
            } ?? false
          if originChanged || credIncompatible {
            credentialRef = ""
          }
        }
        onEndpointOrProtocolChanged?()
      }
    }
    .onChange(of: apiProtocol) { _ in
      onEndpointOrProtocolChanged?()
    }
  }

  private func managedCredentialMenu(emptyTitle: String) -> some View {
    ForgeFlatMenuTrigger(
      systemName: "key",
      helpText: L10n.t("botProviderSetup.selectManagedApiKey"),
      title: matchingCredentials.first(where: { $0.credentialRef == credentialRef })?.label
        ?? emptyTitle
    ) {
      Button(L10n.t("botProviderSetup.noBindingLocalOnly")) { credentialRef = "" }
      Divider()
      ForEach(matchingCredentials, id: \.credentialRef) { cred in
        Button(cred.label) { credentialRef = cred.credentialRef }
      }
    }
  }
}
