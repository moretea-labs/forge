import SwiftUI

extension BotComposerPanel {
  var compactRoutingTitle: String {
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

  var activeRoutingTitle: String {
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
        return L10n.t("botComposerRouting.oneTime", "\(profile.label)")
      }
      return L10n.t("botComposerRouting.oneTime", "\(override)")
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
    case switchModel
  }

  private func composerErrorAction(for message: String) -> ComposerErrorAction? {
    if message == L10n.t("workspace.execution.originalUnconfirmed") {
      return .clearPendingLock
    }
    if message.contains(L10n.t("botComposerRouting.quota"))
      || message.localizedCaseInsensitiveContains("provider")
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
      case .switchModel:
        Button(L10n.t("bot.intent.switchModel.title")) {
          showRoutingPopover = true
        }
        .buttonStyle(.forgeGhost)
      case nil:
        EmptyView()
      }
      Button(L10n.t("botComposerRouting.close")) {
        if voiceDictation.error != nil {
          voiceDictation.cancel()
        }
        model.error = nil
      }
      .buttonStyle(.forgeGhost)
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 5)
  }

  var routingPopoverCard: some View {
    let defaultProviderId = model.localApiSettings?.defaultProvider
    let profiles = model.localApiSettings?.profiles ?? []
    let hasExplicitProfileSelected =
      profiles.contains(where: { $0.providerId == model.selectedProvider })
    return VStack(alignment: .leading, spacing: 2) {
      let isAutoSelected =
        oneOffModelOverride == nil && model.selectedProvider != "codex_chatgpt"
        && !hasExplicitProfileSelected
      routingMenuItem(
        title: "Auto · \(routingStore.policy.optimizeFor.label)",
        isSelected: isAutoSelected
      ) {
        oneOffModelOverride = nil
        if model.selectedProvider == "codex_chatgpt",
          let apiProvider = model.localApiSettings?.defaultApiProfile?.providerId
        {
          model.selectThreadProvider(apiProvider)
        }
        showRoutingPopover = false
      }

      let codexModels = model.codexChatgptStatus?.models ?? []
      let codexIsDefault = defaultProviderId == "codex_chatgpt"
      if codexModels.isEmpty {
        routingMenuItem(
          title: "ChatGPT · Codex",
          isSelected: model.selectedProvider == "codex_chatgpt",
          isDefault: codexIsDefault
        ) {
          oneOffModelOverride = nil
          model.selectThreadProvider("codex_chatgpt")
          showRoutingPopover = false
        }
      } else {
        ForEach(codexModels) { codexModel in
          let selected =
            model.selectedProvider == "codex_chatgpt"
            && (oneOffModelOverride == codexModel.id
              || (oneOffModelOverride == nil && codexModel.isDefault))
          routingMenuItem(
            title: "Codex · \(codexModel.displayName)",
            isSelected: selected,
            isDefault: codexIsDefault && codexModel.isDefault
          ) {
            model.selectThreadProvider("codex_chatgpt")
            oneOffModelOverride = codexModel.id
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
              && (oneOffModelOverride == nil || oneOffModelOverride == profile.model)
            routingMenuItem(
              title: profile.label,
              isSelected: selectedDefaultModel,
              isDefault: isDefault,
              muted: !profile.endpointReady
            ) {
              oneOffModelOverride = nil
              model.selectThreadProvider(profile.providerId)
              showRoutingPopover = false
            }
            let extraModels = profile.availableModels.filter { $0 != profile.model }
            if !extraModels.isEmpty && model.selectedProvider == profile.providerId {
              ScrollView(.vertical, showsIndicators: true) {
                VStack(alignment: .leading, spacing: 2) {
                  ForEach(extraModels, id: \.self) { modelId in
                    let isModelSelected =
                      model.selectedProvider == profile.providerId && oneOffModelOverride == modelId
                    routingMenuItem(
                      title: "· \(modelId)",
                      isSelected: isModelSelected,
                      muted: !profile.endpointReady
                    ) {
                      model.selectThreadProvider(profile.providerId)
                      oneOffModelOverride = modelId
                      showRoutingPopover = false
                    }
                  }
                }
              }
              .frame(height: min(CGFloat(extraModels.count) * 28, 220))
              .padding(.leading, 10)
            }
          }
        }
      }

      if let activeApiProfile = model.localApiSettings?.profile(providerId: model.selectedProvider),
        activeApiProfile.endpointReady
      {
        routingMenuItem(
          title: L10n.t("settings.models.fetchModels"),
          isSelected: false,
          muted: true
        ) {
          let pid = activeApiProfile.providerId
          Task { _ = try? await model.refreshApiProfileModels(providerId: pid) }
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
