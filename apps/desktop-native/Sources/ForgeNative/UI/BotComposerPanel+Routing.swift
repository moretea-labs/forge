import SwiftUI

extension BotComposerPanel {
  func compactRoutingTitle(oneOffModelOverride: String?) -> String {
    if model.selectedProvider == "codex_chatgpt" || oneOffModelOverride == "codex-chatgpt" {
      if let override = oneOffModelOverride, !override.isEmpty, override != "codex-chatgpt" {
        if let option = model.codexChatgptStatus?.models.first(where: { $0.id == override }) {
          return option.displayName
        }
        return override
      }
      return "Codex"
    }
    let profiles = model.localApiSettings?.profiles ?? []
    if let override = oneOffModelOverride, !override.isEmpty {
      if let profile = profiles.first(where: { $0.model == override }) {
        return profile.label
      }
      return override
    }
    if let activeProfile = model.localApiSettings?.profile(providerId: model.selectedProvider) {
      return activeProfile.label
    }
    switch routingStore.policy.selectionMode {
    case .auto:
      return "Auto"
    case .preference, .strictPin:
      let availableModelIds = profiles.map(\.model).filter { !$0.isEmpty }
      let resolved = routingStore.policy.resolveEffectiveSelection(
        oneOffOverrideModelId: nil,
        availableModelIds: availableModelIds
      )
      return resolved.modelId ?? "Auto"
    }
  }

  func activeRoutingTitle(oneOffModelOverride: String?) -> String {
    if model.selectedProvider == "codex_chatgpt" || oneOffModelOverride == "codex-chatgpt" {
      if let override = oneOffModelOverride, !override.isEmpty, override != "codex-chatgpt" {
        let label = model.codexChatgptStatus?.models.first(where: { $0.id == override })?.displayName ?? override
        return "Codex · \(label)"
      }
      return "ChatGPT · Codex"
    }
    let profiles = model.localApiSettings?.profiles ?? []
    let availableModelIds = profiles.map(\.model).filter { !$0.isEmpty }
    let resolved = routingStore.policy.resolveEffectiveSelection(
      oneOffOverrideModelId: oneOffModelOverride,
      availableModelIds: availableModelIds
    )
    if let override = oneOffModelOverride, !override.isEmpty {
      if let profile = profiles.first(where: { $0.model == override }) {
        return profile.label
      }
      return override
    }
    if let activeProfile = model.localApiSettings?.profile(providerId: model.selectedProvider) {
      return activeProfile.label
    }
    switch routingStore.policy.selectionMode {
    case .auto:
      return "Auto · \(routingStore.policy.optimizeFor.label)"
    case .preference:
      if let chosen = resolved.modelId, !chosen.isEmpty {
        return resolved.fellBack ? L10n.t("botComposerRouting.fallback", "\(chosen)") : L10n.t("botComposerRouting.preferred", "\(chosen)")
      }
      return "Auto"
    case .strictPin:
      if let chosen = resolved.modelId, !chosen.isEmpty {
        return L10n.t("botComposerRouting.locked", "\(chosen)")
      }
      return L10n.t("botComposerRouting.lockUnavailable")
    }
  }

  private enum ComposerErrorAction {
    case clearPendingLock
    case openModelSettings
    case switchModel
    case openPermissionSettings(MacOSPermissionKind)
  }

  private func composerErrorAction(for message: String) -> ComposerErrorAction? {
    if let missingPermission = voiceDictation.missingPermission {
      return .openPermissionSettings(missingPermission)
    }
    if let kind = model.errorKind {
      switch kind {
      case .pendingLockUnconfirmed:
        return .clearPendingLock
      case .billingOrAuth:
        return .openModelSettings
      case .providerOrQuota:
        return .switchModel
      }
    }
    if ModelStabilityRouter.isBillingOrAuthError(message) {
      return .openModelSettings
    }
    if message.localizedCaseInsensitiveContains("provider")
      || message.contains("API")
    {
      return .switchModel
    }
    return nil
  }

  func composerErrorBanner(_ message: String) -> some View {
    HStack(spacing: 8) {
      Text(message)
        .font(.system(size: 11.5))
        .foregroundStyle(theme.ink.secondary.color)
        .lineLimit(2)
        .textSelection(.enabled)
      Spacer()
      switch composerErrorAction(for: message) {
      case .clearPendingLock:
        Button(L10n.t("botComposerRouting.clearPendingLock")) {
          model.clearStalePendingClientTurn()
        }
        .buttonStyle(.forgeGhost)
      case .openModelSettings:
        Button(L10n.t("task.runtime.openModelSettings")) {
          ForgeWindowRouter.shared.openSettings(SettingsTab.models)
        }
        .buttonStyle(.forgeGhost)
      case .switchModel:
        Button(L10n.t("bot.intent.switchModel.title")) {
          showRoutingPopover = true
        }
        .buttonStyle(.forgeGhost)
      case .openPermissionSettings(let permissionKind):
        Button(L10n.t("settings.permissions.macos.openSettings")) { [weak voiceDictation] in
          MacOSPermissionMonitor.shared.registerPendingTaskResume(
            for: [permissionKind],
            label: L10n.t(permissionKind.titleKey)
          ) {
            voiceDictation?.cancel()
          }
          MacOSPermissionMonitor.shared.openSystemSettings(for: permissionKind)
        }
        .buttonStyle(.forgeGhost)
        .accessibilityIdentifier("botComposer.permissions.open.\(permissionKind.settingsPane)")
      case nil:
        EmptyView()
      }
      Button(L10n.t("botComposerRouting.close")) {
        if voiceDictation.error != nil {
          voiceDictation.cancel()
        }
        model.error = nil
        model.errorKind = nil
      }
      .buttonStyle(.forgeGhost)
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 5)
  }

  func routingPopoverCard(
    oneOffModelOverride: Binding<String?>,
    routingModelSearchQuery: Binding<String>,
    fetchingRoutingModels: Binding<Bool>,
    routingFetchNotice: Binding<String?>
  ) -> some View {
    let defaultProviderId = model.localApiSettings?.defaultProvider
    let profiles = model.localApiSettings?.profiles ?? []
    let hasExplicitProfileSelected =
      profiles.contains(where: { $0.providerId == model.selectedProvider })
    return VStack(alignment: .leading, spacing: 2) {
      let isAutoSelected =
        oneOffModelOverride.wrappedValue == nil && model.selectedProvider != "codex_chatgpt"
        && !hasExplicitProfileSelected
      routingMenuItem(
        title: "Auto · \(routingStore.policy.optimizeFor.label)",
        isSelected: isAutoSelected
      ) {
        oneOffModelOverride.wrappedValue = nil
        if model.selectedProvider == "codex_chatgpt",
          let apiProvider = model.localApiSettings?.defaultApiProfile?.providerId
        {
          model.selectThreadProvider(apiProvider)
        }
        showRoutingPopover = false
      }

      let codexModels = model.codexChatgptStatus?.models ?? []
      let codexIsDefault = defaultProviderId == "codex_chatgpt"
      let codexSelected = model.selectedProvider == "codex_chatgpt"
      routingMenuItem(
        title: "ChatGPT · Codex",
        isSelected: codexSelected && (oneOffModelOverride.wrappedValue == nil || codexModels.isEmpty),
        isDefault: codexIsDefault
      ) {
        oneOffModelOverride.wrappedValue = nil
        model.selectThreadProvider("codex_chatgpt")
        showRoutingPopover = false
      }
      if codexSelected && !codexModels.isEmpty {
        VStack(alignment: .leading, spacing: 2) {
          ForEach(codexModels) { codexModel in
            let selected =
              oneOffModelOverride.wrappedValue == codexModel.id
              || (oneOffModelOverride.wrappedValue == nil && codexModel.isDefault)
            routingMenuItem(
              title: "· \(codexModel.displayName)",
              isSelected: selected,
              isDefault: codexIsDefault && codexModel.isDefault
            ) {
              model.selectThreadProvider("codex_chatgpt")
              oneOffModelOverride.wrappedValue = codexModel.id
              showRoutingPopover = false
            }
          }
        }
        .padding(.leading, 10)
      } else {
        ForEach(codexModels) { codexModel in
          let selected =
            model.selectedProvider == "codex_chatgpt"
            && (oneOffModelOverride.wrappedValue == codexModel.id
              || (oneOffModelOverride.wrappedValue == nil && codexModel.isDefault))
          routingMenuItem(
            title: "Codex · \(codexModel.displayName)",
            isSelected: selected,
            isDefault: codexIsDefault && codexModel.isDefault
          ) {
            model.selectThreadProvider("codex_chatgpt")
            oneOffModelOverride.wrappedValue = codexModel.id
            showRoutingPopover = false
          }
        }
      }

      if !profiles.isEmpty {
        VStack(alignment: .leading, spacing: 2) {
          ForEach(profiles) { profile in
            let isDefault = defaultProviderId == profile.providerId
            let selectedDefaultModel =
              model.selectedProvider == profile.providerId
              && (oneOffModelOverride.wrappedValue == nil || oneOffModelOverride.wrappedValue == profile.model)
            routingMenuItem(
              title: profile.label,
              isSelected: selectedDefaultModel,
              isDefault: isDefault,
              muted: !profile.endpointReady
            ) {
              oneOffModelOverride.wrappedValue = nil
              model.selectThreadProvider(profile.providerId)
              showRoutingPopover = false
            }
            let extraModels = profile.availableModels.filter { $0 != profile.model }
            if !extraModels.isEmpty && model.selectedProvider == profile.providerId {
              let query = routingModelSearchQuery.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines)
              let filteredModels =
                query.isEmpty
                ? extraModels
                : extraModels.filter { $0.localizedCaseInsensitiveContains(query) }
              if extraModels.count > 8 {
                HStack(spacing: 5) {
                  ForgeIcon(systemName: "magnifyingglass", size: 10.5)
                    .foregroundStyle(theme.ink.tertiary.color)
                  TextField(
                    L10n.t("botComposerRouting.searchModelsPlaceholder"),
                    text: routingModelSearchQuery
                  )
                  .textFieldStyle(.plain)
                  .font(.system(size: 11.5))
                  .foregroundStyle(theme.ink.primary.color)
                  if !routingModelSearchQuery.wrappedValue.isEmpty {
                    Button {
                      routingModelSearchQuery.wrappedValue = ""
                    } label: {
                      ForgeIcon(.x, size: 10)
                        .foregroundStyle(theme.ink.tertiary.color)
                    }
                    .buttonStyle(.plain)
                  }
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 5)
                .background(
                  theme.surfaces.controlSecondary.color.opacity(0.45),
                  in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                )
                .padding(.leading, 10)
                .padding(.trailing, 4)
                .padding(.vertical, 2)
              }
              if filteredModels.isEmpty {
                Text(L10n.t("botComposerRouting.noMatchingModels"))
                  .font(.system(size: 11))
                  .foregroundStyle(theme.ink.tertiary.color)
                  .padding(.horizontal, 19)
                  .padding(.vertical, 6)
              } else {
                ForgeScrollView(.vertical, showsIndicators: true) {
                  LazyVStack(alignment: .leading, spacing: 2) {
                    ForEach(filteredModels, id: \.self) { modelId in
                      let isModelSelected =
                        model.selectedProvider == profile.providerId && oneOffModelOverride.wrappedValue == modelId
                      routingMenuItem(
                        title: "· \(modelId)",
                        isSelected: isModelSelected,
                        muted: !profile.endpointReady
                      ) {
                        model.selectThreadProvider(profile.providerId)
                        oneOffModelOverride.wrappedValue = modelId
                        routingModelSearchQuery.wrappedValue = ""
                        showRoutingPopover = false
                      }
                    }
                  }
                }
                .frame(height: min(CGFloat(filteredModels.count) * 28, 220))
                .padding(.leading, 10)
              }
            }
          }
        }
      }

      if let activeApiProfile = model.localApiSettings?.profile(providerId: model.selectedProvider),
        activeApiProfile.endpointReady
      {
        Button {
          guard !fetchingRoutingModels.wrappedValue else { return }
          let pid = activeApiProfile.providerId
          fetchingRoutingModels.wrappedValue = true
          routingFetchNotice.wrappedValue = nil
          Task {
            do {
              let fetched = try await model.refreshApiProfileModels(providerId: pid)
              routingFetchNotice.wrappedValue = fetched.isEmpty
                ? L10n.t("settings.models.fetchModelsEmpty")
                : L10n.t("settings.models.fetchModelsSuccess", fetched.count)
            } catch {
              routingFetchNotice.wrappedValue = L10n.t(
                "settings.models.fetchModelsFailed",
                ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
              )
            }
            fetchingRoutingModels.wrappedValue = false
          }
        } label: {
          HStack(spacing: 6) {
            if fetchingRoutingModels.wrappedValue {
              ProgressView().controlSize(.mini)
            }
            Text(
              fetchingRoutingModels.wrappedValue
                ? L10n.t("settings.models.fetchingModels")
                : L10n.t("settings.models.fetchModels")
            )
            .font(.system(size: 12))
            .foregroundStyle(theme.ink.secondary.color)
            Spacer()
          }
          .padding(.horizontal, 9)
          .padding(.vertical, 6)
          .forgeHoverFill(cornerRadius: 7)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(fetchingRoutingModels.wrappedValue)
        if let notice = routingFetchNotice.wrappedValue, !notice.isEmpty {
          Text(notice)
            .font(.system(size: 10.5))
            .foregroundStyle(theme.ink.tertiary.color)
            .lineLimit(2)
            .padding(.horizontal, 9)
            .padding(.bottom, 2)
        }
      }

      if model.matchesProvider(model.selectedProvider),
        model.selectedProvider != defaultProviderId
      {
        Rectangle()
          .fill(theme.strokes.hairline.color)
          .frame(height: 0.5)
          .padding(.vertical, 4)

        routingMenuItem(
          title: L10n.t("botComposerRouting.setCurrentAsDefault"),
          isSelected: false
        ) {
          let target = model.selectedProvider
          showRoutingPopover = false
          Task { _ = await model.selectDefaultProvider(target) }
        }
      }

      Rectangle()
        .fill(theme.strokes.hairline.color)
        .frame(height: 0.5)
        .padding(.vertical, 4)

      routingMenuItem(title: L10n.t("botComposerRouting.globalPolicy"), isSelected: false, muted: true) {
        showRoutingPopover = false
        ForgeWindowRouter.shared.openSettings(SettingsTab.models)
      }

      Rectangle()
        .fill(theme.strokes.hairline.color)
        .frame(height: 0.5)
        .padding(.vertical, 4)

      routingMenuItem(
        title: L10n.t("botComposerRouting.permissionAskConfirm"),
        isSelected: model.repositoryAccessMode == "request"
      ) {
        showRoutingPopover = false
        Task { _ = await model.setRepositoryAccessMode("request") }
      }

      routingMenuItem(
        title: L10n.t("botComposerRouting.permissionFullAccess"),
        isSelected: model.repositoryAccessMode == "full_access"
      ) {
        showRoutingPopover = false
        Task { _ = await model.setRepositoryAccessMode("full_access") }
      }

    }
    .padding(6)
    .frame(width: 260)
    .forgeGlassOverlay(cornerRadius: 14, material: .popover)
  }

  private func routingMenuItem(
    title: String,
    isSelected: Bool,
    isDefault: Bool = false,
    muted: Bool = false,
    action: @escaping () -> Void
  ) -> some View {
    Button(action: action) {
      HStack(spacing: 6) {
        Text(title)
          .font(.system(size: 12, weight: isSelected ? .medium : .regular))
          .foregroundStyle(
            isSelected
              ? theme.ink.primary.color
              : (muted ? theme.ink.secondary.color : theme.ink.primary.color)
          )
          .lineLimit(1)
        Spacer()
        if isDefault {
          Text(L10n.t("botComposerRouting.defaultTag"))
            .font(.system(size: 10, weight: .medium))
            .foregroundStyle(theme.semantic.accent.color)
            .padding(.horizontal, 5)
            .padding(.vertical, 1.5)
            .background(theme.semantic.accentSoft.color, in: Capsule())
        }
        if isSelected {
          Text(L10n.t("common.current"))
            .font(.system(size: 10.5))
            .foregroundStyle(theme.ink.tertiary.color)
        }
      }
      .padding(.horizontal, 9)
      .padding(.vertical, 6)
      .background(
        isSelected ? theme.surfaces.controlSecondary.color.opacity(0.65) : .clear,
        in: RoundedRectangle(cornerRadius: 7, style: .continuous)
      )
      .forgeHoverFill(cornerRadius: 7)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
  }

  func toggleVoiceDictation() {
    if voiceDictation.isRecording {
      finishVoiceDictation()
    } else if voiceDictation.isStarting {
      voiceDictation.cancel()
    } else {
      Task { await voiceDictation.start() }
    }
  }

  func applyHighlightedSuggestion(
    _ builtInSpecs: [BotSlashCommandSpec], _ customCommands: [AgentCommandExtensionItem],
    highlightedSlashIndex: Int,
    execute: Bool
  ) -> Bool {
    let total = builtInSpecs.count + customCommands.count
    guard total > 0 else { return false }
    let idx = min(highlightedSlashIndex, total - 1)
    if idx < builtInSpecs.count {
      let spec = builtInSpecs[idx]
      composerState.text = spec.command
      if execute {
        Task { await model.sendOrAppendInBot() }
      }
      return true
    }
    let customIdx = idx - builtInSpecs.count
    if customIdx >= 0 && customIdx < customCommands.count {
      model.prepareCommand(customCommands[customIdx])
      return true
    }
    return false
  }

  func finishVoiceDictation() {
    let captured = voiceDictation.transcript
    voiceDictation.stop()
    model.draft = AgentVoiceDictation.mergedDraft(model.draft, transcript: captured)
  }
}
