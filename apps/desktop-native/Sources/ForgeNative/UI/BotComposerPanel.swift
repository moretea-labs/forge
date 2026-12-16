import AppKit
import SwiftUI
import UniformTypeIdentifiers

/// Recessed bottom composer stack for `BotWorkspaceView`:
/// project picker trigger, error banner, voice dictation strip, slash-command suggestions,
/// file/image drop zone, model routing & access popover, and send/stop controls.
struct BotComposerPanel: View {
  @ObservedObject var model: NativeWorkspace
  @ObservedObject private var composerState: ForgeComposerState
  @ObservedObject private var settingsStore: SettingsWorkspaceStore
  @ObservedObject private var routingStore: DetaillessRoutingPolicyStore = .shared
  @StateObject private var voiceDictation = AgentVoiceDictation()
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
    self._model = ObservedObject(wrappedValue: model)
    self._composerState = ObservedObject(wrappedValue: model.composerState)
    self._settingsStore = ObservedObject(wrappedValue: model.settingsStore)
    self._clientMode = clientMode
    self._showRoutingPopover = showRoutingPopover
    self._showProjectPopover = showProjectPopover
    self.onChooseContextFiles = onChooseContextFiles
    self.onChooseImages = onChooseImages
  }

  @State private var oneOffModelOverride: String?
  @State private var routingTriggerHover = false
  @State private var isDropTargeted = false
  @State private var highlightedSlashIndex = 0
  @State private var slashPopupDismissed = false
  @FocusState private var isComposerFocused: Bool
  @Environment(\.forgeTheme) private var theme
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
          onRegisterFolder: { p in
            Task { _ = await model.registerProject(path: p, openConversation: true) }
          }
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
          onSelectBuiltIn: { spec in
            composerState.text = spec.command
            slashPopupDismissed = false
            Task { await model.sendOrAppendInBot() }
          },
          onSelectCustom: { cmd in
            slashPopupDismissed = false
            model.prepareCommand(cmd)
          }
        )
      }
      composerBar(builtInSpecs: builtInSpecs, customCommands: customCommands)
        .onChange(of: model.selectedThreadId) { _ in oneOffModelOverride = nil }
        .onChange(of: composerState.text) { _ in
          highlightedSlashIndex = 0
          slashPopupDismissed = false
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

      TextField(
        clientMode == .bot
          ? "聊点什么，或输入 / 调出快捷指令…"
          : "输入目标或指令，输入 / 可调用快捷命令，回车发送…",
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
          applyHighlightedSuggestion(builtInSpecs, customCommands, execute: false)
        },
        onDismiss: { slashPopupDismissed = true }
      )
      .onSubmit {
        guard !voiceDictation.blocksSend else { return }
        if showsSuggestions, applyHighlightedSuggestion(builtInSpecs, customCommands, execute: true)
        {
          return
        }
        let trimmed = composerState.text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty || !pendingImages.isEmpty else { return }
        let turnOverride = oneOffModelOverride
        if clientMode == .bot {
          oneOffModelOverride = nil
          Task { await model.sendOrAppendInBot(modelOverride: turnOverride) }
        } else {
          guard !model.busy else { return }
          oneOffModelOverride = nil
          Task { await model.send(modelOverride: turnOverride) }
        }
      }

      HStack(spacing: 6) {
        ForgeFlatMenuTrigger(
          systemName: "plus",
          helpText: clientMode == .bot
            ? (model.selectedProviderSupportsImages ? "附加文件、图片或切换工作区" : "附加文件或切换工作区")
            : (model.selectedProviderSupportsImages ? "附加文件或图片" : "附加工作区文件")
        ) {
          Button("附加工作区文件…") {
            onChooseContextFiles()
          }
          if model.selectedProviderSupportsImages {
            Button("附加图片（最多 4 张）…") {
              onChooseImages()
            }
          }
          if clientMode == .bot {
            Divider()
            Button("切换工作区…") {
              showRoutingPopover = false
              withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
                showProjectPopover = true
              }
            }
          }
        }

        if clientMode == .agent || !model.hasConfiguredModelProvider {
          Button {
            showProjectPopover = false
            withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
              showRoutingPopover.toggle()
            }
          } label: {
            HStack(alignment: .center, spacing: 4) {
              Text(clientMode == .bot ? compactRoutingTitle : activeRoutingTitle)
                .font(.system(size: 12, weight: .medium))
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
          .help("模型路由、权限与模式设置")
          .popover(isPresented: $showRoutingPopover, arrowEdge: .top) {
            routingPopoverCard
          }
        }

        if clientMode == .agent {
          ForgeSegmentedControl(
            options: ForgeClientMode.allCases,
            selection: Binding(
              get: { clientMode },
              set: { nextMode in
                withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
                  clientMode = nextMode
                }
              }
            )
          ) { mode in
            mode.rawValue
          }
          .accessibilityIdentifier("agent.mode.switcher")
          .help("切换 Bot 模式（极简对话）与 Agent 模式（完整工作台，⌘\\）")
        }

        Spacer()

        ForgeFlatIconButton(
          systemName: voiceDictation.isRecording ? "mic.fill" : "mic",
          helpText: voiceDictation.isRecording ? "完成语音输入" : "开始语音输入",
          isLoading: voiceDictation.isStarting
        ) {
          toggleVoiceDictation()
        }
        .accessibilityLabel(voiceDictation.isRecording ? "完成语音输入" : "开始语音输入")
        .accessibilityIdentifier("agent.voice.toggle")

        let actionButtonSize: CGFloat = clientMode == .bot ? 30 : 28
        let canSend =
          !voiceDictation.blocksSend
          && (!composerState.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || !pendingImages.isEmpty)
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
          .help("停止生成")
          .accessibilityLabel("停止")
          .accessibilityIdentifier("agent.stop")
        }
        if !isStreaming || (clientMode == .bot && canSend) {
          Button {
            let turnOverride = oneOffModelOverride
            oneOffModelOverride = nil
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
          .help(clientMode == .bot && isStreaming ? "追加消息 (Return)" : "发送 (Return)")
          .accessibilityLabel(clientMode == .bot && isStreaming ? "追加消息" : "发送")
          .accessibilityValue(canSend ? "可发送" : "不可发送")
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
          text: model.selectedProviderSupportsImages ? "松开以添加图片或文件上下文" : "松开以添加文件上下文",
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
          if imageExts.contains(url.pathExtension.lowercased()) {
            model.addPendingImages([url])
          } else {
            model.addPendingContextFiles([url])
          }
        }
      }
    }
    return true
  }

  private var compactRoutingTitle: String {
    if model.selectedProvider == "codex_chatgpt" || oneOffModelOverride == "codex-chatgpt" {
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

  private var activeRoutingTitle: String {
    if model.selectedProvider == "codex_chatgpt" || oneOffModelOverride == "codex-chatgpt" {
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
        return "单次 · \(profile.label)"
      }
      return "单次 · \(override)"
    }
    switch routingStore.policy.selectionMode {
    case .auto:
      return "Auto · \(routingStore.policy.optimizeFor.label)"
    case .preference:
      if let chosen = resolved.modelId, !chosen.isEmpty {
        return resolved.fellBack ? "降级 · \(chosen)" : "偏好 · \(chosen)"
      }
      return "Auto"
    case .strictPin:
      if let chosen = resolved.modelId, !chosen.isEmpty {
        return "锁定 · \(chosen)"
      }
      return "锁定不可用"
    }
  }

  private func composerErrorBanner(_ message: String) -> some View {
    HStack(spacing: 8) {
      Text(message)
        .font(.system(size: 11.5))
        .foregroundStyle(theme.ink.secondary.color)
        .lineLimit(2)
        .textSelection(.enabled)
      Spacer()
      if message.contains("额度") || message.contains("Provider") || message.contains("API") {
        Button("切换模型") {
          showRoutingPopover = true
        }
        .buttonStyle(.forgeGhost)
      }
      Button("关闭") {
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

  private var routingPopoverCard: some View {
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

      routingMenuItem(
        title: "ChatGPT · Codex",
        isSelected: model.selectedProvider == "codex_chatgpt"
      ) {
        oneOffModelOverride = nil
        model.selectThreadProvider("codex_chatgpt")
        showRoutingPopover = false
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

      routingMenuItem(title: "全局路由策略…", isSelected: false, muted: true) {
        showRoutingPopover = false
        ForgeWindowRouter.shared.openSettings(SettingsTab.models)
      }

      Rectangle()
        .fill(theme.strokes.hairline.color)
        .frame(height: 0.5)
        .padding(.vertical, 4)

      routingMenuItem(
        title: "权限：请求确认",
        isSelected: model.repositoryAccessMode == "request"
      ) {
        showRoutingPopover = false
        Task { _ = await model.setRepositoryAccessMode("request") }
      }

      routingMenuItem(
        title: "权限：完全访问",
        isSelected: model.repositoryAccessMode == "full_access"
      ) {
        showRoutingPopover = false
        Task { _ = await model.setRepositoryAccessMode("full_access") }
      }

      Rectangle()
        .fill(theme.strokes.hairline.color)
        .frame(height: 0.5)
        .padding(.vertical, 4)

      routingMenuItem(
        title: clientMode == .bot ? "切换到 Agent 工作台 (⌘\\)" : "切换到 Bot 极简对话 (⌘\\)",
        isSelected: false,
        muted: true
      ) {
        showRoutingPopover = false
        withAnimation(.spring(response: 0.28, dampingFraction: 0.86)) {
          clientMode = (clientMode == .bot ? .agent : .bot)
        }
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
          Text("当前")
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

  private func toggleVoiceDictation() {
    if voiceDictation.isRecording {
      finishVoiceDictation()
    } else if voiceDictation.isStarting {
      voiceDictation.cancel()
    } else {
      Task { await voiceDictation.start() }
    }
  }

  private func applyHighlightedSuggestion(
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

  private func finishVoiceDictation() {
    let captured = voiceDictation.transcript
    voiceDictation.stop()
    model.draft = AgentVoiceDictation.mergedDraft(model.draft, transcript: captured)
  }
}
