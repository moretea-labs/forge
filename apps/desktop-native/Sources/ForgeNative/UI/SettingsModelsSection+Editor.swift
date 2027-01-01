import SwiftUI

struct SettingsProviderEditorState {
  var isPresented = false
  var sessionToken = UUID()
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
  var fetchGeneration = 0
  var saving = false
}

extension SettingsModelsSection {
  @ViewBuilder
  func providerEditorCard(
    editor: Binding<SettingsProviderEditorState>,
    onNotice: @escaping ((text: String, isError: Bool)?) -> Void
  ) -> some View {
    let trimmedEndpoint = editor.wrappedValue.endpoint.trimmingCharacters(in: .whitespacesAndNewlines)
    let isEditing = editor.wrappedValue.editingProfileId != nil
    let hasExistingKey = !editor.wrappedValue.credentialRef.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty

    VStack(alignment: .leading, spacing: 10) {
      ApiProviderProfileForm(
        label: editor.label,
        endpoint: editor.endpoint,
        model: editor.model,
        apiProtocol: editor.apiProtocol,
        apiKey: editor.apiKey,
        credentialRef: editor.credentialRef,
        authOptional: editor.authOptional,
        title: isEditing
          ? L10n.t("settings.models.editProviderTitle")
          : L10n.t("settings.models.addProviderTitle"),
        showPresets: !isEditing,
        isEditing: isEditing,
        hasExistingKey: hasExistingKey,
        availableModels: editor.wrappedValue.availableModels,
        fetchingModels: editor.wrappedValue.fetchingModels,
        onFetchModels: { fetchModelsForEditor(editor: editor, onNotice: onNotice) },
        onEndpointOrProtocolChanged: {
          editor.wrappedValue.availableModels = []
          editor.wrappedValue.fetchGeneration += 1
          editor.wrappedValue.fetchingModels = false
        },
        showAuthOptionalToggle: true,
        managedCredentials: settingsStore.managedApiCredentials,
        compact: false
      )
      .id(editor.wrappedValue.sessionToken)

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
    editor.wrappedValue.sessionToken = UUID()
    editor.wrappedValue.editingProfileId = nil
    let first = ApiProviderConfigHelpers.quickPresets[0]
    editor.wrappedValue.label = first.label
    editor.wrappedValue.endpoint = first.endpoint
    editor.wrappedValue.model = first.model
    editor.wrappedValue.apiProtocol = first.apiProtocol
    editor.wrappedValue.apiKey = ""
    editor.wrappedValue.credentialRef = ""
    editor.wrappedValue.authOptional = ApiProviderConfigHelpers.isLocalOrPrivateEndpoint(first.endpoint)
    editor.wrappedValue.availableModels = []
    editor.wrappedValue.fetchingModels = false
    editor.wrappedValue.fetchGeneration += 1
    editor.wrappedValue.isPresented = true
  }

  func openEditProviderEditor(_ profile: ApiProviderProfileDetail, editor: Binding<SettingsProviderEditorState>) {
    editor.wrappedValue.sessionToken = UUID()
    editor.wrappedValue.editingProfileId = profile.id
    editor.wrappedValue.label = profile.label
    editor.wrappedValue.endpoint = profile.endpoint
    editor.wrappedValue.model = profile.model
    editor.wrappedValue.apiProtocol = ApiProviderConfigHelpers.canonicalProtocol(profile.apiProtocol)
    editor.wrappedValue.apiKey = ""
    editor.wrappedValue.credentialRef = profile.credentialRef ?? ""
    editor.wrappedValue.authOptional = profile.authOptional
    editor.wrappedValue.availableModels = profile.availableModels
    editor.wrappedValue.fetchingModels = false
    editor.wrappedValue.fetchGeneration += 1
    editor.wrappedValue.isPresented = true
  }

  func resetProviderEditor(editor: Binding<SettingsProviderEditorState>) {
    editor.wrappedValue.isPresented = false
    editor.wrappedValue.editingProfileId = nil
    editor.wrappedValue.apiKey = ""
    editor.wrappedValue.credentialRef = ""
    editor.wrappedValue.authOptional = false
    editor.wrappedValue.availableModels = []
    editor.wrappedValue.fetchingModels = false
    editor.wrappedValue.fetchGeneration += 1
  }

  func fetchModelsForEditor(
    editor: Binding<SettingsProviderEditorState>,
    onNotice: @escaping ((text: String, isError: Bool)?) -> Void
  ) {
    let trimmedEndpoint = editor.wrappedValue.endpoint.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedEndpoint.isEmpty else { return }
    let generation = editor.wrappedValue.fetchGeneration + 1
    editor.wrappedValue.fetchGeneration = generation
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
        guard editor.wrappedValue.isPresented,
          editor.wrappedValue.fetchGeneration == generation
        else { return }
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
        guard editor.wrappedValue.isPresented,
          editor.wrappedValue.fetchGeneration == generation
        else { return }
        onNotice((
          L10n.t(
            "settings.models.fetchModelsFailed",
            ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
          ),
          true
        ))
      }
      if editor.wrappedValue.fetchGeneration == generation {
        editor.wrappedValue.fetchingModels = false
      }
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
        availableModels: fetchedModels,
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
