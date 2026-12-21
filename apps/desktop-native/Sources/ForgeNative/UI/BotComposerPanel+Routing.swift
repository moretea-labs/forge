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
    VStack(alignment: .leading, spacing: 2) {
      let isAutoSelected = oneOffModelOverride == nil && model.selectedProvider != "codex_chatgpt"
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
      if codexModels.isEmpty {
        routingMenuItem(
          title: "ChatGPT · Codex",
          isSelected: model.selectedProvider == "codex_chatgpt"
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
            isSelected: selected
          ) {
            model.selectThreadProvider("codex_chatgpt")
            oneOffModelOverride = codexModel.id
            showRoutingPopover = false
          }
        }
      }

      if let profiles = model.localApiSettings?.profiles, !profiles.isEmpty {
        ForEach(profiles) { profile in
          let selected =
            oneOffModelOverride == profile.model && model.selectedProvider == profile.providerId
          routingMenuItem(title: profile.label, isSelected: selected) {
            model.selectThreadProvider(profile.providerId)
            oneOffModelOverride = profile.model
            showRoutingPopover = false
          }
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
    .frame(width: 240)
    .forgeGlassOverlay(cornerRadius: 14, material: .popover)
  }

  private func routingMenuItem(
    title: String,
    isSelected: Bool,
    muted: Bool = false,
    action: @escaping () -> Void
  ) -> some View {
    Button(action: action) {
      HStack(spacing: 8) {
        Text(title)
          .font(.system(size: 12, weight: isSelected ? .medium : .regular))
          .foregroundStyle(
            isSelected
              ? theme.ink.primary.color
              : (muted ? theme.ink.secondary.color : theme.ink.primary.color)
          )
          .lineLimit(1)
        Spacer()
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
