import SwiftUI

extension SettingsModelsSection {
  @ViewBuilder
  var providerEditorCard: some View {
    let trimmedEndpoint = editorEndpoint.trimmingCharacters(in: .whitespacesAndNewlines)
    let isLocalOrPrivate = ApiProviderConfigHelpers.isLocalOrPrivateEndpoint(trimmedEndpoint)
    let originKey = ApiProviderConfigHelpers.endpointOriginKey(trimmedEndpoint)
    let matchingCreds = settingsStore.managedApiCredentials.filter { cred in
      if trimmedEndpoint.isEmpty { return true }
      if let originKey, let credOrigin = ApiProviderConfigHelpers.endpointOriginKey(cred.endpoint) {
        return originKey == credOrigin
      }
      return cred.endpoint == trimmedEndpoint
    }
    let isEditing = editingProfileId != nil
    let hasExistingKey = !editorCredentialRef.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty

    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 8) {
        Text(
          isEditing
            ? L10n.t("settings.models.editProviderTitle")
            : L10n.t("settings.models.addProviderTitle")
        )
        .font(.system(size: 12.5, weight: .semibold))
        .foregroundStyle(theme.ink.primary.color)
        Spacer()
        if !isEditing {
          HStack(spacing: 5) {
            ForEach(ApiProviderConfigHelpers.quickPresets) { preset in
              let isMatch = trimmedEndpoint == preset.endpoint
              Button(preset.label) {
                editorLabel = preset.label
                editorEndpoint = preset.endpoint
                editorModel = preset.model
                editorProtocol = preset.apiProtocol
                editorCredentialRef = ""
                editorAuthOptional = ApiProviderConfigHelpers.isLocalOrPrivateEndpoint(preset.endpoint)
              }
              .buttonStyle(.plain)
              .font(.system(size: 10.5, weight: isMatch ? .semibold : .medium))
              .foregroundStyle(isMatch ? theme.semantic.accent.color : theme.ink.secondary.color)
              .padding(.horizontal, 8)
              .padding(.vertical, 3)
              .background(
                isMatch ? theme.semantic.accentSoft.color : theme.surfaces.input.color,
                in: Capsule()
              )
            }
          }
        }
      }

      HStack(spacing: 8) {
        TextField(L10n.t("botProviderSetup.namePlaceholder"), text: $editorLabel)
          .textFieldStyle(.plain)
          .font(.system(size: 12))
          .padding(.horizontal, 10)
          .frame(height: 30)
          .background(
            theme.surfaces.input.color,
            in: RoundedRectangle(cornerRadius: 7, style: .continuous))

        TextField(L10n.t("botProviderSetup.modelPlaceholder"), text: $editorModel)
          .textFieldStyle(.plain)
          .font(.system(size: 12, design: .monospaced))
          .padding(.horizontal, 10)
          .frame(height: 30)
          .background(
            theme.surfaces.input.color,
            in: RoundedRectangle(cornerRadius: 7, style: .continuous))

        if !editorAvailableModels.isEmpty {
          ForgeFlatMenuTrigger(
            systemName: "list.bullet",
            helpText: L10n.t("settings.models.chooseFetchedModel"),
            title: L10n.t("settings.models.modelsCountBadge", editorAvailableModels.count)
          ) {
            ForEach(editorAvailableModels, id: \.self) { modelId in
              Button {
                editorModel = modelId
              } label: {
                if editorModel == modelId {
                  Label(modelId, systemImage: "checkmark")
                } else {
                  Text(modelId)
                }
              }
            }
          }
        }

        Button(
          fetchingEditorModels
            ? L10n.t("settings.models.fetchingModels")
            : L10n.t("settings.models.fetchModels")
        ) {
          fetchModelsForEditor()
        }
        .buttonStyle(.forgeSecondary)
        .disabled(fetchingEditorModels || trimmedEndpoint.isEmpty)
      }

      TextField(L10n.t("botProviderSetup.endpointUrlPlaceholder"), text: $editorEndpoint)
        .textFieldStyle(.plain)
        .font(.system(size: 12, design: .monospaced))
        .padding(.horizontal, 10)
        .frame(height: 30)
        .background(
          theme.surfaces.input.color,
          in: RoundedRectangle(cornerRadius: 7, style: .continuous))

      if !isLocalOrPrivate {
        Toggle(L10n.t("settings.models.authOptionalToggle"), isOn: $editorAuthOptional)
          .toggleStyle(.switch)
          .controlSize(.mini)
          .font(.system(size: 11.5))
          .foregroundStyle(theme.ink.secondary.color)

        if !editorAuthOptional {
          SecureField(
            isEditing && hasExistingKey
              ? L10n.t("settings.models.apiKeyKeepExistingPlaceholder")
              : L10n.t("settings.models.apiKeyPlaceholder"),
            text: $editorApiKey
          )
          .textFieldStyle(.plain)
          .font(.system(size: 12, design: .monospaced))
          .padding(.horizontal, 10)
          .frame(height: 30)
          .background(
            theme.surfaces.input.color,
            in: RoundedRectangle(cornerRadius: 7, style: .continuous))
        }
      }

      HStack(spacing: 8) {
        HStack(spacing: 5) {
          ForEach(ApiProviderConfigHelpers.protocolOptions, id: \.id) { proto in
            let selected = editorProtocol == proto.id
            Button(proto.title) {
              editorProtocol = proto.id
            }
            .buttonStyle(.plain)
            .font(.system(size: 11, weight: selected ? .semibold : .medium))
            .foregroundStyle(selected ? theme.semantic.accent.color : theme.ink.secondary.color)
            .padding(.horizontal, 9)
            .padding(.vertical, 4)
            .background(
              selected ? theme.semantic.accentSoft.color : theme.surfaces.input.color,
              in: Capsule()
            )
          }
        }

        Spacer()

        if !matchingCreds.isEmpty
          && editorApiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
          && !editorAuthOptional
        {
          ForgeFlatMenuTrigger(
            systemName: "key",
            helpText: L10n.t("botProviderSetup.selectManagedApiKey"),
            title: matchingCreds.first(where: { $0.credentialRef == editorCredentialRef })?.label
              ?? L10n.t("settings.models.reuseManagedKey")
          ) {
            Button(L10n.t("botProviderSetup.noBindingLocalOnly")) { editorCredentialRef = "" }
            Divider()
            ForEach(matchingCreds, id: \.credentialRef) { cred in
              Button(cred.label) { editorCredentialRef = cred.credentialRef }
            }
          }
        }
      }

      if editorProtocol == "anthropic" {
        HStack(spacing: 6) {
          ForgeIcon(.info, size: 11)
            .foregroundStyle(theme.ink.tertiary.color)
          Text(L10n.t("settings.models.anthropicAutopilotNotice"))
            .font(.system(size: 11))
            .foregroundStyle(theme.ink.tertiary.color)
        }
      }

      HStack(spacing: 8) {
        Button(savingProvider ? L10n.t("botProviderSetup.saving") : L10n.t("botProviderSetup.saveAndEnable")) {
          submitProviderEditor(setAsDefault: true)
        }
        .buttonStyle(.forgePrimary)
        .disabled(
          savingProvider || trimmedEndpoint.isEmpty
            || editorModel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

        Button(L10n.t("settings.models.saveOnly")) {
          submitProviderEditor(setAsDefault: false)
        }
        .buttonStyle(.forgeSecondary)
        .disabled(
          savingProvider || trimmedEndpoint.isEmpty
            || editorModel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

        Button(L10n.t("settings.models.cancelAddProvider")) {
          resetProviderEditor()
        }
        .buttonStyle(.forgeGhost)
        .disabled(savingProvider)

        Spacer()
      }
    }
    .padding(12)
    .background(
      theme.surfaces.canvasRecessed.color,
      in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
    )
  }

  func openNewProviderEditor() {
    editingProfileId = nil
    let first = ApiProviderConfigHelpers.quickPresets[0]
    editorLabel = first.label
    editorEndpoint = first.endpoint
    editorModel = first.model
    editorProtocol = first.apiProtocol
    editorApiKey = ""
    editorCredentialRef = ""
    editorAuthOptional = false
    editorAvailableModels = []
    showProviderEditor = true
  }

  func openEditProviderEditor(_ profile: ApiProviderProfileDetail) {
    editingProfileId = profile.id
    editorLabel = profile.label
    editorEndpoint = profile.endpoint
    editorModel = profile.model
    editorProtocol = ApiProviderConfigHelpers.canonicalProtocol(profile.apiProtocol)
    editorApiKey = ""
    editorCredentialRef = profile.credentialRef ?? ""
    editorAuthOptional = profile.authOptional
    editorAvailableModels = profile.availableModels
    showProviderEditor = true
  }

  func resetProviderEditor() {
    showProviderEditor = false
    editingProfileId = nil
    editorApiKey = ""
    editorCredentialRef = ""
    editorAuthOptional = false
    editorAvailableModels = []
  }

  func fetchModelsForEditor() {
    let trimmedEndpoint = editorEndpoint.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedEndpoint.isEmpty else { return }
    fetchingEditorModels = true
    modelStatusNotice = nil
    let proto = editorProtocol
    let key = editorAuthOptional ? nil : editorApiKey.trimmingCharacters(in: .whitespacesAndNewlines)
    let credRef =
      editorAuthOptional ? nil : editorCredentialRef.trimmingCharacters(in: .whitespacesAndNewlines)
    let authOptional = editorAuthOptional
    Task {
      do {
        let fetched = try await model.fetchProviderModels(
          endpoint: trimmedEndpoint,
          apiProtocol: proto,
          credentialRef: credRef,
          apiKey: key,
          authOptional: authOptional
        )
        editorAvailableModels = fetched
        if editorModel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
          let first = fetched.first
        {
          editorModel = first
        }
        modelStatusNotice = (
          fetched.isEmpty
            ? L10n.t("settings.models.fetchModelsEmpty")
            : L10n.t("settings.models.fetchModelsSuccess", fetched.count),
          fetched.isEmpty
        )
      } catch {
        modelStatusNotice = (L10n.t("settings.models.fetchModelsFailed", error.localizedDescription), true)
      }
      fetchingEditorModels = false
    }
  }

  func submitProviderEditor(setAsDefault: Bool) {
    savingProvider = true
    modelStatusNotice = nil
    let targetEditId = editingProfileId
    let label = editorLabel
    let endpoint = editorEndpoint
    let modelName = editorModel
    let proto = editorProtocol
    let key = editorAuthOptional ? "" : editorApiKey.trimmingCharacters(in: .whitespacesAndNewlines)
    let credRef =
      editorAuthOptional ? "" : editorCredentialRef.trimmingCharacters(in: .whitespacesAndNewlines)
    let authOptional = editorAuthOptional
    let fetchedModels = editorAvailableModels
    Task {
      let result = await model.saveApiProviderProfile(
        editingProfileId: targetEditId,
        label: label,
        endpoint: endpoint,
        model: modelName,
        apiProtocol: proto,
        apiKey: key.isEmpty ? nil : key,
        existingCredentialRef: credRef.isEmpty ? nil : credRef,
        authOptional: authOptional,
        availableModels: fetchedModels.isEmpty ? nil : fetchedModels,
        setAsDefault: setAsDefault
      )
      savingProvider = false
      if let saved = result.profile {
        modelStatusNotice = (
          setAsDefault
            ? L10n.t("botProviderSetup.savedAndEnabled", saved.label, saved.model)
            : L10n.t("settings.models.providerSaved", saved.label),
          false
        )
        resetProviderEditor()
      } else {
        modelStatusNotice = (result.error ?? L10n.t("botSystemCard.saveModelConfigFailed"), true)
      }
    }
  }
}
