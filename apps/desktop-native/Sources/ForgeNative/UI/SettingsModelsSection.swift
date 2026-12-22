import SwiftUI

/// Model routing policy, provider profiles, connectivity tests, and managed API keys (#649 C06).
struct SettingsModelsSection: View {
  let model: NativeWorkspace
  @ObservedObject var settingsStore: SettingsWorkspaceStore
  @ObservedObject private var routingStore: DetaillessRoutingPolicyStore = .shared
  let selectedProviderId: String
  let selectedApiModel: String
  @Environment(\.forgeTheme) var theme

  init(
    model: NativeWorkspace,
    selectedProviderId: String,
    selectedApiModel: String
  ) {
    self.model = model
    self._settingsStore = ObservedObject(wrappedValue: model.settingsStore)
    self.selectedProviderId = selectedProviderId
    self.selectedApiModel = selectedApiModel
  }

  @State private var testingProviderId: String?
  @State private var modelStatusNotice: (text: String, isError: Bool)?
  @State private var providerEditor = SettingsProviderEditorState()
  @State private var fetchingProfileModelsId: String?
  @State private var showAdvancedManagedKeys = false
  @State private var deletingProfileId: String?
  @State private var pendingDeleteProfile: ApiProviderProfileDetail?

  var body: some View {
    let profiles = settingsStore.localApiSettings?.profiles ?? []
    let currentModelId = selectedApiModel.trimmingCharacters(in: .whitespacesAndNewlines)
    let profileModelIds = profiles.flatMap { [$0.model] + $0.availableModels }.filter {
      !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
    let availableModelIds: [String] = {
      var seen = Set<String>()
      var ordered: [String] = []
      for id in ([currentModelId] + profileModelIds) where !id.isEmpty {
        if seen.insert(id).inserted { ordered.append(id) }
      }
      return ordered
    }()
    let effectiveRouting = routingStore.policy.resolveEffectiveSelection(
      availableModelIds: availableModelIds)

    VStack(alignment: .leading, spacing: 26) {
      VStack(alignment: .leading, spacing: 14) {
        Text(L10n.t("settings.models.routingPolicy"))
          .font(.system(size: 13.5, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)

        HStack(spacing: 12) {
          Text(L10n.t("settings.models.mode"))
            .font(.system(size: 12.5))
            .foregroundStyle(theme.ink.secondary.color)
          Spacer()
          ForgeSegmentedControl(
            options: DetaillessRoutingSelectionMode.allCases,
            selection: $routingStore.policy.selectionMode,
            title: { mode in
              switch mode {
              case .auto: return L10n.t("expertise.mode.auto")
              case .preference: return L10n.t("settings.models.preference")
              case .strictPin: return L10n.t("settings.models.locked")
              }
            }
          )
        }

        if routingStore.policy.selectionMode == .auto {
          HStack(spacing: 12) {
            Text(L10n.t("settings.models.objective"))
              .font(.system(size: 12.5))
              .foregroundStyle(theme.ink.secondary.color)
            Spacer()
            ForgeSegmentedControl(
              options: DetaillessAutoOptimizeTarget.allCases,
              selection: $routingStore.policy.optimizeFor,
              title: { target in
                switch target {
                case .balanced: return L10n.t("routing.policy.balanced")
                case .quality: return L10n.t("settings.models.quality")
                case .speed: return L10n.t("settings.models.speed")
                case .cost: return L10n.t("settings.models.cost")
                }
              }
            )
          }
        } else {
          HStack(spacing: 12) {
            Text(L10n.t("settings.models.preferredModel"))
              .font(.system(size: 12.5))
              .foregroundStyle(theme.ink.secondary.color)
            Spacer()
            ForgeFlatMenuTrigger(
              systemName: "cpu",
              helpText: L10n.t("settings.models.selectGlobalPreferred"),
              title: routingStore.policy.preferredModelId ?? L10n.t("expertise.mode.auto")
            ) {
              Button(L10n.t("expertise.mode.auto")) {
                routingStore.policy.preferredModelId = nil
              }
              if !availableModelIds.isEmpty {
                Divider()
                ForEach(availableModelIds, id: \.self) { modelId in
                  Button {
                    routingStore.policy.preferredModelId = modelId
                  } label: {
                    if routingStore.policy.preferredModelId == modelId {
                      Label(modelId, systemImage: "checkmark")
                    } else {
                      Text(modelId)
                    }
                  }
                }
              }
            }
          }

          if routingStore.policy.selectionMode == .preference {
            HStack(spacing: 12) {
              Text(L10n.t("settings.models.fallbackModel"))
                .font(.system(size: 12.5))
                .foregroundStyle(theme.ink.secondary.color)
              Spacer()
              ForgeFlatMenuTrigger(
                systemName: "arrow.triangle.branch",
                helpText: L10n.t("settings.models.degradedFallbackModel"),
                title: routingStore.policy.fallbackModelId ?? L10n.t("expertise.mode.auto")
              ) {
                Button(L10n.t("expertise.mode.auto")) {
                  routingStore.policy.fallbackModelId = nil
                }
                if !availableModelIds.isEmpty {
                  Divider()
                  ForEach(availableModelIds, id: \.self) { modelId in
                    Button {
                      routingStore.policy.fallbackModelId = modelId
                    } label: {
                      if routingStore.policy.fallbackModelId == modelId {
                        Label(modelId, systemImage: "checkmark")
                      } else {
                        Text(modelId)
                      }
                    }
                  }
                }
              }
            }
          }
        }

        HStack(spacing: 8) {
          Text(L10n.t("settings.models.currentlyActive"))
            .font(.system(size: 12.5))
            .foregroundStyle(theme.ink.secondary.color)
          Spacer()
          if let chosen = effectiveRouting.modelId, !chosen.isEmpty {
            ForgeMetaBadge(
              text: displayModelLabel(chosen),
              tone: effectiveRouting.fellBack ? .caution : .positive
            )
          } else if routingStore.policy.selectionMode == .strictPin {
            ForgeMetaBadge(text: L10n.t("settings.models.noMatchingModels"), tone: .critical)
          }
          let precedenceLabel =
            effectiveRouting.precedence == "Auto"
            ? L10n.t("expertise.mode.auto")
            : effectiveRouting.precedence
          Text(precedenceLabel)
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.tertiary.color)
        }
      }

      if let notice = modelStatusNotice {
        HStack(spacing: 8) {
          ForgeIcon(
            systemName: notice.isError ? "exclamationmark.triangle" : "checkmark.circle", size: 11.5
          )
          .foregroundStyle(
            notice.isError ? theme.semantic.decision.color : theme.semantic.delivered.color)
          Text(notice.text)
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.secondary.color)
          Spacer()
          Button(L10n.t("botComposerRouting.close")) { modelStatusNotice = nil }
            .buttonStyle(.forgeGhost)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(
          theme.surfaces.canvasRecessed.color,
          in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
        )
      }

      Rectangle()
        .fill(theme.strokes.hairline.color.opacity(0.6))
        .frame(height: 0.5)

      VStack(alignment: .leading, spacing: 10) {
        HStack(spacing: 10) {
          Text(L10n.t("settings.models.providers"))
            .font(.system(size: 13.5, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          Spacer()
          Button {
            if providerEditor.isPresented && providerEditor.editingProfileId == nil {
              resetProviderEditor(editor: $providerEditor)
            } else {
              openNewProviderEditor(editor: $providerEditor)
            }
          } label: {
            HStack(spacing: 5) {
              ForgeIcon(
                systemName: (providerEditor.isPresented && providerEditor.editingProfileId == nil) ? "xmark" : "plus",
                size: 10.5
              )
              Text(
                (providerEditor.isPresented && providerEditor.editingProfileId == nil)
                  ? L10n.t("settings.models.cancelAddProvider")
                  : L10n.t("settings.models.addProvider")
              )
            }
          }
          .buttonStyle(.forgeSecondary)
        }

        if providerEditor.isPresented {
          providerEditorCard(editor: $providerEditor, onNotice: { modelStatusNotice = $0 })
        }

        ForgeListContainer {
          let isCodexSelected = selectedProviderId == "codex_chatgpt"
          let codexStatus = settingsStore.codexChatgptStatus
          let codexBadge: (text: String, tone: ForgeNeutralTone) = {
            if settingsStore.codexChatgptChecking { return (L10n.t("settings.models.detecting"), .neutral) }
            guard let codexStatus else { return (L10n.t("botProviderSetup.unchecked"), .neutral) }
            if codexStatus.signedIn {
              if let plan = codexStatus.planType, !plan.isEmpty {
                return (plan, .positive)
              }
              return (L10n.t("botProviderSetup.signedIn"), .positive)
            }
            return codexStatus.installed ? (L10n.t("botProviderSetup.signedOut"), .caution) : (L10n.t("botInspectorCapabilities.notInstalled"), .neutral)
          }()
          let codexSubtitle: String = {
            if let email = codexStatus?.email, !email.isEmpty, codexStatus?.signedIn == true {
              return email
            }
            return L10n.t("settings.models.codexSubscriptionQuota")
          }()
          ForgeListRow(showDivider: false, selected: isCodexSelected, verticalPadding: 10) {
            HStack(spacing: 10) {
              VStack(alignment: .leading, spacing: 2) {
                Text("ChatGPT · Codex")
                  .font(.system(size: 13, weight: isCodexSelected ? .semibold : .medium))
                  .foregroundStyle(theme.ink.primary.color)
                  .lineLimit(1)
                Text(codexSubtitle)
                  .font(.system(size: 11))
                  .foregroundStyle(theme.ink.tertiary.color)
                  .lineLimit(1)
              }
              Spacer(minLength: 8)
              ForgeMetaBadge(text: codexBadge.text, tone: codexBadge.tone, showDot: true)
              Button(settingsStore.codexChatgptChecking ? L10n.t("settings.models.checking") : L10n.t("botProviderSetup.check")) {
                Task {
                  if let err = await model.refreshCodexChatgptStatus() {
                    modelStatusNotice = (err, true)
                  } else {
                    modelStatusNotice = nil
                  }
                }
              }
              .buttonStyle(.forgeGhost)
              .disabled(settingsStore.codexChatgptChecking || settingsStore.codexChatgptLoggingIn)

              if codexStatus?.installed == true && codexStatus?.signedIn != true {
                Button(settingsStore.codexChatgptLoggingIn ? L10n.t("settings.models.signingIn") : L10n.t("botProviderSetup.signIn")) {
                  Task {
                    do {
                      try await model.loginCodexChatgpt()
                      if settingsStore.codexChatgptStatus?.signedIn == true {
                        modelStatusNotice = (L10n.t("settings.models.codexSignedInReady"), false)
                      } else {
                        modelStatusNotice = (L10n.t("settings.models.loginStatusUnconfirmed"), true)
                      }
                    } catch {
                      modelStatusNotice = (L10n.t("botSystemCard.loginFailed", "\(error.localizedDescription)"), true)
                    }
                  }
                }
                .buttonStyle(.forgePrimary)
                .disabled(settingsStore.codexChatgptLoggingIn || settingsStore.codexChatgptChecking)
              }

              if codexStatus?.signedIn == true {
                Button(testingProviderId == "codex_chatgpt" ? L10n.t("settings.models.testing") : L10n.t("settings.models.test")) {
                  testingProviderId = "codex_chatgpt"
                  Task {
                    do {
                      try await model.testCodexChatgpt()
                      modelStatusNotice = (L10n.t("settings.models.codexProbePassed"), false)
                    } catch {
                      modelStatusNotice = (L10n.t("settings.models.testFailed", "\(error.localizedDescription)"), true)
                    }
                    testingProviderId = nil
                  }
                }
                .buttonStyle(.forgeGhost)
                .disabled(testingProviderId != nil)
              }

              let isCodexDefault = settingsStore.localApiSettings?.defaultProvider == "codex_chatgpt"
              if isCodexDefault {
                ForgeMetaBadge(text: L10n.t("settings.models.defaultBadge"), tone: .accent)
              } else {
                Button(L10n.t("settings.models.setAsDefault")) {
                  Task {
                    let ok = await model.selectDefaultProvider("codex_chatgpt")
                    if !ok, let err = model.error { modelStatusNotice = (err, true) }
                  }
                }
                .buttonStyle(.forgeSecondary)
              }
            }
          }
        }
        if profiles.isEmpty {
          ForgeInlineEmptyNotice(L10n.t("settings.models.noLocalProviders"))
        } else {
          ForgeListContainer {
            ForEach(Array(profiles.enumerated()), id: \.element.id) { idx, profile in
              let isSelected = selectedProviderId == profile.providerId
              let isDefault = settingsStore.localApiSettings?.defaultProvider == profile.providerId
              ForgeListRow(
                showDivider: idx < profiles.count - 1, selected: isSelected || isDefault, verticalPadding: 10
              ) {
                HStack(spacing: 10) {
                  VStack(alignment: .leading, spacing: 2) {
                    Text(profile.label)
                      .font(.system(size: 12.5, weight: (isSelected || isDefault) ? .semibold : .medium))
                      .foregroundStyle(theme.ink.primary.color)
                    HStack(spacing: 6) {
                      Text(profile.model)
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundStyle(theme.ink.tertiary.color)
                        .lineLimit(1)
                        .truncationMode(.middle)
                      if profile.availableModels.count > 1 {
                        Text(L10n.t("settings.models.modelsCountBadge", profile.availableModels.count))
                          .font(.system(size: 10))
                          .foregroundStyle(theme.ink.tertiary.color)
                      }
                    }
                  }
                  .help("\(profile.model) · \(profile.apiProtocol) · \(profile.endpoint)")
                  Spacer()
                  ForgeMetaBadge(
                    text: profile.endpointReady ? L10n.t("settings.models.available") : L10n.t("plugin.service.notReady"),
                    tone: profile.endpointReady ? .positive : .neutral,
                    showDot: true
                  )
                  if isDefault {
                    ForgeMetaBadge(text: L10n.t("settings.models.defaultBadge"), tone: .accent)
                  } else if profile.endpointReady {
                    Button(L10n.t("settings.models.setAsDefault")) {
                      Task {
                        let ok = await model.selectDefaultProvider(profile.providerId)
                        if !ok, let err = model.error { modelStatusNotice = (err, true) }
                      }
                    }
                    .buttonStyle(.forgeSecondary)
                  }
                  ForgeFlatMenuTrigger(
                    systemName: "ellipsis",
                    helpText: L10n.t("common.moreActions")
                  ) {
                    Button {
                      fetchingProfileModelsId = profile.providerId
                      Task {
                        do {
                          let fetched = try await model.refreshApiProfileModels(providerId: profile.providerId)
                          modelStatusNotice = (
                            fetched.isEmpty
                              ? L10n.t("settings.models.fetchModelsEmpty")
                              : L10n.t("settings.models.fetchModelsSuccess", fetched.count),
                            fetched.isEmpty
                          )
                        } catch {
                          modelStatusNotice = (L10n.t("settings.models.fetchModelsFailed", error.localizedDescription), true)
                        }
                        fetchingProfileModelsId = nil
                      }
                    } label: {
                      Label(
                        fetchingProfileModelsId == profile.providerId
                          ? L10n.t("settings.models.fetchingModels")
                          : L10n.t("settings.models.fetchModels"),
                        systemImage: "arrow.triangle.2.circlepath"
                      )
                    }
                    .disabled(!profile.endpointReady || fetchingProfileModelsId != nil)

                    Button {
                      testingProviderId = profile.providerId
                      Task {
                        do {
                          try await model.testSavedApiProfile(providerId: profile.providerId)
                          modelStatusNotice = (L10n.t("settings.models.probePassed", "\(profile.label)"), false)
                        } catch {
                          modelStatusNotice = (L10n.t("settings.models.testFailed", "\(error.localizedDescription)"), true)
                        }
                        testingProviderId = nil
                      }
                    } label: {
                      Label(
                        testingProviderId == profile.providerId ? L10n.t("settings.models.testing") : L10n.t("settings.models.test"),
                        systemImage: "play"
                      )
                    }
                    .disabled(!profile.endpointReady || testingProviderId != nil)

                    Button {
                      openEditProviderEditor(profile, editor: $providerEditor)
                    } label: {
                      Label(L10n.t("settings.models.editProvider"), systemImage: "pencil")
                    }
                    .disabled(providerEditor.saving || deletingProfileId != nil)

                    Divider()

                    Button(role: .destructive) {
                      pendingDeleteProfile = profile
                    } label: {
                      Label(
                        deletingProfileId == profile.id ? L10n.t("botActivityStrip.processing") : L10n.t("settings.models.deleteProvider"),
                        systemImage: "trash"
                      )
                    }
                    .disabled(providerEditor.saving || deletingProfileId != nil)
                  }
                }
              }
            }
          }
        }
      }
      .confirmationDialog(
        pendingDeleteProfile.map { L10n.t("settings.models.deleteProvider") + " · " + $0.label } ?? L10n.t("settings.models.deleteProvider"),
        isPresented: Binding(
          get: { pendingDeleteProfile != nil },
          set: { if !$0 { pendingDeleteProfile = nil } }
        ),
        titleVisibility: .visible,
        presenting: pendingDeleteProfile
      ) { target in
        Button(L10n.t("settings.models.deleteProvider"), role: .destructive) {
          let profileId = target.id
          let profileLabel = target.label
          pendingDeleteProfile = nil
          deletingProfileId = profileId
          Task {
            let ok = await model.deleteApiProviderProfile(profileId: profileId)
            if ok {
              if providerEditor.editingProfileId == profileId { resetProviderEditor(editor: $providerEditor) }
              modelStatusNotice = (L10n.t("settings.models.providerDeleted", profileLabel), false)
            } else if let err = model.error {
              modelStatusNotice = (err, true)
            }
            deletingProfileId = nil
          }
        }
        Button(L10n.t("common.cancel"), role: .cancel) {
          pendingDeleteProfile = nil
        }
      }

      VStack(alignment: .leading, spacing: 10) {
        Button {
          withAnimation(.easeInOut(duration: 0.18)) {
            showAdvancedManagedKeys.toggle()
          }
        } label: {
          HStack(spacing: 6) {
            ForgeIcon(
              showAdvancedManagedKeys ? .chevronDown : .chevronRight,
              size: 10
            )
            .foregroundStyle(theme.ink.tertiary.color)
            Text(L10n.t("settings.models.advancedManagedKeys"))
              .font(.system(size: 12, weight: .medium))
              .foregroundStyle(theme.ink.secondary.color)
            Spacer()
            if !settingsStore.managedApiCredentials.isEmpty {
              Text(L10n.t("settings.models.managedKeysCount", settingsStore.managedApiCredentials.count))
                .font(.system(size: 11))
                .foregroundStyle(theme.ink.tertiary.color)
            }
          }
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)

        if showAdvancedManagedKeys {
          SettingsManagedApiKeysSection(model: model, settingsStore: settingsStore)
        }
      }
    }
  }


  private func displayModelLabel(_ raw: String) -> String {
    UsageAnalyticsEngine.displayProviderName(raw)
  }
}
