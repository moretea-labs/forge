import AppKit
import ForgeExtensionHost
import SwiftUI
import UniformTypeIdentifiers

enum BotInspectorTab: String, CaseIterable, Identifiable {
  case progress = "进度"
  case attachments = "附件"
  case changes = "改动"
  case knowledge = "记忆"
  case capabilities = "能力"
  var id: String { rawValue }
}

enum BotProgressDisplayMode: String, CaseIterable, Identifiable {
  case timeline = "时间轴"
  case tree = "执行树"
  var id: String { rawValue }
}

/// Primary Detailless Bot surface sharing the exact 44pt `ForgePageShell` with all other pages.
/// Open-canvas layout with borderless recessed composer, context file attachments, slash commands,
/// tool-activity disclosure rows, copy feedback, and rich on-demand Inspector.
struct BotWorkspaceView: View {
  @ObservedObject var model: NativeWorkspace
  @ObservedObject private var extensionHost: ForgeExtensionHostCoordinator
  @ObservedObject private var routingStore: DetaillessRoutingPolicyStore = .shared
  @StateObject private var voiceDictation = AgentVoiceDictation()
  @Binding var sidebarCollapsed: Bool
  @Binding var inspectorVisible: Bool
  @State private var inspectorTab: BotInspectorTab = .progress
  @State private var progressDisplayMode: BotProgressDisplayMode = .timeline
  @State private var inlineActivityExpanded = false
  @State private var copiedMessageId: String?
  @State private var oneOffModelOverride: String?
  @State private var isDropTargeted = false
  @Environment(\.forgeTheme) private var theme

  init(
    model: NativeWorkspace,
    sidebarCollapsed: Binding<Bool>,
    inspectorVisible: Binding<Bool>
  ) {
    self._model = ObservedObject(wrappedValue: model)
    self._extensionHost = ObservedObject(wrappedValue: model.extensionHost)
    self._sidebarCollapsed = sidebarCollapsed
    self._inspectorVisible = inspectorVisible
  }

  private var messages: [ChatMessage] {
    model.thread?.messages ?? []
  }

  private var commandSuggestions: [AgentCommandExtensionItem] {
    NativeWorkspace.commandSuggestions(
      draft: model.draft,
      commands: model.currentAgentCommands
    )
  }

  private var statusTone: ForgeNeutralTone {
    if model.busy { return .caution }
    if model.selectedProviderReady { return .positive }
    return .neutral
  }

  private var activeAutopilotItems: [DetaillessActivityItem] {
    DetaillessActivityProjectionEngine.build(
      records: model.records,
      autopilotStatuses: model.planningAutopilotStatuses,
      projectName: model.semanticProject?.displayName ?? model.project?.displayName
    ).filter { $0.actuallyRunning || $0.status == .waitingDecision || $0.status == .blocked }
  }

  var body: some View {
    ForgePageShell(
      title: model.thread?.title.isEmpty == false ? (model.thread?.title ?? "新对话") : "新对话",
      metaBadge: (statusTone, model.agentWorkspaceStatusLabel),
      leadingExtra: {
        if sidebarCollapsed {
          ForgeFlatIconButton(systemName: "sidebar.left", helpText: "展开侧栏 (⌘\\)") {
            sidebarCollapsed = false
          }
        }
      },
      trailing: {
        HStack(spacing: 8) {
          if model.busy || !activeAutopilotItems.isEmpty {
            Button {
              inspectorTab = .progress
              inspectorVisible = true
              loadInspectorData(for: .progress)
            } label: {
              ForgeMetaBadge(
                text: model.busy ? "执行中 · 查看进度" : "\(activeAutopilotItems.count) 项活动",
                tone: model.busy ? .caution : .positive,
                showDot: true
              )
            }
            .buttonStyle(.plain)
            .help("在右侧检查栏查看当前执行进度")
          }

          Menu {
            if !model.projects.isEmpty {
              ForEach(model.projects) { proj in
                Button {
                  model.openProject(proj.repoId)
                } label: {
                  if proj.repoId == model.repoId {
                    Label(proj.displayName, systemImage: "checkmark")
                  } else {
                    Text(proj.displayName)
                  }
                }
              }
              Divider()
            }
            if model.repoId != nil {
              Button("切换到无绑定目录（个人助手模式）") {
                model.repoId = nil
                model.checkoutId = nil
                model.checkoutRoot = nil
                model.checkoutBranch = nil
                model.selectedProjectId = nil
                model.newThread()
              }
              Divider()
            }
            Button("添加本地工作区…") {
              chooseWorkspaceFolder()
            }
            Button("管理已注册工作区") {
              NotificationCenter.default.post(
                name: .forgeNavigateDestination, object: DetaillessDestination.project)
            }
          } label: {
            HStack(spacing: 4) {
              Text(model.semanticProject?.displayName ?? model.project?.displayName ?? "无绑定目录")
                .font(.system(size: 11.5))
              Image(systemName: "chevron.down")
                .font(.system(size: 8.5, weight: .semibold))
            }
            .foregroundStyle(theme.ink.secondary.color)
            .padding(.horizontal, 8)
            .frame(height: 24)
            .background(
              theme.surfaces.canvasRecessed.color,
              in: RoundedRectangle(cornerRadius: 6, style: .continuous))
          }
          .menuStyle(.borderlessButton)
          .fixedSize()
          .help("切换或管理当前对话的工作区上下文")

          ForgeFlatIconButton(
            systemName: inspectorVisible ? "sidebar.right" : "sidebar.trailing",
            helpText: inspectorVisible ? "关闭检查栏 (⌘])" : "打开检查栏 (⌘])"
          ) {
            inspectorVisible.toggle()
            if inspectorVisible { loadInspectorData(for: inspectorTab) }
          }
        }
      }
    ) {
      HStack(spacing: 0) {
        conversationColumn
          .frame(maxWidth: .infinity, maxHeight: .infinity)

        if inspectorVisible {
          Rectangle()
            .fill(theme.strokes.hairline.color)
            .frame(width: 0.5)
          inspectorColumn
            .frame(width: 380)
            .frame(maxHeight: .infinity)
        }
      }
    }
  }

  // MARK: - Conversation Column

  private var conversationColumn: some View {
    VStack(spacing: 0) {
      ScrollViewReader { proxy in
        ScrollView {
          VStack(alignment: .leading, spacing: 18) {
            if model.busy || model.liveActivity != nil || !activeAutopilotItems.isEmpty {
              inlineActivityStrip
            }
            if messages.isEmpty && !model.busy {
              emptyConversationView
            } else {
              ForEach(Array(messages.enumerated()), id: \.offset) { index, message in
                messageRow(message)
                  .id(index)
              }
              if model.busy {
                streamingRow
                  .id("streaming")
              }
            }
          }
          .frame(maxWidth: 740, alignment: .leading)
          .padding(.horizontal, 24)
          .padding(.vertical, 20)
          .frame(maxWidth: .infinity)
        }
        .onChange(of: messages.count) { _ in
          proxy.scrollTo(
            model.busy ? AnyHashable("streaming") : AnyHashable(max(0, messages.count - 1)),
            anchor: .bottom)
        }
      }

      VStack(spacing: 6) {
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
      }
      .frame(maxWidth: 740)
      .padding(.horizontal, 24)
      .padding(.bottom, 16)
      .padding(.top, 6)
      .frame(maxWidth: .infinity)
    }
  }

  private var emptyConversationView: some View {
    VStack(alignment: .leading, spacing: 14) {
      Text("交代目标，Forge 负责拆分与执行")
        .font(.system(size: 18, weight: .semibold))
        .foregroundStyle(theme.ink.primary.color)
      Text("你可以直接提出交付目标、追问当前进度，或让 Forge 编排工作流、子系统与代码改动。")
        .font(.system(size: 12.5))
        .foregroundStyle(theme.ink.secondary.color)

      ForgeListContainer {
        starterPromptRow("梳理当前项目的活跃需求与阻塞项")
        starterPromptRow("检查当前仓库未提交改动并给出风险结论")
        starterPromptRow("汇总今天待我决策的收件箱事项", showDivider: false)
      }
      .padding(.top, 4)
    }
    .padding(.top, 36)
  }

  private func starterPromptRow(_ prompt: String, showDivider: Bool = true) -> some View {
    Button {
      model.draft = prompt
      Task { await model.send() }
    } label: {
      ForgeListRow(showDivider: showDivider, verticalPadding: 8) {
        HStack(spacing: 8) {
          Image(systemName: "arrow.up.right")
            .font(.system(size: 11, weight: .medium))
            .foregroundStyle(theme.ink.tertiary.color)
          Text(prompt)
            .font(.system(size: 12.5))
            .foregroundStyle(theme.ink.primary.color)
          Spacer()
        }
      }
    }
    .buttonStyle(.plain)
  }

  @ViewBuilder
  private func messageRow(_ message: ChatMessage) -> some View {
    if message.role == "user" {
      VStack(alignment: .trailing, spacing: 4) {
        HStack {
          Spacer(minLength: 48)
          VStack(alignment: .trailing, spacing: 5) {
            let imageLabels = (message.attachmentPaths ?? []).map { URL(fileURLWithPath: $0).lastPathComponent }
              + (message.attachmentNames ?? [])
            if !imageLabels.isEmpty || !(message.contextPaths ?? []).isEmpty {
              HStack(spacing: 5) {
                ForEach(Array(imageLabels.enumerated()), id: \.offset) { _, name in
                  ForgeMetaBadge(text: "🖼 \(name)", tone: .neutral)
                }
                ForEach(message.contextPaths ?? [], id: \.self) { p in
                  ForgeMetaBadge(text: URL(fileURLWithPath: p).lastPathComponent, tone: .neutral)
                }
              }
            }
            Text(message.text)
              .font(.system(size: 13))
              .foregroundStyle(theme.ink.primary.color)
              .textSelection(.enabled)
              .padding(.horizontal, 13)
              .padding(.vertical, 9)
              .background(
                theme.surfaces.userBubble.color,
                in: RoundedRectangle(cornerRadius: 12, style: .continuous)
              )
          }
        }
        HStack(spacing: 6) {
          Spacer()
          Button("重新编辑") {
            model.reeditMessage(message)
          }
          .buttonStyle(.forgeGhost)
        }
      }
    } else {
      VStack(alignment: .leading, spacing: 8) {
        BotAssistantMessageBody(
          text: message.text,
          componentResolver: { componentId in
            extensionHost.resolveActiveComponent(id: componentId)
          },
          onReplySelection: { reply in
            model.draft = reply
          }
        )

        if let events = message.activityEvents, !events.isEmpty {
          let toolEvents = events.filter { $0.phase == "tool" }
          if !toolEvents.isEmpty {
            ForgeDisclosureRow(showDivider: false) {
              HStack(spacing: 6) {
                Image(systemName: "wrench.and.screwdriver")
                  .font(.system(size: 10.5))
                  .foregroundStyle(theme.ink.tertiary.color)
                Text("已执行 \(message.toolActivityCount ?? toolEvents.count) 项工具调用")
                  .font(.system(size: 11.5))
                  .foregroundStyle(theme.ink.secondary.color)
                Spacer()
              }
            } detail: {
              ForEach(toolEvents.prefix(15)) { ev in
                HStack(spacing: 8) {
                  Text(ev.label)
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(theme.ink.primary.color)
                  Spacer()
                  Text(ev.status)
                    .font(.system(size: 10.5))
                    .foregroundStyle(
                      ev.status == "completed"
                        ? theme.ink.tertiary.color : theme.semantic.decision.color)
                }
              }
            }
          }
        } else if let count = message.toolActivityCount, count > 0 {
          Text("已执行 \(count) 项工具调用")
            .font(.system(size: 11))
            .foregroundStyle(theme.ink.tertiary.color)
        }

        HStack(spacing: 8) {
          Button(copiedMessageId == message.id ? "✓ 已复制" : "复制") {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(message.text, forType: .string)
            copiedMessageId = message.id
            Task {
              try? await Task.sleep(for: .seconds(1.5))
              if copiedMessageId == message.id { copiedMessageId = nil }
            }
          }
          .buttonStyle(.forgeGhost)

          if message.incomplete == true {
            Button("填入核对指令") {
              model.draft = NativeWorkspace.incompleteTurnContinuationPrompt
            }
            .buttonStyle(.forgeSecondary)
          }

          let metaParts: [String] = [
            message.modelUsed?.isEmpty == false ? message.modelUsed : nil,
            message.providerTiming?.compactLabel,
            message.usage.map { "\($0.totalTokens) tokens" },
          ].compactMap { $0 }
          if !metaParts.isEmpty {
            Text(metaParts.joined(separator: " · "))
              .font(.system(size: 10.5, design: .monospaced))
              .foregroundStyle(theme.ink.tertiary.color)
              .lineLimit(1)
          }
          Spacer()
        }
      }
    }
  }

  private var streamingRow: some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 6) {
        ProgressView().controlSize(.small)
        Text(model.liveActivity?.lastActivity ?? model.liveActivity?.phase ?? "处理中…")
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
      }
      if !model.streamedAnswer.isEmpty {
        BotAssistantMessageBody(
          text: model.streamedAnswer,
          componentResolver: { componentId in
            extensionHost.resolveActiveComponent(id: componentId)
          },
          onReplySelection: { reply in
            model.draft = reply
          }
        )
      }
    }
  }

  // MARK: - Slash Command Suggestions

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

  // MARK: - Quiet Flat Borderless Composer

  private var composerBar: some View {
    VStack(alignment: .leading, spacing: 8) {
      if !model.pendingContextPaths.isEmpty || !model.pendingImageURLs.isEmpty
        || !model.selectedSkillIds.isEmpty
      {
        ScrollView(.horizontal, showsIndicators: false) {
          HStack(spacing: 6) {
            ForEach(model.pendingImageURLs, id: \.self) { url in
              HStack(spacing: 4) {
                Image(systemName: "photo")
                  .font(.system(size: 10))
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
                Image(systemName: "doc.text")
                  .font(.system(size: 10))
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
                Image(systemName: "wand.and.stars")
                  .font(.system(size: 10))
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
        .font(.system(size: 13))
        .foregroundStyle(theme.ink.primary.color)
        .lineLimit(1...6)
        .accessibilityIdentifier("agent.composer")
        .onSubmit {
          guard !model.busy, !voiceDictation.blocksSend else { return }
          let trimmed = model.draft.trimmingCharacters(in: .whitespacesAndNewlines)
          guard !trimmed.isEmpty || !model.pendingImageURLs.isEmpty else { return }
          Task { await model.send() }
        }

      HStack(spacing: 8) {
        ForgeFlatIconButton(
          systemName: "paperclip",
          helpText: "附加当前工作区文件作为上下文"
        ) {
          chooseContextFiles()
        }

        ForgeFlatIconButton(
          systemName: "photo",
          helpText: "附加图片（最多 4 张）"
        ) {
          chooseImages()
        }

        ForgeFlatIconButton(
          systemName: voiceDictation.isRecording ? "mic.fill" : "mic",
          helpText: voiceDictation.isRecording ? "完成语音输入" : "开始语音输入",
          isLoading: voiceDictation.isStarting
        ) {
          toggleVoiceDictation()
        }
        .accessibilityLabel(voiceDictation.isRecording ? "完成语音输入" : "开始语音输入")
        .accessibilityIdentifier("agent.voice.toggle")

        ForgeFlatMenuTrigger(
          systemName: "slider.horizontal.3",
          helpText: "会话设置（智能路由、单次覆盖与权限）",
          title: activeRoutingTitle
        ) {
          Button {
            oneOffModelOverride = nil
            if model.selectedProvider == "codex_chatgpt",
              let apiProvider = model.localApiSettings?.defaultApiProfile?.providerId
            {
              model.selectThreadProvider(apiProvider)
            }
          } label: {
            if oneOffModelOverride == nil && model.selectedProvider != "codex_chatgpt" {
              Label(
                "Auto 智能路由（\(routingStore.policy.selectionMode.label)）", systemImage: "checkmark")
            } else {
              Text("Auto 智能路由（\(routingStore.policy.selectionMode.label)）")
            }
          }
          Divider()
          Button {
            model.selectThreadProvider("codex_chatgpt")
            oneOffModelOverride = "codex-chatgpt"
          } label: {
            if model.selectedProvider == "codex_chatgpt" {
              Label("ChatGPT（Codex 订阅额度）", systemImage: "checkmark")
            } else {
              Text("ChatGPT（Codex 订阅额度）")
            }
          }
          if let profiles = model.localApiSettings?.profiles, !profiles.isEmpty {
            Divider()
            ForEach(profiles) { profile in
              Button {
                model.selectThreadProvider(profile.providerId)
                oneOffModelOverride = profile.model
              } label: {
                if oneOffModelOverride == profile.model
                  && model.selectedProvider == profile.providerId
                {
                  Label("\(profile.label)（单次指定）", systemImage: "checkmark")
                } else {
                  Text(profile.label)
                }
              }
            }
          }
          Divider()
          Button("配置全局路由策略…") {
            NotificationCenter.default.post(name: .forgeOpenSettingsTab, object: SettingsTab.models)
          }
          Divider()
          Button {
            Task { _ = await model.setRepositoryAccessMode("request") }
          } label: {
            if model.repositoryAccessMode == "request" {
              Label("权限：请求确认", systemImage: "checkmark")
            } else {
              Text("权限：请求确认")
            }
          }
          Button {
            Task { _ = await model.setRepositoryAccessMode("full_access") }
          } label: {
            if model.repositoryAccessMode == "full_access" {
              Label("权限：完全访问", systemImage: "checkmark")
            } else {
              Text("权限：完全访问")
            }
          }
        }

        Spacer()

        if model.busy {
          Button("停止") {
            Task { await model.cancel() }
          }
          .buttonStyle(.forgeDestructive)
          .accessibilityIdentifier("agent.stop")
        } else {
          let canSend =
            !voiceDictation.blocksSend
            && (!model.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
              || !model.pendingImageURLs.isEmpty)
          Button("发送") {
            Task { await model.send() }
          }
          .buttonStyle(.forgePrimary)
          .disabled(!canSend)
          .accessibilityValue(canSend ? "可发送" : "不可发送")
          .accessibilityIdentifier("agent.send")
        }
      }
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 11)
    .background(
      theme.surfaces.input.color,
      in: RoundedRectangle(cornerRadius: 12, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: 12, style: .continuous)
        .strokeBorder(
          isDropTargeted ? theme.semantic.accent.color : Color.clear,
          lineWidth: isDropTargeted ? 1.5 : 0
        )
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
      Image(systemName: "exclamationmark.triangle")
        .font(.system(size: 11.5))
        .foregroundStyle(theme.semantic.decision.color)
      Text(message)
        .font(.system(size: 11.5))
        .foregroundStyle(theme.ink.secondary.color)
        .lineLimit(2)
      Spacer()
      Button("关闭") {
        if voiceDictation.error != nil {
          voiceDictation.cancel()
        }
        model.error = nil
      }
      .buttonStyle(.forgeGhost)
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 7)
    .background(
      theme.surfaces.canvasRecessed.color,
      in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
    )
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

  private func chooseContextFiles() {
    let panel = NSOpenPanel()
    panel.canChooseDirectories = false
    panel.canChooseFiles = true
    panel.allowsMultipleSelection = true
    panel.directoryURL = model.checkoutRoot
    panel.prompt = "附加文件"
    if panel.runModal() == .OK {
      model.addPendingContextFiles(panel.urls)
    }
  }

  private func chooseImages() {
    let panel = NSOpenPanel()
    panel.canChooseDirectories = false
    panel.canChooseFiles = true
    panel.allowsMultipleSelection = true
    panel.allowedContentTypes = [.image]
    panel.prompt = "附加图片"
    if panel.runModal() == .OK {
      model.addPendingImages(panel.urls)
    }
  }

  private func chooseWorkspaceFolder() {
    let panel = NSOpenPanel()
    panel.canChooseDirectories = true
    panel.canChooseFiles = false
    panel.allowsMultipleSelection = false
    panel.prompt = "添加工作区"
    if panel.runModal() == .OK, let url = panel.url {
      Task {
        _ = await model.registerProject(path: url.path, openConversation: true)
      }
    }
  }

  // MARK: - Inline Activity Strip

  private var inlineActivityStrip: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 8) {
        if model.busy {
          ProgressView().controlSize(.small)
        } else {
          ForgeStatusDot(status: activeAutopilotItems.first?.status ?? .running)
        }
        Text(
          model.liveActivity?.lastActivity
            ?? model.liveActivity?.phase
            ?? activeAutopilotItems.first?.title
            ?? "后台任务推进中"
        )
        .font(.system(size: 12, weight: .medium))
        .foregroundStyle(theme.ink.primary.color)
        .lineLimit(1)

        if let count = model.liveActivity?.toolActivityCount, count > 0 {
          ForgeMetaBadge(text: "\(count) 步", tone: .neutral)
        } else if let firstTask = activeAutopilotItems.first {
          ForgeMetaBadge(text: firstTask.taskRef, tone: .neutral)
          if activeAutopilotItems.count > 1 {
            ForgeMetaBadge(text: "共 \(activeAutopilotItems.count) 项", tone: .positive)
          }
        }

        Spacer()

        if let firstTask = activeAutopilotItems.first {
          Button("前往活动") {
            NotificationCenter.default.post(name: .forgeOpenActivityItem, object: firstTask.id)
          }
          .buttonStyle(.forgeGhost)
        }

        if let events = model.liveActivity?.events, !events.isEmpty {
          Button(inlineActivityExpanded ? "收起" : "展开") {
            inlineActivityExpanded.toggle()
          }
          .buttonStyle(.forgeGhost)
        }

        Button("检查栏详情 →") {
          inspectorTab = .progress
          inspectorVisible = true
          loadInspectorData(for: .progress)
        }
        .buttonStyle(.forgeGhost)
      }

      if inlineActivityExpanded, let events = model.liveActivity?.events, !events.isEmpty {
        VStack(alignment: .leading, spacing: 4) {
          ForEach(events.suffix(4)) { ev in
            HStack(spacing: 8) {
              Circle()
                .fill(
                  ev.status == "completed"
                    ? theme.semantic.delivered.color
                    : (ev.status == "failed"
                      ? theme.semantic.decision.color : theme.semantic.accent.color)
                )
                .frame(width: 5, height: 5)
              Text(ev.displayTitle)
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(theme.ink.primary.color)
                .lineLimit(1)
              if let duration = ev.durationLabel {
                Text(duration)
                  .font(.system(size: 10.5, design: .monospaced))
                  .foregroundStyle(theme.ink.tertiary.color)
              }
              Spacer()
              Text(ev.statusLabel)
                .font(.system(size: 10.5))
                .foregroundStyle(theme.ink.secondary.color)
            }
          }
        }
        .padding(.top, 2)
      }
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 9)
    .background(
      theme.surfaces.canvasRecessed.color,
      in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
    )
  }

  // MARK: - On-Demand Inspector

  private var inspectorColumn: some View {
    VStack(spacing: 0) {
      HStack(spacing: 8) {
        ForgeInlineTabBar(
          options: BotInspectorTab.allCases,
          selection: $inspectorTab,
          title: { $0.rawValue }
        )
        Spacer()
        ForgeFlatIconButton(systemName: "arrow.clockwise", helpText: "刷新检查栏") {
          loadInspectorData(for: inspectorTab)
        }
        ForgeFlatIconButton(systemName: "xmark", helpText: "关闭检查栏") {
          inspectorVisible = false
        }
      }
      .padding(.horizontal, 12)
      .frame(height: 40)
      .onChange(of: inspectorTab) { next in
        loadInspectorData(for: next)
      }

      Rectangle()
        .fill(theme.strokes.hairline.color)
        .frame(height: 0.5)

      ScrollView {
        VStack(alignment: .leading, spacing: 14) {
          switch inspectorTab {
          case .progress:
            inspectorProgressBody
          case .attachments:
            inspectorAttachmentsBody
          case .changes:
            inspectorChangesBody
          case .knowledge:
            inspectorKnowledgeBody
          case .capabilities:
            inspectorCapabilitiesBody
          }
        }
        .padding(14)
      }
    }
    .background(theme.surfaces.canvasRecessed.color)
  }

  @ViewBuilder
  private var inspectorProgressBody: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack {
        ForgeInlineTabBar(
          options: BotProgressDisplayMode.allCases,
          selection: $progressDisplayMode,
          title: { $0.rawValue }
        )
        Spacer()
        Button("全局活动 →") {
          NotificationCenter.default.post(
            name: .forgeNavigateDestination, object: DetaillessDestination.activity)
        }
        .buttonStyle(.forgeGhost)
      }

      if progressDisplayMode == .tree {
        inspectorProgressTreeView
      } else {
        inspectorProgressTimelineView
      }
    }
  }

  private var latestTurnActivityEvents: [AgentLiveActivityEvent] {
    if let liveEvents = model.liveActivity?.events, !liveEvents.isEmpty {
      return liveEvents
    }
    return messages.last(where: { $0.role == "assistant" && !($0.activityEvents ?? []).isEmpty })?.activityEvents ?? []
  }

  @ViewBuilder
  private var inspectorProgressTimelineView: some View {
    if let live = model.liveActivity {
      ForgeSectionHeader("当前对话执行", count: live.events?.count ?? live.toolActivityCount)
      VStack(alignment: .leading, spacing: 8) {
        HStack(spacing: 6) {
          if model.busy {
            ProgressView().controlSize(.small)
          } else {
            ForgeStatusDot(status: .delivered)
          }
          Text(live.lastActivity ?? live.phase ?? "执行中")
            .font(.system(size: 12, weight: .medium))
            .foregroundStyle(theme.ink.primary.color)
        }
        if let events = live.events, !events.isEmpty {
          ForgeListContainer {
            ForEach(Array(events.suffix(12).enumerated()), id: \.element.id) { idx, ev in
              ForgeListRow(showDivider: idx < min(events.count, 12) - 1, verticalPadding: 7) {
                HStack(alignment: .top, spacing: 8) {
                  Circle()
                    .fill(
                      ev.status == "completed"
                        ? theme.semantic.delivered.color
                        : (ev.status == "failed"
                          ? theme.semantic.decision.color : theme.semantic.accent.color)
                    )
                    .frame(width: 6, height: 6)
                    .padding(.top, 5)
                  VStack(alignment: .leading, spacing: 2) {
                    Text(ev.displayTitle)
                      .font(.system(size: 11.5, weight: .medium))
                      .foregroundStyle(theme.ink.primary.color)
                    if let detail = ev.correlationLabel, !detail.isEmpty {
                      Text(detail)
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundStyle(theme.ink.tertiary.color)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    }
                  }
                  Spacer()
                  VStack(alignment: .trailing, spacing: 2) {
                    Text(ev.statusLabel)
                      .font(.system(size: 10.5))
                      .foregroundStyle(
                        ev.status == "failed"
                          ? theme.semantic.decision.color : theme.ink.secondary.color
                      )
                    if let duration = ev.durationLabel {
                      Text(duration)
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(theme.ink.tertiary.color)
                    }
                  }
                }
              }
            }
          }
        }
      }
    }

    if !activeAutopilotItems.isEmpty {
      ForgeSectionHeader("关联推进项", count: activeAutopilotItems.count)
      ForgeListContainer {
        ForEach(Array(activeAutopilotItems.enumerated()), id: \.element.id) { idx, item in
          ForgeListRow(showDivider: idx < activeAutopilotItems.count - 1, verticalPadding: 7) {
            HStack(alignment: .top, spacing: 8) {
              ForgeStatusDot(status: item.status)
                .padding(.top, 4)
              VStack(alignment: .leading, spacing: 2) {
                Text(item.title)
                  .font(.system(size: 12, weight: .medium))
                  .foregroundStyle(theme.ink.primary.color)
                Text(item.blocker ?? item.stageSummary)
                  .font(.system(size: 11))
                  .foregroundStyle(
                    item.blocker != nil ? theme.semantic.decision.color : theme.ink.secondary.color
                  )
                  .lineLimit(2)
              }
              Spacer()
              ForgeStatusPill(status: item.status)
            }
          }
        }
      }
    }

    if model.liveActivity == nil && !latestTurnActivityEvents.isEmpty {
      ForgeSectionHeader("上一轮执行记录", count: latestTurnActivityEvents.count)
      ForgeListContainer {
        ForEach(Array(latestTurnActivityEvents.suffix(12).enumerated()), id: \.element.id) { idx, ev in
          ForgeListRow(showDivider: idx < min(latestTurnActivityEvents.count, 12) - 1, verticalPadding: 7) {
            HStack(alignment: .top, spacing: 8) {
              Circle()
                .fill(
                  ev.status == "completed"
                    ? theme.semantic.delivered.color
                    : (ev.status == "failed" ? theme.semantic.decision.color : theme.semantic.accent.color)
                )
                .frame(width: 6, height: 6)
                .padding(.top, 5)
              VStack(alignment: .leading, spacing: 2) {
                Text(ev.displayTitle)
                  .font(.system(size: 11.5, weight: .medium))
                  .foregroundStyle(theme.ink.primary.color)
                if let detail = ev.correlationLabel, !detail.isEmpty {
                  Text(detail)
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(theme.ink.tertiary.color)
                    .lineLimit(1)
                    .truncationMode(.middle)
                }
              }
              Spacer()
              VStack(alignment: .trailing, spacing: 2) {
                Text(ev.statusLabel)
                  .font(.system(size: 10.5))
                  .foregroundStyle(ev.status == "failed" ? theme.semantic.decision.color : theme.ink.secondary.color)
                if let duration = ev.durationLabel {
                  Text(duration)
                    .font(.system(size: 10, design: .monospaced))
                    .foregroundStyle(theme.ink.tertiary.color)
                }
              }
            }
          }
        }
      }
    }

    if model.liveActivity == nil && latestTurnActivityEvents.isEmpty && activeAutopilotItems.isEmpty {
      ForgeInlineEmptyNotice("当前对话暂无进行中的活动") {
        Button("刷新") { Task { await model.refreshPlanningAutopilotStatuses() } }
          .buttonStyle(.forgeGhost)
      }
    }
  }

  @ViewBuilder
  private var inspectorProgressTreeView: some View {
    let liveEvents = latestTurnActivityEvents
    if liveEvents.isEmpty && activeAutopilotItems.isEmpty {
      ForgeInlineEmptyNotice("暂无可展示的执行树节点")
    } else {
      VStack(spacing: 8) {
        progressTreeNode(
          title: model.thread?.title.isEmpty == false ? (model.thread?.title ?? "当前会话") : "当前会话",
          subtitle: model.busy ? "实时执行中" : "已就绪",
          tone: model.busy ? .caution : .accent
        )
        if !liveEvents.isEmpty {
          Rectangle()
            .fill(theme.strokes.hairline.color)
            .frame(width: 1, height: 10)
          VStack(spacing: 6) {
            ForEach(liveEvents.suffix(6)) { ev in
              progressTreeNode(
                title: ev.displayTitle,
                subtitle: [ev.statusLabel, ev.durationLabel].compactMap { $0 }.joined(
                  separator: " · "),
                tone: ev.status == "failed"
                  ? .caution : (ev.status == "completed" ? .positive : .neutral)
              )
            }
          }
        }
        if !activeAutopilotItems.isEmpty {
          Rectangle()
            .fill(theme.strokes.hairline.color)
            .frame(width: 1, height: 10)
          ForEach(activeAutopilotItems.prefix(4)) { item in
            progressTreeNode(
              title: item.title,
              subtitle: item.blocker ?? item.stageSummary,
              tone: item.blocker != nil ? .caution : .positive
            )
          }
        }
      }
      .padding(10)
      .background(
        theme.surfaces.canvasOpaque.color,
        in: RoundedRectangle(cornerRadius: 8, style: .continuous)
      )
    }
  }

  private func progressTreeNode(title: String, subtitle: String, tone: ForgeNeutralTone)
    -> some View
  {
    VStack(alignment: .leading, spacing: 2) {
      HStack(spacing: 6) {
        Text(title)
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(theme.ink.primary.color)
          .lineLimit(1)
        Spacer()
        ForgeMetaBadge(text: subtitle, tone: tone)
      }
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 7)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(
      theme.surfaces.canvasRecessed.color,
      in: RoundedRectangle(cornerRadius: 6, style: .continuous)
    )
  }

  @ViewBuilder
  private var inspectorAttachmentsBody: some View {
    let sentPaths = Array(
      NSOrderedSet(array: messages.compactMap(\.contextPaths).flatMap { $0 })
        .compactMap { $0 as? String }
    )
    VStack(alignment: .leading, spacing: 12) {
      HStack {
        ForgeSectionHeader("待发送图片", count: model.pendingImageURLs.count)
        Spacer()
        Button("添加图片") {
          chooseImages()
        }
        .buttonStyle(.forgeGhost)
      }

      if model.pendingImageURLs.isEmpty {
        ForgeInlineEmptyNotice("暂无待发送图片")
      } else {
        ForgeListContainer {
          ForEach(Array(model.pendingImageURLs.enumerated()), id: \.offset) { idx, url in
            ForgeListRow(showDivider: idx < model.pendingImageURLs.count - 1, verticalPadding: 7) {
              HStack(spacing: 8) {
                Image(systemName: "photo")
                  .font(.system(size: 11))
                  .foregroundStyle(theme.ink.secondary.color)
                Text(url.lastPathComponent)
                  .font(.system(size: 12, weight: .medium))
                  .foregroundStyle(theme.ink.primary.color)
                  .lineLimit(1)
                Spacer()
                Button("移除") {
                  model.removePendingImage(url)
                }
                .buttonStyle(.forgeGhost)
              }
            }
          }
        }
      }

      HStack {
        ForgeSectionHeader("待发送文件", count: model.pendingContextPaths.count)
        Spacer()
        Button("添加文件") {
          chooseContextFiles()
        }
        .buttonStyle(.forgeGhost)
      }

      if model.pendingContextPaths.isEmpty {
        ForgeInlineEmptyNotice("暂无待发送文件")
      } else {
        ForgeListContainer {
          ForEach(Array(model.pendingContextPaths.enumerated()), id: \.offset) { idx, path in
            ForgeListRow(showDivider: idx < model.pendingContextPaths.count - 1, verticalPadding: 7)
            {
              HStack(spacing: 8) {
                Image(systemName: "doc.text")
                  .font(.system(size: 11))
                  .foregroundStyle(theme.ink.secondary.color)
                VStack(alignment: .leading, spacing: 1) {
                  Text(URL(fileURLWithPath: path).lastPathComponent)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(theme.ink.primary.color)
                    .lineLimit(1)
                  Text(path)
                    .font(.system(size: 10, design: .monospaced))
                    .foregroundStyle(theme.ink.tertiary.color)
                    .lineLimit(1)
                    .truncationMode(.middle)
                }
                Spacer()
                Button("移除") {
                  model.removePendingContextPath(path)
                }
                .buttonStyle(.forgeGhost)
              }
            }
          }
        }
      }

      if !sentPaths.isEmpty {
        ForgeSectionHeader("本对话已引用文件", count: sentPaths.count)
        ForgeListContainer {
          ForEach(Array(sentPaths.enumerated()), id: \.offset) { idx, path in
            ForgeListRow(showDivider: idx < sentPaths.count - 1, verticalPadding: 7) {
              VStack(alignment: .leading, spacing: 1) {
                Text(URL(fileURLWithPath: path).lastPathComponent)
                  .font(.system(size: 12, weight: .medium))
                  .foregroundStyle(theme.ink.primary.color)
                  .lineLimit(1)
                Text(path)
                  .font(.system(size: 10, design: .monospaced))
                  .foregroundStyle(theme.ink.tertiary.color)
                  .lineLimit(1)
                  .truncationMode(.middle)
              }
            }
          }
        }
      }
    }
  }

  @ViewBuilder
  private var inspectorChangesBody: some View {
    let changedPaths =
      (model.agentChanges?.nameOnly ?? []) + (model.agentChanges?.untrackedFiles ?? [])
    if model.changesLoading {
      ForgeInlineEmptyNotice("正在读取工作区改动…")
    } else if !changedPaths.isEmpty {
      if let branch = model.agentChanges?.branch, !branch.isEmpty {
        ForgeMetaBadge(text: "分支 · \(branch)", tone: .neutral)
      }
      ForgeSectionHeader("变更文件", count: changedPaths.count)
      ForgeListContainer {
        ForEach(Array(changedPaths.enumerated()), id: \.offset) { idx, path in
          ForgeListRow(showDivider: idx < changedPaths.count - 1, verticalPadding: 7) {
            Text(path)
              .font(.system(size: 11.5, design: .monospaced))
              .foregroundStyle(theme.ink.primary.color)
              .lineLimit(1)
              .truncationMode(.middle)
          }
        }
      }
      if let patch = model.agentChanges?.patch, !patch.isEmpty {
        ForgeDisclosureRow(showDivider: false) {
          Text("查看 Patch 预览")
            .font(.system(size: 11.5, weight: .medium))
            .foregroundStyle(theme.ink.secondary.color)
        } detail: {
          let lines = String(patch.prefix(3500)).components(separatedBy: .newlines)
          ScrollView(.horizontal, showsIndicators: false) {
            VStack(alignment: .leading, spacing: 1) {
              ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                Text(line.isEmpty ? " " : line)
                  .font(.system(size: 10.5, design: .monospaced))
                  .foregroundStyle(diffLineColor(line))
                  .textSelection(.enabled)
              }
            }
          }
        }
      }
    } else {
      ForgeInlineEmptyNotice("当前工作区没有未提交改动") {
        Button("刷新") { Task { await model.refreshAgentChanges() } }
          .buttonStyle(.forgeGhost)
      }
    }
  }

  private func diffLineColor(_ line: String) -> Color {
    if line.hasPrefix("+") && !line.hasPrefix("+++") {
      return theme.semantic.delivered.color
    }
    if line.hasPrefix("-") && !line.hasPrefix("---") {
      return theme.semantic.decision.color
    }
    if line.hasPrefix("@@") {
      return theme.semantic.accent.color
    }
    return theme.ink.secondary.color
  }

  @ViewBuilder
  private var inspectorKnowledgeBody: some View {
    let items = model.knowledgeResult?.items.map(\.memory) ?? []
    if model.knowledgeLoading {
      ForgeInlineEmptyNotice("正在检索记忆…")
    } else if items.isEmpty {
      ForgeInlineEmptyNotice("暂无关联记忆") {
        Button("检索") {
          model.page = .knowledge
          Task { await model.searchKnowledge() }
        }
        .buttonStyle(.forgeGhost)
      }
    } else {
      ForgeSectionHeader("项目记忆", count: items.count)
      ForgeListContainer {
        ForEach(Array(items.prefix(12).enumerated()), id: \.element.id) { idx, item in
          ForgeListRow(showDivider: idx < min(items.count, 12) - 1, verticalPadding: 7) {
            VStack(alignment: .leading, spacing: 4) {
              Text(item.canonicalText)
                .font(.system(size: 11.5))
                .foregroundStyle(theme.ink.primary.color)
                .lineLimit(3)
              Button("引用到输入框") {
                model.useKnowledgeInCurrentConversation(item)
              }
              .buttonStyle(.forgeGhost)
            }
          }
        }
      }
    }
  }

  @ViewBuilder
  private var inspectorCapabilitiesBody: some View {
    VStack(alignment: .leading, spacing: 14) {
      if let surface = model.toolSurface {
        VStack(alignment: .leading, spacing: 4) {
          ForgeSectionHeader("工具面")
          HStack(spacing: 6) {
            ForgeMetaBadge(text: "\(surface.exposedToolCount) 工具", tone: .positive)
            ForgeMetaBadge(text: "\(surface.capabilityCount) 能力", tone: .neutral)
            Text("v\(surface.version)")
              .font(.system(size: 10.5, design: .monospaced))
              .foregroundStyle(theme.ink.tertiary.color)
          }
        }
      }

      if let skills = model.agentExtensions?.skills, !skills.isEmpty {
        ForgeSectionHeader("Skills（最多启用 4 项）", count: skills.count)
        ForgeListContainer {
          ForEach(Array(skills.prefix(12).enumerated()), id: \.element.id) { idx, skill in
            let isSelected = model.selectedSkillIds.contains(skill.id)
            Button {
              model.toggleSelectedSkill(skill.id)
            } label: {
              ForgeListRow(
                showDivider: idx < min(skills.count, 12) - 1, selected: isSelected,
                verticalPadding: 7
              ) {
                HStack(spacing: 8) {
                  Image(systemName: isSelected ? "checkmark.circle.fill" : "circle")
                    .font(.system(size: 11.5))
                    .foregroundStyle(
                      isSelected ? theme.semantic.accent.color : theme.ink.tertiary.color)
                  VStack(alignment: .leading, spacing: 2) {
                    Text(skill.name)
                      .font(.system(size: 12, weight: isSelected ? .semibold : .regular))
                      .foregroundStyle(theme.ink.primary.color)
                    if let desc = skill.description, !desc.isEmpty {
                      Text(desc)
                        .font(.system(size: 10.5))
                        .foregroundStyle(theme.ink.tertiary.color)
                        .lineLimit(1)
                    }
                  }
                  Spacer()
                }
              }
            }
            .buttonStyle(.plain)
          }
        }
      }

      if !model.currentAgentCommands.isEmpty {
        ForgeSectionHeader("快捷命令", count: model.currentAgentCommands.count)
        ForgeListContainer {
          ForEach(Array(model.currentAgentCommands.prefix(8).enumerated()), id: \.element.id) {
            idx, cmd in
            Button {
              model.prepareCommand(cmd)
            } label: {
              ForgeListRow(
                showDivider: idx < min(model.currentAgentCommands.count, 8) - 1, verticalPadding: 6
              ) {
                HStack {
                  Text(cmd.name)
                    .font(.system(size: 11.5, design: .monospaced))
                    .foregroundStyle(theme.semantic.accent.color)
                  Spacer()
                  Text("填入")
                    .font(.system(size: 10.5))
                    .foregroundStyle(theme.ink.tertiary.color)
                }
              }
            }
            .buttonStyle(.plain)
          }
        }
      }

      let components = extensionHost.entries.filter { $0.kind == .component }
      if !components.isEmpty {
        ForgeSectionHeader("组件库（Components）", count: components.count)
        ForgeListContainer {
          ForEach(Array(components.prefix(8).enumerated()), id: \.element.id) { idx, entry in
            Button {
              NotificationCenter.default.post(
                name: .forgeOpenExtensionsTab, object: ExtensionsHubTab.components)
            } label: {
              ForgeListRow(showDivider: idx < min(components.count, 8) - 1, verticalPadding: 6) {
                HStack(spacing: 8) {
                  Image(systemName: "square.grid.2x2")
                    .font(.system(size: 11))
                    .foregroundStyle(
                      entry.enabled ? theme.semantic.accent.color : theme.ink.tertiary.color)
                  VStack(alignment: .leading, spacing: 2) {
                    Text(entry.title)
                      .font(.system(size: 12, weight: .medium))
                      .foregroundStyle(theme.ink.primary.color)
                      .lineLimit(1)
                    Text("v\(entry.activeVersion) · \(entry.id)")
                      .font(.system(size: 10.5, design: .monospaced))
                      .foregroundStyle(theme.ink.tertiary.color)
                      .lineLimit(1)
                  }
                  Spacer()
                  ForgeMetaBadge(
                    text: entry.enabled ? "已启用" : "已停用",
                    tone: entry.enabled ? .positive : .neutral
                  )
                }
              }
            }
            .buttonStyle(.plain)
          }
        }
      }

      let subsystems = extensionHost.entries.filter { $0.kind == .subsystem }
      if !subsystems.isEmpty {
        ForgeSectionHeader("内嵌子系统（Subsystems）", count: subsystems.count)
        ForgeListContainer {
          ForEach(Array(subsystems.prefix(8).enumerated()), id: \.element.id) { idx, entry in
            Button {
              if entry.enabled {
                NotificationCenter.default.post(name: .forgeOpenSubsystem, object: entry.id)
              } else {
                NotificationCenter.default.post(
                  name: .forgeOpenExtensionsTab, object: ExtensionsHubTab.subsystems)
              }
            } label: {
              ForgeListRow(showDivider: idx < min(subsystems.count, 8) - 1, verticalPadding: 6) {
                HStack(spacing: 8) {
                  Image(systemName: "square.stack.3d.up")
                    .font(.system(size: 11))
                    .foregroundStyle(
                      entry.enabled ? theme.semantic.accent.color : theme.ink.tertiary.color)
                  VStack(alignment: .leading, spacing: 2) {
                    Text(entry.title)
                      .font(.system(size: 12, weight: .medium))
                      .foregroundStyle(theme.ink.primary.color)
                      .lineLimit(1)
                    Text("v\(entry.activeVersion) · \(entry.id)")
                      .font(.system(size: 10.5, design: .monospaced))
                      .foregroundStyle(theme.ink.tertiary.color)
                      .lineLimit(1)
                  }
                  Spacer()
                  ForgeMetaBadge(
                    text: entry.enabled ? "打开" : "已停用",
                    tone: entry.enabled ? .positive : .neutral
                  )
                }
              }
            }
            .buttonStyle(.plain)
          }
        }
      }

      let items = model.pluginManagement
      if model.pluginManagementLoading {
        ForgeInlineEmptyNotice("正在读取能力状态…")
      } else if !items.isEmpty {
        ForgeSectionHeader("插件能力", count: items.count)
        ForgeListContainer {
          ForEach(Array(items.enumerated()), id: \.element.id) { idx, item in
            ForgeListRow(showDivider: idx < items.count - 1, verticalPadding: 7) {
              HStack {
                VStack(alignment: .leading, spacing: 2) {
                  Text(item.name)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(theme.ink.primary.color)
                  Text("v\(item.version)")
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(theme.ink.tertiary.color)
                }
                Spacer()
                ForgeMetaBadge(
                  text: (item.enabled ?? false) ? "已启用" : "未启用",
                  tone: (item.enabled ?? false) ? .positive : .neutral
                )
              }
            }
          }
        }
      } else if model.agentExtensions == nil && model.toolSurface == nil {
        ForgeInlineEmptyNotice("暂无已加载的能力信息") {
          Button("刷新") { Task { await model.loadAgentCapabilities() } }
            .buttonStyle(.forgeGhost)
        }
      }

      HStack {
        Button("管理插件与授权 →") {
          NotificationCenter.default.post(
            name: .forgeOpenExtensionsTab, object: ExtensionsHubTab.plugins)
        }
        .buttonStyle(.forgeGhost)
        Spacer()
      }
    }
  }

  private func loadInspectorData(for tab: BotInspectorTab) {
    switch tab {
    case .progress:
      Task { await model.refreshPlanningAutopilotStatuses() }
    case .attachments:
      break
    case .changes:
      Task { await model.refreshAgentChanges() }
    case .knowledge:
      model.page = .knowledge
      Task { await model.searchKnowledge() }
    case .capabilities:
      Task {
        await model.loadAgentCapabilities()
        await model.refreshExtensionCatalog()
      }
    }
  }
}

/// Open-canvas rich assistant message renderer supporting Markdown, tables, code blocks,
/// declarative options, Mermaid diagrams, and registered `forge-component` blocks.
private struct BotAssistantMessageBody: View {
  let text: String
  var componentResolver: ((String) -> ForgeComponentManifest?)?
  var onReplySelection: ((String) -> Void)?
  @State private var copiedCodeKey: String?
  @Environment(\.forgeTheme) private var theme

  private var blocks: [AgentMessageBlock] {
    AgentMessageBlock.parse(text)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      ForEach(Array(blocks.enumerated()), id: \.offset) { blockIndex, block in
        blockView(block, blockIndex: blockIndex)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  @ViewBuilder
  private func blockView(_ block: AgentMessageBlock, blockIndex: Int) -> some View {
    switch block {
    case .markdown(let content):
      markdownText(content)
    case .heading(let level, let content):
      Text(content)
        .font(.system(size: level <= 1 ? 16 : (level == 2 ? 14.5 : 13.5), weight: .semibold))
        .foregroundStyle(theme.ink.primary.color)
        .textSelection(.enabled)
        .padding(.top, level <= 2 ? 4 : 2)
    case .list(let items):
      VStack(alignment: .leading, spacing: 4) {
        ForEach(Array(items.enumerated()), id: \.offset) { _, item in
          HStack(alignment: .firstTextBaseline, spacing: 6) {
            if let checked = item.checked {
              Image(systemName: checked ? "checkmark.square.fill" : "square")
                .font(.system(size: 11))
                .foregroundStyle(checked ? theme.semantic.accent.color : theme.ink.tertiary.color)
            } else {
              Text(item.marker)
                .font(.system(size: 12.5))
                .foregroundStyle(theme.ink.tertiary.color)
            }
            markdownText(item.text)
          }
          .padding(.leading, CGFloat(min(item.indent, 4)) * 12)
        }
      }
    case .quote(let content):
      HStack(alignment: .top, spacing: 10) {
        Rectangle()
          .fill(theme.strokes.hairline.color)
          .frame(width: 2)
        markdownText(content)
          .foregroundStyle(theme.ink.secondary.color)
      }
      .padding(.vertical, 2)
    case .table(let headers, let rows):
      ScrollView(.horizontal, showsIndicators: false) {
        VStack(alignment: .leading, spacing: 0) {
          HStack(spacing: 12) {
            ForEach(Array(headers.enumerated()), id: \.offset) { _, header in
              Text(header)
                .font(.system(size: 11.5, weight: .semibold))
                .foregroundStyle(theme.ink.primary.color)
                .frame(minWidth: 84, alignment: .leading)
            }
          }
          .padding(.horizontal, 10)
          .padding(.vertical, 7)
          .background(theme.surfaces.canvasRecessed.color)

          ForEach(Array(rows.enumerated()), id: \.offset) { rowIdx, row in
            Rectangle()
              .fill(theme.strokes.hairline.color)
              .frame(height: 0.5)
            HStack(spacing: 12) {
              ForEach(Array(row.enumerated()), id: \.offset) { _, cell in
                Text(cell)
                  .font(.system(size: 12))
                  .foregroundStyle(theme.ink.secondary.color)
                  .textSelection(.enabled)
                  .frame(minWidth: 84, alignment: .leading)
              }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(
              rowIdx % 2 == 1 ? theme.surfaces.canvasRecessed.color.opacity(0.45) : Color.clear)
          }
        }
        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
      }
    case .divider:
      Rectangle()
        .fill(theme.strokes.hairline.color)
        .frame(height: 0.5)
        .padding(.vertical, 2)
    case .image(let label, let urlText):
      if let url = validatedRemoteImageURL(urlText) {
        AsyncImage(url: url) { phase in
          switch phase {
          case .success(let image):
            image
              .resizable()
              .scaledToFit()
              .frame(maxHeight: 280)
              .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
          default:
            Text(label.isEmpty ? urlText : label)
              .font(.system(size: 11.5))
              .foregroundStyle(theme.ink.tertiary.color)
          }
        }
      }
    case .choices(let prompt, let options):
      VStack(alignment: .leading, spacing: 8) {
        if !prompt.isEmpty {
          Text(prompt)
            .font(.system(size: 12.5, weight: .medium))
            .foregroundStyle(theme.ink.primary.color)
        }
        HStack(spacing: 8) {
          ForEach(Array(options.enumerated()), id: \.offset) { _, option in
            Button(option.label) {
              onReplySelection?(option.value)
            }
            .buttonStyle(.forgeSecondary)
          }
        }
      }
    case .mermaid(let diagram):
      ForgeMermaidBlockView(
        diagram: diagram,
        onPinToLibrary: onReplySelection.map { reply in
          { source in
            reply("请将以下 Mermaid 图表保存为组件库中的可复用组件，后续同类汇总固定使用该样式：\n```mermaid\n\(source)\n```")
          }
        }
      )
    case .forgeComponent(let payload):
      ForgeComponentHostBlockView(
        payload: payload,
        manifest: componentResolver?(payload.componentId),
        onAskAgentRestyle: onReplySelection.map { reply in
          { componentId in
            reply("请调整组件 `\(componentId)` 的样式或布局配置，并递增组件版本（保持现有数据字段兼容）：")
          }
        }
      )
    case .code(let language, let code):
      let codeKey = "\(blockIndex):\(code.hashValue)"
      VStack(alignment: .leading, spacing: 6) {
        HStack {
          Text(language?.isEmpty == false ? (language ?? "code") : "code")
            .font(.system(size: 10.5, weight: .medium, design: .monospaced))
            .foregroundStyle(theme.ink.tertiary.color)
          Spacer()
          Button(copiedCodeKey == codeKey ? "✓ 已复制" : "复制代码") {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(code, forType: .string)
            copiedCodeKey = codeKey
            Task {
              try? await Task.sleep(for: .seconds(1.5))
              if copiedCodeKey == codeKey { copiedCodeKey = nil }
            }
          }
          .buttonStyle(.forgeGhost)
        }
        ScrollView(.horizontal, showsIndicators: false) {
          Text(code)
            .font(.system(size: 12, design: .monospaced))
            .foregroundStyle(theme.ink.primary.color)
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
      }
      .padding(10)
      .background(
        theme.surfaces.canvasRecessed.color,
        in: RoundedRectangle(cornerRadius: 8, style: .continuous)
      )
    }
  }

  @ViewBuilder
  private func markdownText(_ source: String) -> some View {
    if let attributed = try? AttributedString(
      markdown: source,
      options: AttributedString.MarkdownParsingOptions(
        interpretedSyntax: .inlineOnlyPreservingWhitespace)
    ) {
      Text(attributed)
        .font(.system(size: 13))
        .foregroundStyle(theme.ink.primary.color)
        .lineSpacing(3.5)
        .textSelection(.enabled)
        .frame(maxWidth: .infinity, alignment: .leading)
    } else {
      Text(source)
        .font(.system(size: 13))
        .foregroundStyle(theme.ink.primary.color)
        .lineSpacing(3.5)
        .textSelection(.enabled)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
  }
}
