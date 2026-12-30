import AppKit
import SwiftUI
import UniformTypeIdentifiers

/// Recessed bottom composer stack for `BotWorkspaceView`:
/// project picker trigger, error banner, voice dictation strip, slash-command suggestions,
/// file/image drop zone, model routing & access popover, and send/stop controls.
struct BotComposerPanel: View {
  let model: NativeWorkspace
  @ObservedObject var composerState: ForgeComposerState
  @ObservedObject private var settingsStore: SettingsWorkspaceStore
  @ObservedObject private var executionRegistry: ExecutionSessionRegistry
  @ObservedObject var routingStore: DetaillessRoutingPolicyStore = .shared
  @StateObject var voiceDictation = AgentVoiceDictation()
  @Binding var clientMode: ForgeClientMode
  @Binding var showRoutingPopover: Bool
  @Binding var showProjectPopover: Bool
  let onChooseContextFiles: () -> Void
  let onChooseImages: () -> Void

  init(
    model: NativeWorkspace,
    clientMode: Binding<ForgeClientMode>,
    showRoutingPopover: Binding<Bool>,
    showProjectPopover: Binding<Bool>,
    onChooseContextFiles: @escaping () -> Void,
    onChooseImages: @escaping () -> Void
  ) {
    self.model = model
    self._composerState = ObservedObject(wrappedValue: model.composerState)
    self._settingsStore = ObservedObject(wrappedValue: model.settingsStore)
    self._executionRegistry = ObservedObject(wrappedValue: model.executionRegistry)
    self._clientMode = clientMode
    self._showRoutingPopover = showRoutingPopover
    self._showProjectPopover = showProjectPopover
    self.onChooseContextFiles = onChooseContextFiles
    self.onChooseImages = onChooseImages
  }

  @State private var oneOffModelOverride: String?
  @State private var routingModelSearchQuery = ""
  @State private var fetchingRoutingModels = false
  @State private var routingFetchNotice: String?
  @State private var routingTriggerHover = false
  @State private var isDropTargeted = false
  @State private var highlightedSlashIndex = 0
  @State private var slashPopupDismissed = false
  @FocusState private var isComposerFocused: Bool
  @Environment(\.forgeTheme) var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private func computeSuggestions() -> ([BotSlashCommandSpec], [AgentCommandExtensionItem]) {
    let text = composerState.text
    guard !slashPopupDismissed, text.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("/")
    else { return ([], []) }
    let builtIn = BotLocalIntentRouter.matchingSlashCommands(for: text).filter {
      clientMode == .bot || $0.command == "/browser"
    }
    let custom = NativeWorkspace.commandSuggestions(
      draft: text, commands: model.currentAgentCommands)
    return (builtIn, custom)
  }

  var body: some View {
    let (builtInSpecs, customCommands) = computeSuggestions()
    let totalSuggestions = builtInSpecs.count + customCommands.count
    let showsSuggestions = totalSuggestions > 0
    VStack(alignment: .leading, spacing: 6) {
      if clientMode == .agent || showProjectPopover {
        BotProjectPickerPopover(
          projects: model.projects, activeRepoId: model.repoId,
          activeProjectName: model.effectiveActiveProjectName,
          showProjectPopover: $showProjectPopover, showRoutingPopover: $showRoutingPopover,
          showTrigger: clientMode == .agent,
          onOpenProject: { model.openProject($0) },
          onSwitchToAssistant: { model.switchToAssistantMainThread() },
          onRemoveProject: { model.removeProjectFromList($0) },
          onRegisterFolder: registerProjectFolder
        )
        .zIndex(20)
      }
      if let activeError = voiceDictation.error ?? model.error, !activeError.isEmpty {
        composerErrorBanner(activeError)
      }
      if voiceDictation.isStarting || voiceDictation.isRecording {
        VoiceRecordingStrip(
          voiceDictation: voiceDictation, finishVoiceDictation: finishVoiceDictation)
      }
      if showsSuggestions {
        BotComposerSuggestionsBar(
          builtInSpecs: builtInSpecs, customCommands: customCommands,
          highlightedIndex: min(highlightedSlashIndex, max(0, totalSuggestions - 1)),
          onSelectBuiltIn: selectBuiltInCommand,
          onSelectCustom: { cmd in
            slashPopupDismissed = false
            model.prepareCommand(cmd)
          }
        )
      }
      composerBar(builtInSpecs: builtInSpecs, customCommands: customCommands)
        .onChange(of: model.selectedThreadId) { _ in oneOffModelOverride = nil }
        .onChange(of: showRoutingPopover) { isShown in
          if !isShown {
            routingModelSearchQuery = ""
          }
        }
        .onChange(of: composerState.text) { _ in
          highlightedSlashIndex = 0
          slashPopupDismissed = false
        }
        .onChange(of: composerState.focusRequestToken) { _ in
          DispatchQueue.main.async {
            isComposerFocused = true
          }
        }
    }
  }

  private func composerBar(
    builtInSpecs: [BotSlashCommandSpec], customCommands: [AgentCommandExtensionItem]
  ) -> some View {
    let totalSuggestions = builtInSpecs.count + customCommands.count
    let showsSuggestions = totalSuggestions > 0
    let pendingImages = model.pendingImageURLs
    let pendingContexts = model.pendingContextPaths
    let selectedSkills = model.selectedSkillIds
    return VStack(alignment: .leading, spacing: 8) {
      if !pendingContexts.isEmpty || !pendingImages.isEmpty || !selectedSkills.isEmpty {
        ForgeScrollView(.horizontal, showsIndicators: false) {
          HStack(spacing: 6) {
            ForEach(pendingImages, id: \.self) { url in
              HStack(spacing: 4) {
                Text(url.lastPathComponent).font(.system(size: 11)).lineLimit(1)
                Button {
                  model.removePendingImage(url)
                } label: {
                  ForgeIcon(.x, size: 11)
                }
                .buttonStyle(.plain)
              }
              .foregroundStyle(theme.ink.secondary.color).padding(.horizontal, 8).padding(
                .vertical, 3
              )
              .background(theme.surfaces.card.color, in: Capsule())
            }
            ForEach(pendingContexts, id: \.self) { path in
              HStack(spacing: 4) {
                Text(URL(fileURLWithPath: path).lastPathComponent).font(.system(size: 11))
                  .lineLimit(1)
                Button {
                  model.removePendingContextPath(path)
                } label: {
                  ForgeIcon(.x, size: 11)
                }
                .buttonStyle(.plain)
              }
              .foregroundStyle(theme.ink.secondary.color).padding(.horizontal, 8).padding(
                .vertical, 3
              )
              .background(theme.surfaces.card.color, in: Capsule())
            }
            ForEach(selectedSkills, id: \.self) { skillId in
              HStack(spacing: 4) {
                Text(skillId)
                  .font(.system(size: 11))
                  .lineLimit(1)
                Button {
                  model.toggleSelectedSkill(skillId)
                } label: {
                  ForgeIcon(.x, size: 11)
                }
                .buttonStyle(.plain)
              }
              .foregroundStyle(theme.semantic.accent.color)
              .padding(.horizontal, 8)
              .padding(.vertical, 3)
              .background(theme.semantic.accentSoft.color, in: Capsule())
            }
          }
        }
      }

      if let quoted = composerState.quotedDecision {
        HStack(alignment: .center, spacing: 8) {
          RoundedRectangle(cornerRadius: 1.5, style: .continuous)
            .fill(theme.semantic.accent.color)
            .frame(width: 3, height: 28)
          VStack(alignment: .leading, spacing: 1) {
            HStack(spacing: 6) {
              if quoted.isMessageReply {
                Text(L10n.t("bot.message.replyingTo", quoted.title))
                  .font(.system(size: 11, weight: .semibold))
                  .foregroundStyle(theme.semantic.accent.color)
              } else {
                Text(L10n.t("bot.decision.quoteReply"))
                  .font(.system(size: 10.5, weight: .semibold))
                  .foregroundStyle(theme.semantic.accent.color)
                Text(quoted.title)
                  .font(.system(size: 11.5, weight: .medium))
                  .foregroundStyle(theme.ink.primary.color)
                  .lineLimit(1)
              }
              if let projectName = quoted.projectName, !projectName.isEmpty {
                ForgeMetaBadge(text: projectName, tone: .neutral)
              }
            }
            if let summary = quoted.summary, !summary.isEmpty {
              Text(summary)
                .font(.system(size: 10.5))
                .foregroundStyle(theme.ink.tertiary.color)
                .lineLimit(1)
            }
          }
          Spacer(minLength: 4)
          Button {
            composerState.clearQuotedDecision()
          } label: {
            ForgeIcon(.x, size: 11)
              .foregroundStyle(theme.ink.tertiary.color)
              .frame(width: 20, height: 20)
              .forgeHoverFill(cornerRadius: 5)
          }
          .buttonStyle(.plain)
          .accessibilityIdentifier("bot.composer.clearQuotedDecision")
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(
          theme.surfaces.canvasRecessed.color,
          in: RoundedRectangle(cornerRadius: 10, style: .continuous)
        )
        .accessibilityIdentifier("bot.composer.quotedDecisionStrip")
      }

      TextField(
        clientMode == .bot
          ? L10n.t("botComposer.botInputPlaceholder")
          : L10n.t("botComposer.agentInputPlaceholder"),
        text: $composerState.text,
        axis: .vertical
      )
      .textFieldStyle(.plain)
      .font(.system(size: clientMode == .bot ? 14.5 : 14))
      .foregroundStyle(theme.ink.primary.color)
      .lineLimit(1...8)
      .padding(.top, clientMode == .bot ? 3 : 2)
      .padding(.bottom, clientMode == .bot ? 6 : 4)
      .focused($isComposerFocused)
      .accessibilityIdentifier("agent.composer")
      .forgeSlashKeyboardNavigation(
        enabled: showsSuggestions,
        onMoveUp: {
          guard totalSuggestions > 0 else { return }
          highlightedSlashIndex = (highlightedSlashIndex - 1 + totalSuggestions) % totalSuggestions
        },
        onMoveDown: {
          guard totalSuggestions > 0 else { return }
          highlightedSlashIndex = (highlightedSlashIndex + 1) % totalSuggestions
        },
        onTabComplete: {
          applyHighlightedSuggestion(builtInSpecs, customCommands, highlightedSlashIndex: highlightedSlashIndex, execute: false)
        },
        onDismiss: { slashPopupDismissed = true }
      )
      .onSubmit {
        guard !voiceDictation.blocksSend else { return }
        if showsSuggestions, applyHighlightedSuggestion(builtInSpecs, customCommands, highlightedSlashIndex: highlightedSlashIndex, execute: true)
        {
          return
        }
        let trimmed = composerState.text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty || (model.selectedProviderSupportsImages && !pendingImages.isEmpty) else { return }
        let turnOverride = oneOffModelOverride
        if clientMode == .bot {
          Task { await model.sendOrAppendInBot(modelOverride: turnOverride) }
        } else {
          guard !model.busy else { return }
          Task { await model.send(modelOverride: turnOverride) }
        }
      }

      HStack(spacing: 6) {
        ForgeFlatMenuTrigger(
          systemName: "plus",
          helpText: clientMode == .bot
            ? (model.selectedProviderSupportsImages ? L10n.t("botComposer.attachFilesImagesOrWorkspace") : L10n.t("botComposer.attachFilesOrWorkspace"))
            : (model.selectedProviderSupportsImages ? L10n.t("botComposer.attachFilesOrImages") : L10n.t("botComposer.attachWorkspaceFile"))
        ) {
          Button(L10n.t("botComposer.attachWorkspaceFileEllipsis")) {
            onChooseContextFiles()
          }
          if model.selectedProviderSupportsImages {
            Button(L10n.t("botComposer.attachImagesLimit")) {
              onChooseImages()
            }
          }
          if clientMode == .bot {
            Divider()
            Button(L10n.t("botComposer.switchWorkspace")) {
              showRoutingPopover = false
              withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
                showProjectPopover = true
              }
            }
          }
        }

        Button {
          showProjectPopover = false
          withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
            showRoutingPopover.toggle()
          }
        } label: {
          HStack(alignment: .center, spacing: 4) {
            Text(clientMode == .bot ? compactRoutingTitle(oneOffModelOverride: oneOffModelOverride) : activeRoutingTitle(oneOffModelOverride: oneOffModelOverride))
              .font(.system(size: 12, weight: .medium))
              .lineLimit(1)
              .truncationMode(.tail)
            ForgeIcon(.chevronDown, size: ForgeRhythm.chevronSize)
          }
          .foregroundStyle(
            (routingTriggerHover || showRoutingPopover)
              ? theme.ink.primary.color
              : (clientMode == .bot ? theme.ink.tertiary.color : theme.ink.secondary.color)
          )
          .padding(.horizontal, 9)
          .frame(height: 26)
          .background(
            (routingTriggerHover || showRoutingPopover)
              ? theme.surfaces.controlSecondary.color
              : (clientMode == .bot
                ? theme.surfaces.controlSecondary.color.opacity(0.45) : .clear),
            in: Capsule()
          )
          .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .onHover { routingTriggerHover = $0 }
        .animation(reduceMotion ? nil : ForgeTheme.interactiveSpring, value: routingTriggerHover)
        .help(L10n.t("botComposer.routingPermissionsModeTooltip"))
        .accessibilityIdentifier("bot.composer.modelSwitcher")
        .popover(isPresented: $showRoutingPopover, arrowEdge: .top) {
          routingPopoverCard(
            oneOffModelOverride: $oneOffModelOverride,
            routingModelSearchQuery: $routingModelSearchQuery,
            fetchingRoutingModels: $fetchingRoutingModels,
            routingFetchNotice: $routingFetchNotice
          )
        }

        if clientMode == .agent {
          let isFullAccess = model.repositoryAccessMode == "full_access"
          Button {
            let nextMode = isFullAccess ? "request" : "full_access"
            Task { _ = await model.setRepositoryAccessMode(nextMode) }
          } label: {
            HStack(spacing: 4) {
              ForgeIcon(isFullAccess ? .shieldCheck : .lock, size: 11)
              Text(isFullAccess ? L10n.t("settings.bot.fullAccess") : L10n.t("settings.bot.askConfirmation"))
                .font(.system(size: 11.5, weight: .medium))
                .lineLimit(1)
            }
            .foregroundStyle(isFullAccess ? theme.semantic.decision.color : theme.ink.secondary.color)
            .padding(.horizontal, 8)
            .frame(height: 26)
            .background(
              isFullAccess
                ? theme.semantic.decision.color.opacity(0.12)
                : theme.surfaces.controlSecondary.color.opacity(0.5),
              in: Capsule()
            )
            .contentShape(Capsule())
          }
          .buttonStyle(.plain)
          .help(L10n.t("botComposer.togglePermissionModeTooltip"))
          .accessibilityIdentifier("agent.composer.permissionToggle")

          if let branch = model.project?.defaultBranch?.trimmingCharacters(in: .whitespacesAndNewlines),
            !branch.isEmpty
          {
            Text(branch)
              .font(.system(size: 11, weight: .medium, design: .monospaced))
              .foregroundStyle(theme.ink.tertiary.color)
              .lineLimit(1)
              .padding(.horizontal, 7)
              .frame(height: 24)
              .background(theme.surfaces.canvasRecessed.color, in: Capsule())
          }
        }

        Spacer()

        ForgeFlatIconButton(
          systemName: voiceDictation.isRecording ? "mic.fill" : "mic",
          helpText: voiceDictation.isRecording ? L10n.t("botComposer.finishVoiceInput") : L10n.t("botComposer.startVoiceInput"),
          isLoading: voiceDictation.isStarting
        ) {
          toggleVoiceDictation()
        }
        .accessibilityLabel(voiceDictation.isRecording ? L10n.t("botComposer.finishVoiceInput") : L10n.t("botComposer.startVoiceInput"))
        .accessibilityIdentifier("agent.voice.toggle")

        let actionButtonSize: CGFloat = clientMode == .bot ? 30 : 28
        let canSend =
          !voiceDictation.blocksSend
          && (!composerState.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || (model.selectedProviderSupportsImages && !pendingImages.isEmpty))
        let isStreaming = clientMode == .bot ? model.isActiveThreadBusy : model.busy
        if isStreaming {
          Button {
            Task { await model.cancel() }
          } label: {
            ForgeIcon(systemName: "stop.fill", size: 10)
              .foregroundStyle(theme.semantic.failed.color)
              .frame(width: actionButtonSize, height: actionButtonSize)
              .background(theme.semantic.failed.color.opacity(0.14), in: Circle())
          }
          .buttonStyle(.plain)
          .help(L10n.t("botComposer.stopGenerating"))
          .accessibilityLabel(L10n.t("botComposer.stop"))
          .accessibilityIdentifier("agent.stop")
        }
        if !isStreaming || (clientMode == .bot && canSend) {
          Button {
            let turnOverride = oneOffModelOverride
            if clientMode == .bot {
              Task { await model.sendOrAppendInBot(modelOverride: turnOverride) }
            } else {
              Task { await model.send(modelOverride: turnOverride) }
            }
          } label: {
            ForgeIcon(.arrowUp, size: ForgeRhythm.toolbarIconSize)
              .foregroundStyle(
                canSend ? theme.semantic.primaryButtonForeground.color : theme.ink.tertiary.color
              )
              .frame(width: actionButtonSize, height: actionButtonSize)
              .background(
                canSend
                  ? theme.semantic.primaryButtonBackground.color
                  : theme.surfaces.controlSecondary.color,
                in: Circle()
              )
              .scaleEffect(canSend ? 1.0 : 0.94)
              .animation(reduceMotion ? nil : ForgeTheme.interactiveSpring, value: canSend)
          }
          .buttonStyle(.plain)
          .disabled(!canSend)
          .help(clientMode == .bot && isStreaming ? L10n.t("botComposer.queueMessageReturn") : L10n.t("botComposer.sendReturn"))
          .accessibilityLabel(clientMode == .bot && isStreaming ? L10n.t("botComposer.queueMessage") : L10n.t("botComposer.send"))
          .accessibilityValue(canSend ? L10n.t("botComposer.readyToSend") : L10n.t("botComposer.cannotSend"))
          .accessibilityIdentifier("agent.send")
        }
      }
    }
    .padding(.horizontal, 18)
    .padding(.vertical, 14)
    .forgeElevatedSurface(
      cornerRadius: clientMode == .bot ? 22 : 18,
      surfaceColor: theme.surfaces.input.color,
      isFocused: isDropTargeted || isComposerFocused
    )
    .overlay(alignment: .topTrailing) {
      if isDropTargeted {
        ForgeMetaBadge(
          text: model.selectedProviderSupportsImages ? L10n.t("botComposer.dropImageOrFile") : L10n.t("botComposer.dropFile"),
          tone: .accent
        )
        .padding(8)
        .allowsHitTesting(false)
      }
    }
    .onDrop(of: [UTType.fileURL], isTargeted: $isDropTargeted) { providers in
      handleDroppedFileProviders(providers)
    }
  }

  private func handleDroppedFileProviders(_ providers: [NSItemProvider]) -> Bool {
    guard !providers.isEmpty else { return false }
    let imageExts: Set<String> = ["png", "jpg", "jpeg", "webp", "gif", "heic", "tiff"]
    for provider in providers {
      provider.loadItem(forTypeIdentifier: UTType.fileURL.identifier, options: nil) { item, _ in
        let url: URL? =
          (item as? Data).flatMap { URL(dataRepresentation: $0, relativeTo: nil) } ?? (item as? URL)
        guard let url else { return }
        DispatchQueue.main.async {
          if model.selectedProviderSupportsImages && imageExts.contains(url.pathExtension.lowercased()) {
            model.addPendingImages([url])
          } else {
            model.addPendingContextFiles([url])
          }
        }
      }
    }
    return true
  }


  private func registerProjectFolder(_ path: String) {
    Task { _ = await model.registerProject(path: path, openConversation: true) }
  }

  private func selectBuiltInCommand(_ spec: BotSlashCommandSpec) {
    composerState.text = spec.command
    slashPopupDismissed = false
    Task { await model.sendOrAppendInBot() }
  }
}
