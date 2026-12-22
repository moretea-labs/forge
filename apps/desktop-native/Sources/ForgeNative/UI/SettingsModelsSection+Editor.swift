import SwiftUI

struct SettingsProviderEditorState {
  var isPresented = false
  var editingProfileId: String?
  var label = ""
  var endpoint = ""
  var model = ""
  var apiProtocol = "openai"
  var apiKey = ""
  var credentialRef = ""
  var authOptional = false
  var availableModels: [String] = []
  var fetchingModels = false
  var saving = false
}

extension SettingsModelsSection {
  @ViewBuilder
  func providerEditorCard(
    editor: Binding<SettingsProviderEditorState>,
    onNotice: @escaping ((text: String, isError: Bool)?) -> Void
  ) -> some View {
    let trimmedEndpoint = editor.wrappedValue.endpoint.trimmingCharacters(in: .whitespacesAndNewlines)
    let isLocalOrPrivate = ApiProviderConfigHelpers.isLocalOrPrivateEndpoint(trimmedEndpoint)
    let originKey = ApiProviderConfigHelpers.endpointOriginKey(trimmedEndpoint)
    let matchingCreds = settingsStore.managedApiCredentials.filter { cred in
      if trimmedEndpoint.isEmpty { return true }
      if let originKey, let credOrigin = ApiProviderConfigHelpers.endpointOriginKey(cred.endpoint) {
        return originKey == credOrigin
      }
      return cred.endpoint == trimmedEndpoint
    }
    let isEditing = editor.wrappedValue.editingProfileId != nil
    let hasExistingKey = !editor.wrappedValue.credentialRef.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty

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
                editor.wrappedValue.label = preset.label
                editor.wrappedValue.endpoint = preset.endpoint
                editor.wrappedValue.model = preset.model
                editor.wrappedValue.apiProtocol = preset.apiProtocol
                editor.wrappedValue.credentialRef = ""
                editor.wrappedValue.authOptional = ApiProviderConfigHelpers.isLocalOrPrivateEndpoint(preset.endpoint)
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
        TextField(L10n.t("botProviderSetup.namePlaceholder"), text: editor.label)
          .textFieldStyle(.plain)
          .font(.system(size: 12))
          .padding(.horizontal, 10)
          .frame(height: 30)
          .background(
            theme.surfaces.input.color,
            in: RoundedRectangle(cornerRadius: 7, style: .continuous))

        TextField(L10n.t("botProviderSetup.modelPlaceholder"), text: editor.model)
          .textFieldStyle(.plain)
          .font(.system(size: 12, design: .monospaced))
          .padding(.horizontal, 10)
          .frame(height: 30)
          .background(
            theme.surfaces.input.color,
            in: RoundedRectangle(cornerRadius: 7, style: .continuous))

        if !editor.wrappedValue.availableModels.isEmpty {
          ForgeFlatMenuTrigger(
            systemName: "list.bullet",
            helpText: L10n.t("settings.models.chooseFetchedModel"),
            title: L10n.t("settings.models.modelsCountBadge", editor.wrappedValue.availableModels.count)
          ) {
            ForEach(editor.wrappedValue.availableModels, id: \.self) { modelId in
              Button {
                editor.wrappedValue.model = modelId
              } label: {
                if editor.wrappedValue.model == modelId {
                  Label(modelId, systemImage: "checkmark")
                } else {
                  Text(modelId)
                }
              }
            }
          }
        }

        Button(
          editor.wrappedValue.fetchingModels
            ? L10n.t("settings.models.fetchingModels")
            : L10n.t("settings.models.fetchModels")
        ) {
          fetchModelsForEditor(editor: editor, onNotice: onNotice)
        }
        .buttonStyle(.forgeSecondary)
        .disabled(editor.wrappedValue.fetchingModels || trimmedEndpoint.isEmpty)
      }

      TextField(L10n.t("botProviderSetup.endpointUrlPlaceholder"), text: editor.endpoint)
        .textFieldStyle(.plain)
        .font(.system(size: 12, design: .monospaced))
        .padding(.horizontal, 10)
        .frame(height: 30)
        .background(
          theme.surfaces.input.color,
          in: RoundedRectangle(cornerRadius: 7, style: .continuous))

      if !isLocalOrPrivate {
        Toggle(L10n.t("settings.models.authOptionalToggle"), isOn: editor.authOptional)
          .toggleStyle(.switch)
          .controlSize(.mini)
          .font(.system(size: 11.5))
          .foregroundStyle(theme.ink.secondary.color)

        if !editor.wrappedValue.authOptional {
          SecureField(
            isEditing && hasExistingKey
              ? L10n.t("settings.models.apiKeyKeepExistingPlaceholder")
              : L10n.t("settings.models.apiKeyPlaceholder"),
            text: editor.apiKey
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
            let selected = editor.wrappedValue.apiProtocol == proto.id
            Button(proto.title) {
              editor.wrappedValue.apiProtocol = proto.id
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
          && editor.wrappedValue.apiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
          && !editor.wrappedValue.authOptional
        {
          ForgeFlatMenuTrigger(
            systemName: "key",
            helpText: L10n.t("botProviderSetup.selectManagedApiKey"),
            title: matchingCreds.first(where: { $0.credentialRef == editor.wrappedValue.credentialRef })?.label
              ?? L10n.t("settings.models.reuseManagedKey")
          ) {
            Button(L10n.t("botProviderSetup.noBindingLocalOnly")) { editor.wrappedValue.credentialRef = "" }
            Divider()
            ForEach(matchingCreds, id: \.credentialRef) { cred in
              Button(cred.label) { editor.wrappedValue.credentialRef = cred.credentialRef }
            }
          }
        }
      }

      if editor.wrappedValue.apiProtocol == "anthropic" {
        HStack(spacing: 6) {
          ForgeIcon(.info, size: 11)
            .foregroundStyle(theme.ink.tertiary.color)
          Text(L10n.t("settings.models.anthropicAutopilotNotice"))
            .font(.system(size: 11))
            .foregroundStyle(theme.ink.tertiary.color)
        }
      }

      HStack(spacing: 8) {
        Button(editor.wrappedValue.saving ? L10n.t("botProviderSetup.saving") : L10n.t("botProviderSetup.saveAndEnable")) {
          submitProviderEditor(setAsDefault: true, editor: editor, onNotice: onNotice)
        }
        .buttonStyle(.forgePrimary)
        .disabled(
          editor.wrappedValue.saving || trimmedEndpoint.isEmpty
            || editor.wrappedValue.model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

        Button(L10n.t("settings.models.saveOnly")) {
          submitProviderEditor(setAsDefault: false, editor: editor, onNotice: onNotice)
        }
        .buttonStyle(.forgeSecondary)
        .disabled(
          editor.wrappedValue.saving || trimmedEndpoint.isEmpty
            || editor.wrappedValue.model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

        Button(L10n.t("settings.models.cancelAddProvider")) {
          resetProviderEditor(editor: editor)
        }
        .buttonStyle(.forgeGhost)
        .disabled(editor.wrappedValue.saving)

        Spacer()
      }
    }
    .padding(12)
    .background(
      theme.surfaces.canvasRecessed.color,
      in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
    )
  }

  func openNewProviderEditor(editor: Binding<SettingsProviderEditorState>) {
    editor.wrappedValue.editingProfileId = nil
    let first = ApiProviderConfigHelpers.quickPresets[0]
    editor.wrappedValue.label = first.label
    editor.wrappedValue.endpoint = first.endpoint
    editor.wrappedValue.model = first.model
    editor.wrappedValue.apiProtocol = first.apiProtocol
    editor.wrappedValue.apiKey = ""
    editor.wrappedValue.credentialRef = ""
    editor.wrappedValue.authOptional = false
    editor.wrappedValue.availableModels = []
    editor.wrappedValue.isPresented = true
  }

  func openEditProviderEditor(_ profile: ApiProviderProfileDetail, editor: Binding<SettingsProviderEditorState>) {
    editor.wrappedValue.editingProfileId = profile.id
    editor.wrappedValue.label = profile.label
    editor.wrappedValue.endpoint = profile.endpoint
    editor.wrappedValue.model = profile.model
    editor.wrappedValue.apiProtocol = ApiProviderConfigHelpers.canonicalProtocol(profile.apiProtocol)
    editor.wrappedValue.apiKey = ""
    editor.wrappedValue.credentialRef = profile.credentialRef ?? ""
    editor.wrappedValue.authOptional = profile.authOptional
    editor.wrappedValue.availableModels = profile.availableModels
    editor.wrappedValue.isPresented = true
  }

  func resetProviderEditor(editor: Binding<SettingsProviderEditorState>) {
    editor.wrappedValue.isPresented = false
    editor.wrappedValue.editingProfileId = nil
    editor.wrappedValue.apiKey = ""
    editor.wrappedValue.credentialRef = ""
    editor.wrappedValue.authOptional = false
    editor.wrappedValue.availableModels = []
  }

  func fetchModelsForEditor(
    editor: Binding<SettingsProviderEditorState>,
    onNotice: @escaping ((text: String, isError: Bool)?) -> Void
  ) {
    let trimmedEndpoint = editor.wrappedValue.endpoint.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedEndpoint.isEmpty else { return }
    editor.wrappedValue.fetchingModels = true
    onNotice(nil)
    let proto = editor.wrappedValue.apiProtocol
    let key = editor.wrappedValue.authOptional ? nil : editor.wrappedValue.apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
    let credRef =
      editor.wrappedValue.authOptional ? nil : editor.wrappedValue.credentialRef.trimmingCharacters(in: .whitespacesAndNewlines)
    let authOptional = editor.wrappedValue.authOptional
    Task {
      do {
        let fetched = try await model.fetchProviderModels(
          endpoint: trimmedEndpoint,
          apiProtocol: proto,
          credentialRef: credRef,
          apiKey: key,
          authOptional: authOptional
        )
        editor.wrappedValue.availableModels = fetched
        if editor.wrappedValue.model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
          let first = fetched.first
        {
          editor.wrappedValue.model = first
        }
        onNotice((
          fetched.isEmpty
            ? L10n.t("settings.models.fetchModelsEmpty")
            : L10n.t("settings.models.fetchModelsSuccess", fetched.count),
          fetched.isEmpty
        ))
      } catch {
        onNotice((L10n.t("settings.models.fetchModelsFailed", error.localizedDescription), true))
      }
      editor.wrappedValue.fetchingModels = false
    }
  }

  func submitProviderEditor(
    setAsDefault: Bool,
    editor: Binding<SettingsProviderEditorState>,
    onNotice: @escaping ((text: String, isError: Bool)?) -> Void
  ) {
    editor.wrappedValue.saving = true
    onNotice(nil)
    let targetEditId = editor.wrappedValue.editingProfileId
    let label = editor.wrappedValue.label
    let endpoint = editor.wrappedValue.endpoint
    let modelName = editor.wrappedValue.model
    let proto = editor.wrappedValue.apiProtocol
    let key = editor.wrappedValue.authOptional ? "" : editor.wrappedValue.apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
    let credRef =
      editor.wrappedValue.authOptional ? "" : editor.wrappedValue.credentialRef.trimmingCharacters(in: .whitespacesAndNewlines)
    let authOptional = editor.wrappedValue.authOptional
    let fetchedModels = editor.wrappedValue.availableModels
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
      editor.wrappedValue.saving = false
      if let saved = result.profile {
        onNotice((
          setAsDefault
            ? L10n.t("botProviderSetup.savedAndEnabled", saved.label, saved.model)
            : L10n.t("settings.models.providerSaved", saved.label),
          false
        ))
        resetProviderEditor(editor: editor)
      } else {
        onNotice((result.error ?? L10n.t("botSystemCard.saveModelConfigFailed"), true))
      }
    }
  }
}
