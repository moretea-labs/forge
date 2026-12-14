import AppKit
import SwiftUI
import UniformTypeIdentifiers

/// Recessed bottom composer stack for `BotWorkspaceView`:
/// project picker trigger, error banner, voice dictation strip, slash-command suggestions,
/// file/image drop zone, model routing & access popover, and send/stop controls.
struct BotComposerPanel: View {
  @ObservedObject var model: NativeWorkspace
  @ObservedObject private var routingStore: DetaillessRoutingPolicyStore = .shared
  @StateObject private var voiceDictation = AgentVoiceDictation()
  @Binding var clientMode: ForgeClientMode
  @Binding var showRoutingPopover: Bool
  @Binding var showProjectPopover: Bool
  let onChooseContextFiles: () -> Void
  let onChooseImages: () -> Void

  @State private var oneOffModelOverride: String?
  @State private var routingTriggerHover = false
  @State private var isDropTargeted = false
  @Environment(\.forgeTheme) private var theme

  private var commandSuggestions: [AgentCommandExtensionItem] {
    NativeWorkspace.commandSuggestions(
      draft: model.draft,
      commands: model.currentAgentCommands
    )
  }

  private var canSend: Bool {
    !model.busy && !voiceDictation.blocksSend && model.selectedProviderReady
      && !model.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  private func submit() {
    guard canSend, let threadId = model.selectedThreadId else { return }
    Task { await model.send(expectedThreadId: threadId) }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      BotProjectPickerPopover(
        model: model,
        showProjectPopover: $showProjectPopover,
        showRoutingPopover: $showRoutingPopover
      )
      .zIndex(20)

      if !model.busy && !model.selectedProviderReady {
        if let loading = model.agentOnboardingState.loadingLabel {
          Text(loading)
            .foregroundStyle(theme.ink.secondary.color)
        } else {
          Button {
            NotificationCenter.default.post(name: .forgeOpenSettingsTab, object: SettingsTab.models)
          } label: {
            Label("连接模型后即可发送", systemImage: "gearshape")
          }
          .buttonStyle(.forgeGhost)
          .accessibilityIdentifier("bot.connectModel")
          .help("打开模型与路由设置，保留当前草稿")
        }
      }

      if let activeError = voiceDictation.error ?? model.error, !activeError.isEmpty {
        composerErrorBanner(activeError)
      }
      if voiceDictation.isStarting || voiceDictation.isRecording {
        voiceRecordingStrip
      }
      if !commandSuggestions.isEmpty {
        commandSuggestionsBar
      }
      composerBar
        .overlay(alignment: .bottomLeading) {
          if showRoutingPopover {
            routingPopoverCard
              .offset(x: 34, y: -48)
              .transition(.opacity.combined(with: .scale(scale: 0.98, anchor: .bottomLeading)))
          }
        }
    }
  }

  private var commandSuggestionsBar: some View {
    VStack(alignment: .leading, spacing: 2) {
      ForEach(commandSuggestions) { cmd in
        Button {
          model.prepareCommand(cmd)
        } label: {
          HStack(spacing: 8) {
            Text(cmd.name)
              .font(.system(size: 12, weight: .medium, design: .monospaced))
              .foregroundStyle(theme.semantic.accent.color)
            if let desc = cmd.description, !desc.isEmpty {
              Text(desc)
                .font(.system(size: 11.5))
                .foregroundStyle(theme.ink.secondary.color)
                .lineLimit(1)
            }
            Spacer()
          }
          .padding(.horizontal, 10)
          .padding(.vertical, 6)
          .forgeHoverFill(cornerRadius: 6)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
      }
    }
    .padding(4)
    .background(
      theme.surfaces.canvasRecessed.color,
      in: RoundedRectangle(cornerRadius: 9, style: .continuous)
    )
  }

  private var composerBar: some View {
    VStack(alignment: .leading, spacing: 8) {
      if !model.pendingContextPaths.isEmpty || !model.pendingImageURLs.isEmpty
        || !model.selectedSkillIds.isEmpty
      {
        ScrollView(.horizontal, showsIndicators: false) {
          HStack(spacing: 6) {
            ForEach(model.pendingImageURLs, id: \.self) { url in
              HStack(spacing: 4) {
                Text(url.lastPathComponent)
                  .font(.system(size: 11))
                  .lineLimit(1)
                Button {
                  model.removePendingImage(url)
                } label: {
                  Image(systemName: "xmark")
                    .font(.system(size: 9, weight: .semibold))
                }
                .buttonStyle(.plain)
              }
              .foregroundStyle(theme.ink.secondary.color)
              .padding(.horizontal, 8)
              .padding(.vertical, 3)
              .background(theme.surfaces.card.color, in: Capsule())
            }
            ForEach(model.pendingContextPaths, id: \.self) { path in
              HStack(spacing: 4) {
                Text(URL(fileURLWithPath: path).lastPathComponent)
                  .font(.system(size: 11))
                  .lineLimit(1)
                Button {
                  model.removePendingContextPath(path)
                } label: {
                  Image(systemName: "xmark")
                    .font(.system(size: 9, weight: .semibold))
                }
                .buttonStyle(.plain)
              }
              .foregroundStyle(theme.ink.secondary.color)
              .padding(.horizontal, 8)
              .padding(.vertical, 3)
              .background(theme.surfaces.card.color, in: Capsule())
            }
            ForEach(model.selectedSkillIds, id: \.self) { skillId in
              HStack(spacing: 4) {
                Text(skillId)
                  .font(.system(size: 11))
                  .lineLimit(1)
                Button {
                  model.toggleSelectedSkill(skillId)
                } label: {
                  Image(systemName: "xmark")
                    .font(.system(size: 9, weight: .semibold))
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

      TextField("输入目标或指令，输入 / 可调用快捷命令，回车发送…", text: $model.draft, axis: .vertical)
        .textFieldStyle(.plain)
        .font(.system(size: 14))
        .foregroundStyle(theme.ink.primary.color)
        .lineLimit(1...8)
        .padding(.top, 2)
        .padding(.bottom, 4)
        .accessibilityIdentifier("agent.composer")
        .onSubmit { submit() }

      HStack(spacing: 6) {
        ForgeFlatMenuTrigger(
          systemName: "plus",
          helpText: "附加文件或图片"
        ) {
          Button("附加工作区文件…") {
            onChooseContextFiles()
          }
          Button("附加图片（最多 4 张）…") {
            onChooseImages()
          }
        }

        Button {
          showRoutingPopover.toggle()
        } label: {
          HStack(spacing: 4) {
            Text(activeRoutingTitle)
              .font(.system(size: 12, weight: .medium))
            Image(systemName: "chevron.down")
              .font(.system(size: 8.5, weight: .semibold))
          }
          .foregroundStyle(
            (routingTriggerHover || showRoutingPopover)
              ? theme.ink.primary.color : theme.ink.secondary.color
          )
          .padding(.horizontal, 8)
          .frame(height: 28)
          .background(
            (routingTriggerHover || showRoutingPopover)
              ? theme.surfaces.controlSecondary.color : .clear,
            in: RoundedRectangle(cornerRadius: 7, style: .continuous)
          )
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { routingTriggerHover = $0 }
        .help("会话设置（路由与权限）")

        ForgeSegmentedControl(
          options: ForgeClientMode.allCases,
          selection: Binding(
            get: { clientMode },
            set: { nextMode in
              withAnimation(.easeOut(duration: 0.16)) {
                clientMode = nextMode
              }
            }
          )
        ) { mode in
          mode.rawValue
        }
        .accessibilityIdentifier("agent.mode.switcher")
        .help("切换 Bot 模式（极简对话）与 Agent 模式（完整工作台，⌘\\）")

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

        if model.busy {
          Button {
            Task { await model.cancel() }
          } label: {
            Image(systemName: "stop.fill")
              .font(.system(size: 10, weight: .semibold))
              .foregroundStyle(theme.semantic.failed.color)
              .frame(width: 28, height: 28)
              .background(theme.semantic.failed.color.opacity(0.14), in: Circle())
          }
          .buttonStyle(.plain)
          .help("停止生成")
          .accessibilityLabel("停止")
          .accessibilityIdentifier("agent.stop")
        } else {
          Button {
            submit()
          } label: {
            Image(systemName: "arrow.up")
              .font(.system(size: 12, weight: .semibold))
              .foregroundStyle(
                canSend ? theme.ink.onAccent.color : theme.ink.tertiary.color
              )
              .frame(width: 28, height: 28)
              .background(
                canSend ? theme.semantic.accent.color : theme.surfaces.controlSecondary.color,
                in: Circle()
              )
          }
          .buttonStyle(.plain)
          .disabled(!canSend)
          .help("发送 (Return)")
          .accessibilityLabel("发送")
          .accessibilityValue(canSend ? "可发送" : "不可发送")
          .accessibilityIdentifier("agent.send")
        }
      }
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 13)
    .background(
      theme.surfaces.input.color,
      in: RoundedRectangle(cornerRadius: 18, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: 18, style: .continuous)
        .strokeBorder(
          isDropTargeted ? theme.semantic.accent.color : theme.strokes.hairline.color.opacity(0.85),
          lineWidth: isDropTargeted ? 1.5 : 0.5
        )
    )
    .shadow(
      color: Color.black.opacity(theme.isDark ? 0.14 : 0.025),
      radius: 8,
      x: 0,
      y: 2
    )
    .overlay(alignment: .topTrailing) {
      if isDropTargeted {
        ForgeMetaBadge(text: "松开以添加图片或文件上下文", tone: .accent)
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
        let url: URL? = {
          if let data = item as? Data {
            return URL(dataRepresentation: data, relativeTo: nil)
          }
          return item as? URL
        }()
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
        model.selectThreadProvider("codex_chatgpt")
        oneOffModelOverride = "codex-chatgpt"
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
        NotificationCenter.default.post(name: .forgeOpenSettingsTab, object: SettingsTab.models)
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
    }
    .padding(6)
    .frame(width: 224)
    .background(
      theme.surfaces.card.color,
      in: RoundedRectangle(cornerRadius: 12, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: 12, style: .continuous)
        .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
    )
    .shadow(
      color: Color.black.opacity(theme.isDark ? 0.28 : 0.07),
      radius: 14,
      x: 0,
      y: 4
    )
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

  private var voiceRecordingStrip: some View {
    HStack(spacing: 10) {
      if voiceDictation.isStarting {
        ProgressView().controlSize(.small)
      } else {
        ForgeStatusDot(status: .waitingDecision)
      }
      VStack(alignment: .leading, spacing: 1) {
        Text(voiceDictation.isStarting ? "正在准备麦克风与语音识别…" : "正在听写")
          .font(.system(size: 11.5, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
          .accessibilityIdentifier("agent.voice.recording")
        if !voiceDictation.transcript.isEmpty {
          Text(voiceDictation.transcript)
            .font(.system(size: 11))
            .foregroundStyle(theme.ink.secondary.color)
            .lineLimit(2)
        } else {
          Text("仅转写到输入框草稿，不会自动发送或调用工具。")
            .font(.system(size: 10.5))
            .foregroundStyle(theme.ink.tertiary.color)
        }
      }
      Spacer()
      Button("完成") {
        finishVoiceDictation()
      }
      .buttonStyle(.forgePrimary)
      .disabled(!voiceDictation.isRecording)
      .accessibilityIdentifier("agent.voice.finish")
      Button("取消") {
        voiceDictation.cancel()
      }
      .buttonStyle(.forgeGhost)
      .accessibilityIdentifier("agent.voice.cancel")
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 8)
    .background(
      theme.surfaces.canvasRecessed.color,
      in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
    )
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

  private func finishVoiceDictation() {
    let captured = voiceDictation.transcript
    voiceDictation.stop()
    model.draft = AgentVoiceDictation.mergedDraft(model.draft, transcript: captured)
  }
}
