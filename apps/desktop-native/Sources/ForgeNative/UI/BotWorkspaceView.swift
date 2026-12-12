import AppKit
import ForgeExtensionHost
import SwiftUI
import UniformTypeIdentifiers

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
  @Binding var clientMode: ForgeClientMode
  @State private var inspectorTab: BotInspectorTab = .progress
  @State private var inlineActivityExpanded = false
  @State private var copiedMessageId: String?
  @State private var oneOffModelOverride: String?
  @State private var showRoutingPopover = false
  @State private var routingTriggerHover = false
  @State private var showProjectPopover = false
  @State private var projectTriggerHover = false
  @State private var projectSearchQuery = ""
  @State private var hoveredProjectId: String?
  @State private var showHiddenProjects = false
  @State private var pendingRemoveProject: ForgeProject?
  @AppStorage("forge.v3.hiddenProjectIds") private var hiddenProjectIdsRaw = ""
  @AppStorage("forge.v3.removedProjectIds") private var removedProjectIdsRaw = "" 
  @State private var isDropTargeted = false
  @State private var resolvingDecisionIds: Set<String> = []
  @State private var recentDecisionReceipts: [(id: String, title: String, outcome: String)] = []
  @Environment(\.forgeTheme) private var theme

  init(
    model: NativeWorkspace,
    sidebarCollapsed: Binding<Bool>,
    inspectorVisible: Binding<Bool>,
    clientMode: Binding<ForgeClientMode> = .constant(.bot)
  ) {
    self._model = ObservedObject(wrappedValue: model)
    self._extensionHost = ObservedObject(wrappedValue: model.extensionHost)
    self._sidebarCollapsed = sidebarCollapsed
    self._inspectorVisible = inspectorVisible
    self._clientMode = clientMode
  }

  private var isAgentDetailMode: Bool {
    model.repoId != nil
  }

  private var messages: [ChatMessage] {
    model.thread?.messages ?? []
  }

  private var pendingDecisionCards: [DetaillessInboxDedupeItem] {
    DetaillessInboxProjectionEngine.build(from: model.relevantUserRequests, includeResolved: false)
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
    let isEmptyHero = messages.isEmpty && !model.busy && pendingDecisionCards.isEmpty
    ForgePageShell(
      title: isEmptyHero ? "" : (model.thread?.title.isEmpty == false ? (model.thread?.title ?? "新对话") : "新对话"),
      metaBadge: isEmptyHero ? nil : (statusTone, model.agentWorkspaceStatusLabel),
      showHeaderDivider: !isEmptyHero,
      trailing: {
        HStack(spacing: 8) {
          if clientMode == .bot && (model.busy || !activeAutopilotItems.isEmpty) {
            Button {
              NotificationCenter.default.post(
                name: .forgeOpenActivityPanel, object: activeAutopilotItems.first?.id)
            } label: {
              ForgeMetaBadge(
                text: model.busy ? "执行中 · 查看进度" : "\(activeAutopilotItems.count) 项活动",
                tone: model.busy ? .caution : .positive,
                showDot: true
              )
            }
            .buttonStyle(.plain)
            .help("在全局活动面板查看需求与交付进度")
          } else if clientMode == .agent && model.busy {
            Button {
              inspectorVisible.toggle()
            } label: {
              ForgeMetaBadge(text: "会话执行中", tone: .caution, showDot: true)
            }
            .buttonStyle(.plain)
            .help("切换当前会话检查器")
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
          BotInspectorPanel(
            model: model,
            extensionHost: extensionHost,
            inspectorVisible: $inspectorVisible,
            inspectorTab: $inspectorTab,
            messages: messages,
            activeAutopilotItems: activeAutopilotItems,
            onChooseImages: chooseImages,
            onChooseContextFiles: chooseContextFiles
          )
          .frame(width: 360)
            .frame(maxHeight: .infinity)
        }
      }

      .animation(.easeOut(duration: 0.12), value: showProjectPopover)
      .alert(
        "确认移除工作区？",
        isPresented: Binding(
          get: { pendingRemoveProject != nil },
          set: { if !$0 { pendingRemoveProject = nil } }
        ),
        presenting: pendingRemoveProject
      ) { proj in
        Button("移除", role: .destructive) {
          removeProjectFromList(proj)
          pendingRemoveProject = nil
        }
        Button("取消", role: .cancel) {
          pendingRemoveProject = nil
        }
      } message: { proj in
        Text("将从工作区列表中移除「\(proj.displayName)」，不会删除本地磁盘文件。")
      }
    }
  }

  // MARK: - Conversation Column

  private var conversationColumn: some View {
    VStack(spacing: 0) {
      if messages.isEmpty && !model.busy && pendingDecisionCards.isEmpty {
        VStack(spacing: 0) {
          if isAgentDetailMode && (model.liveActivity != nil || !activeAutopilotItems.isEmpty) {
            inlineActivityStrip
              .frame(maxWidth: 700)
              .padding(.horizontal, 24)
              .padding(.top, 12)
          }

          Spacer(minLength: 24)

          VStack(spacing: 14) {
            ForgeBotMascotView(
              isTyping: !model.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            )
            Text("有什么可以帮你？")
              .font(.system(size: 15, weight: .medium))
              .foregroundStyle(theme.ink.secondary.color)
          }
          .frame(maxWidth: .infinity)

          Spacer(minLength: 24)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
      } else {
        ScrollViewReader { proxy in
          ScrollView {
            VStack(alignment: .leading, spacing: 24) {
              if isAgentDetailMode && (model.busy || model.liveActivity != nil || !activeAutopilotItems.isEmpty) {
                inlineActivityStrip
              }
              ForEach(Array(messages.enumerated()), id: \.offset) { index, message in
                messageRow(message)
                  .id(index)
              }
              if !pendingDecisionCards.isEmpty || !recentDecisionReceipts.isEmpty {
                botDecisionCardsSection
                  .id("decisions")
              }
              if model.busy {
                streamingRow
                  .id("streaming")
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
          .onChange(of: pendingDecisionCards.count) { count in
            guard count > 0 else { return }
            proxy.scrollTo(AnyHashable("decisions"), anchor: .bottom)
          }
          .onChange(of: model.busy) { busy in
            guard busy else { return }
            proxy.scrollTo(AnyHashable("streaming"), anchor: .bottom)
          }
          .onChange(of: model.liveActivity?.events?.count ?? 0) { _ in
            guard model.busy else { return }
            proxy.scrollTo(AnyHashable("streaming"), anchor: .bottom)
          }
        }
      }

      VStack(alignment: .leading, spacing: 6) {
        composerProjectTrigger
          .overlay(alignment: .bottomLeading) {
            if showProjectPopover {
              projectPopoverCard
                .fixedSize(horizontal: false, vertical: true)
                .padding(.bottom, 28)
                .transition(.opacity.combined(with: .scale(scale: 0.98, anchor: .bottomLeading)))
            }
          }
          .zIndex(20)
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
      .frame(maxWidth: 720)
      .padding(.horizontal, 24)
      .padding(.bottom, 20)
      .padding(.top, 6)
      .frame(maxWidth: .infinity)
    }
    .background {
      if showRoutingPopover || showProjectPopover {
        Color.black.opacity(0.001)
          .contentShape(Rectangle())
          .onTapGesture {
            showRoutingPopover = false
            showProjectPopover = false
          }
      }
    }
    .animation(.easeOut(duration: 0.12), value: showRoutingPopover)
    .animation(.easeOut(duration: 0.12), value: showProjectPopover)
    .task {
      if model.userRequests.isEmpty {
        await model.loadUserRequests()
      }
    }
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
                  ForgeMetaBadge(text: name, tone: .neutral)
                }
                ForEach(message.contextPaths ?? [], id: \.self) { p in
                  ForgeMetaBadge(text: URL(fileURLWithPath: p).lastPathComponent, tone: .neutral)
                }
              }
            }
            Text(message.text)
              .font(.system(size: 13.5))
              .foregroundStyle(theme.ink.primary.color)
              .multilineTextAlignment(.leading)
              .fixedSize(horizontal: false, vertical: true)
              .textSelection(.enabled)
              .padding(.horizontal, 15)
              .padding(.vertical, 10)
              .background(
                theme.surfaces.userBubble.color,
                in: RoundedRectangle(cornerRadius: 16, style: .continuous)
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
        ForgeContentRenderView(
          text: message.text,
          style: .from(theme),
          componentResolver: { componentId in
            extensionHost.resolveActiveComponent(id: componentId)
          },
          onReplySelection: { reply in
            model.draft = reply
          },
          onComponentAction: { action, payload in
            model.handleExtensionAction(action: action, payload: payload)
          },
          onComponentInvoke: { action, payload in
            try await model.invokeExtensionHostBridge(actionName: action, params: payload)
          }
        )

        if isAgentDetailMode {
          if let events = message.activityEvents, !events.isEmpty {
            let toolEvents = events.filter { $0.phase == "tool" }
            if !toolEvents.isEmpty {
              ForgeDisclosureRow(showDivider: false) {
                HStack(spacing: 6) {
                  Text("已执行 \(message.toolActivityCount ?? toolEvents.count) 项工具调用")
                    .font(.system(size: 11.5))
                    .foregroundStyle(theme.ink.secondary.color)
                  Spacer()
                  Button(clientMode == .bot ? "查看活动" : "会话检查器") {
                    if clientMode == .bot {
                      NotificationCenter.default.post(name: .forgeOpenActivityPanel, object: nil)
                    } else {
                      inspectorVisible = true
                    }
                  }
                  .buttonStyle(.forgeGhost)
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
            Button {
              NotificationCenter.default.post(name: .forgeOpenActivityPanel, object: nil)
            } label: {
              Text("已执行 \(count) 项工具调用 · 查看活动")
                .font(.system(size: 11))
                .foregroundStyle(theme.ink.tertiary.color)
            }
            .buttonStyle(.plain)
          }
        } else if (message.toolActivityCount ?? 0) > 0 || (message.activityEvents?.isEmpty == false) {
          Button {
            NotificationCenter.default.post(name: .forgeOpenActivityPanel, object: nil)
          } label: {
            Text("查看活动")
              .font(.system(size: 11))
              .foregroundStyle(theme.ink.tertiary.color)
          }
          .buttonStyle(.plain)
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
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 8) {
        ProgressView().controlSize(.small)
        Text(
          isAgentDetailMode
            ? (model.liveActivity?.lastActivity ?? model.liveActivity?.phase ?? "处理中…")
            : "正在推进…"
        )
        .font(.system(size: 11.5, weight: .medium))
        .foregroundStyle(theme.ink.secondary.color)
        .lineLimit(1)
        Button("查看活动") {
          NotificationCenter.default.post(name: .forgeOpenActivityPanel, object: nil)
        }
        .buttonStyle(.forgeGhost)
      }

      if isAgentDetailMode {
        if let events = model.liveActivity?.events, !events.isEmpty {
          VStack(alignment: .leading, spacing: 4) {
            ForEach(events.suffix(4)) { ev in
              HStack(spacing: 6) {
                Circle()
                  .fill(
                    ev.status == "completed"
                      ? theme.semantic.delivered.color
                      : (ev.status == "failed"
                        ? theme.semantic.decision.color : theme.semantic.accent.color)
                  )
                  .frame(width: 5, height: 5)
                Text(ev.label)
                  .font(.system(size: 11, design: .monospaced))
                  .foregroundStyle(theme.ink.secondary.color)
                  .lineLimit(1)
              }
            }
          }
          .padding(.leading, 2)
        }
        if !model.streamedReasoning.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
          Text(model.streamedReasoning)
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.tertiary.color)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(
              theme.surfaces.canvasRecessed.color,
              in: RoundedRectangle(cornerRadius: 8, style: .continuous)
            )
        }
      }

      if !model.streamedAnswer.isEmpty {
        ForgeContentRenderView(
          text: model.streamedAnswer,
          style: .from(theme),
          componentResolver: { componentId in
            extensionHost.resolveActiveComponent(id: componentId)
          },
          onReplySelection: { reply in
            model.draft = reply
          },
          onComponentAction: { action, payload in
            model.handleExtensionAction(action: action, payload: payload)
          },
          onComponentInvoke: { action, payload in
            try await model.invokeExtensionHostBridge(actionName: action, params: payload)
          }
        )
      }
    }
  }

  private var botDecisionCardsSection: some View {
    VStack(alignment: .leading, spacing: 10) {
      if !pendingDecisionCards.isEmpty {
        HStack(spacing: 6) {
          Text("待决策事项")
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(theme.ink.tertiary.color)
          if pendingDecisionCards.count > 1 {
            ForgeMetaBadge(text: "\(pendingDecisionCards.count)", tone: .caution)
          }
          Spacer()
        }
        ForEach(pendingDecisionCards) { item in
          botDecisionCard(item)
        }
      }
      ForEach(recentDecisionReceipts, id: \.id) { receipt in
        HStack(spacing: 8) {
          Image(systemName: "checkmark.circle")
            .font(.system(size: 11.5))
            .foregroundStyle(theme.semantic.delivered.color)
          Text("\(receipt.outcome) · \(receipt.title)")
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.secondary.color)
            .lineLimit(1)
          Spacer()
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .background(
          theme.surfaces.canvasRecessed.color,
          in: RoundedRectangle(cornerRadius: 8, style: .continuous)
        )
      }
    }
  }

  private func botDecisionCard(_ item: DetaillessInboxDedupeItem) -> some View {
    let req = item.primaryRequest
    let tone: ForgeNeutralTone = {
      switch item.category {
      case .delivery: return .positive
      case .decision: return .caution
      case .failure: return .critical
      }
    }()
    let primaryLabel: String = {
      switch item.category {
      case .delivery: return "验收并归档"
      case .decision: return "同意并继续"
      case .failure: return "重试并继续"
      }
    }()

    return VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 8) {
        ForgeStatusDot(status: item.category.taskStatus)
        Text(req.title)
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
          .lineLimit(2)
        ForgeMetaBadge(text: item.category.label, tone: tone)
        if item.occurrenceCount > 1 {
          ForgeMetaBadge(text: "×\(item.occurrenceCount)", tone: .neutral)
        }
        Spacer()
        Button("查看活动") {
          NotificationCenter.default.post(name: .forgeOpenActivityPanel, object: nil)
        }
        .buttonStyle(.forgeGhost)
      }

      if !req.summary.isEmpty {
        Text(req.summary)
          .font(.system(size: 12))
          .foregroundStyle(theme.ink.secondary.color)
          .fixedSize(horizontal: false, vertical: true)
      }
      if !req.actionRequired.isEmpty {
        Text("需要操作：\(req.actionRequired)")
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(theme.semantic.decision.color)
          .fixedSize(horizontal: false, vertical: true)
      }

      let isResolving = resolvingDecisionIds.contains(req.requestId)
      HStack(spacing: 8) {
        Button(isResolving ? "处理中…" : primaryLabel) {
          resolveDecision(req, decision: "approved", dismiss: false, outcomeLabel: primaryLabel)
        }
        .buttonStyle(.forgePrimary)
        .disabled(isResolving)

        if item.category == .delivery || item.category == .decision {
          Button("退回") {
            resolveDecision(req, decision: "rejected", dismiss: false, outcomeLabel: "已退回")
          }
          .buttonStyle(.forgeSecondary)
          .disabled(isResolving)
        }

        Button("忽略") {
          resolveDecision(req, decision: "dismissed", dismiss: true, outcomeLabel: "已忽略")
        }
        .buttonStyle(.forgeGhost)
        .disabled(isResolving)

        Spacer()

        Button("在对话中跟进") {
          model.draft = "跟进待确认事项「\(req.title)」：\(req.summary)"
        }
        .buttonStyle(.forgeGhost)
      }
    }
    .padding(12)
    .background(
      theme.surfaces.card.color,
      in: RoundedRectangle(cornerRadius: 12, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: 12, style: .continuous)
        .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
    )
  }

  private func resolveDecision(
    _ req: UserRequestDetail,
    decision: String,
    dismiss: Bool,
    outcomeLabel: String
  ) {
    resolvingDecisionIds.insert(req.requestId)
    Task {
      await model.resolveUserRequest(req, decision: decision, dismiss: dismiss)
      resolvingDecisionIds.remove(req.requestId)
      if model.error == nil {
        recentDecisionReceipts.append((id: req.requestId, title: req.title, outcome: outcomeLabel))
        if recentDecisionReceipts.count > 3 {
          recentDecisionReceipts.removeFirst(recentDecisionReceipts.count - 3)
        }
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
        .onSubmit {
          guard !model.busy, !voiceDictation.blocksSend else { return }
          let trimmed = model.draft.trimmingCharacters(in: .whitespacesAndNewlines)
          guard !trimmed.isEmpty || !model.pendingImageURLs.isEmpty else { return }
          Task { await model.send() }
        }

      HStack(spacing: 6) {
        ForgeFlatMenuTrigger(
          systemName: "plus",
          helpText: "附加文件或图片"
        ) {
          Button("附加工作区文件…") {
            chooseContextFiles()
          }
          Button("附加图片（最多 4 张）…") {
            chooseImages()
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
          let canSend =
            !voiceDictation.blocksSend
            && (!model.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
              || !model.pendingImageURLs.isEmpty)
          Button {
            Task { await model.send() }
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
          let selected = oneOffModelOverride == profile.model && model.selectedProvider == profile.providerId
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

  private var composerProjectTrigger: some View {
    let activeProjectName: String? =
      model.repoId != nil
      ? (model.semanticProject?.displayName ?? model.project?.displayName)
      : nil
    return Button {
      showRoutingPopover = false
      showProjectPopover.toggle()
    } label: {
      HStack(spacing: 4) {
        if let activeProjectName {
          Text(activeProjectName)
            .font(.system(size: 11.5, weight: .medium))
            .lineLimit(1)
        }
        Image(systemName: "chevron.down")
          .font(.system(size: 8.5, weight: .semibold))
          .foregroundStyle(
            activeProjectName == nil ? theme.ink.tertiary.color : theme.ink.tertiary.color
          )
      }
      .foregroundStyle(
        (projectTriggerHover || showProjectPopover)
          ? theme.ink.primary.color : theme.ink.secondary.color
      )
      .padding(.horizontal, activeProjectName == nil ? 0 : 8)
      .frame(minWidth: 24, minHeight: 22)
      .frame(height: 22)
      .background(
        (projectTriggerHover || showProjectPopover)
          ? theme.surfaces.controlSecondary.color : .clear,
        in: RoundedRectangle(cornerRadius: 6, style: .continuous)
      )
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .onHover { projectTriggerHover = $0 }
    .padding(.leading, 4)
  }

  private var hiddenProjectIds: Set<String> {
    Set(hiddenProjectIdsRaw.split(separator: ",").map(String.init))
  }

  private var removedProjectIds: Set<String> {
    Set(removedProjectIdsRaw.split(separator: ",").map(String.init))
  }

  private func toggleHiddenProject(_ repoId: String) {
    var set = hiddenProjectIds
    if set.contains(repoId) {
      set.remove(repoId)
    } else {
      set.insert(repoId)
    }
    hiddenProjectIdsRaw = set.sorted().joined(separator: ",")
  }

  private func removeProjectFromList(_ proj: ForgeProject) {
    var set = removedProjectIds
    set.insert(proj.repoId)
    removedProjectIdsRaw = set.sorted().joined(separator: ",")
    model.projects.removeAll { $0.repoId == proj.repoId }
    if model.repoId == proj.repoId {
      switchToAssistantMainThread()
    }
  }

  private func switchToAssistantMainThread() {
    let existing =
      model.threads.first(where: { $0.repoId == nil && !$0.messages.isEmpty })
      ?? model.threads.first(where: { $0.repoId == nil && $0.id != model.selectedThreadId })
    if let existing {
      model.selectThread(existing.id)
      return
    }
    model.repoId = nil
    model.checkoutId = nil
    model.checkoutRoot = nil
    model.checkoutBranch = nil
    model.selectedProjectId = nil
    if model.thread?.messages.isEmpty != true {
      model.newThread()
    } else if let idx = model.threads.firstIndex(where: { $0.id == model.selectedThreadId }) {
      model.threads[idx].repoId = nil
      model.threads[idx].checkoutId = nil
      model.threads[idx].projectId = nil
      model.persist()
    }
  }

  private var projectPopoverCard: some View {
    let query = projectSearchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let availableProjects = model.projects.filter { !removedProjectIds.contains($0.repoId) }
    let hiddenCount = availableProjects.filter { hiddenProjectIds.contains($0.repoId) }.count
    let filteredProjects = availableProjects.filter { proj in
      let matchesQuery = query.isEmpty || proj.displayName.lowercased().contains(query)
      let visibleByHide = showHiddenProjects || !query.isEmpty || !hiddenProjectIds.contains(proj.repoId)
      return matchesQuery && visibleByHide
    }

    return VStack(alignment: .leading, spacing: 2) {
      HStack(spacing: 6) {
        HStack(spacing: 6) {
          TextField("搜索项目…", text: $projectSearchQuery)
            .textFieldStyle(.plain)
            .font(.system(size: 12))
            .foregroundStyle(theme.ink.primary.color)
          if !projectSearchQuery.isEmpty {
            Button {
              projectSearchQuery = ""
            } label: {
              Text("清空")
                .font(.system(size: 10.5))
                .foregroundStyle(theme.ink.tertiary.color)
            }
            .buttonStyle(.plain)
          }
        }
        .padding(.horizontal, 9)
        .frame(height: 28)
        .background(
          theme.surfaces.canvasRecessed.color,
          in: RoundedRectangle(cornerRadius: 7, style: .continuous)
        )

        Button {
          showProjectPopover = false
          projectSearchQuery = ""
          chooseWorkspaceFolder()
        } label: {
          Image(systemName: "plus")
            .font(.system(size: 12, weight: .medium))
            .foregroundStyle(theme.ink.secondary.color)
            .frame(width: 28, height: 28)
            .background(
              theme.surfaces.canvasRecessed.color,
              in: RoundedRectangle(cornerRadius: 7, style: .continuous)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help("添加本地工作区")
      }
      .padding(.bottom, 4)

      Button {
        showProjectPopover = false
        projectSearchQuery = ""
        if model.repoId != nil {
          switchToAssistantMainThread()
        }
      } label: {
        HStack(spacing: 8) {
          VStack(alignment: .leading, spacing: 1) {
            Text("助手模式")
              .font(.system(size: 12, weight: model.repoId == nil ? .medium : .regular))
              .foregroundStyle(theme.ink.primary.color)
            Text("自动识别工作目录")
              .font(.system(size: 10.5))
              .foregroundStyle(theme.ink.tertiary.color)
          }
          Spacer()
          if model.repoId == nil {
            Text("当前")
              .font(.system(size: 10.5))
              .foregroundStyle(theme.ink.tertiary.color)
          }
        }
        .padding(.horizontal, 9)
        .padding(.vertical, 6)
        .background(
          model.repoId == nil ? theme.surfaces.controlSecondary.color.opacity(0.65) : .clear,
          in: RoundedRectangle(cornerRadius: 7, style: .continuous)
        )
        .forgeHoverFill(cornerRadius: 7)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)

      if !availableProjects.isEmpty {
        Rectangle()
          .fill(theme.strokes.hairline.color)
          .frame(height: 0.5)
          .padding(.vertical, 4)

        if filteredProjects.isEmpty {
          Text("无匹配项目")
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.tertiary.color)
            .padding(.horizontal, 9)
            .padding(.vertical, 8)
        } else {
          let listHeight = min(CGFloat(filteredProjects.count) * 30 + 4, 220)
          ScrollView {
            VStack(alignment: .leading, spacing: 2) {
              ForEach(filteredProjects) { proj in
                let isSelected = proj.repoId == model.repoId
                let isHovered = hoveredProjectId == proj.repoId
                let isHidden = hiddenProjectIds.contains(proj.repoId)

                HStack(spacing: 6) {
                  Button {
                    showProjectPopover = false
                    projectSearchQuery = ""
                    model.openProject(proj.repoId)
                  } label: {
                    HStack(spacing: 6) {
                      Text(proj.displayName)
                        .font(.system(size: 12, weight: isSelected ? .medium : .regular))
                        .foregroundStyle(
                          isHidden ? theme.ink.tertiary.color : theme.ink.primary.color
                        )
                        .lineLimit(1)
                      Spacer(minLength: 4)
                    }
                    .contentShape(Rectangle())
                  }
                  .buttonStyle(.plain)

                  if isHovered {
                    Button {
                      toggleHiddenProject(proj.repoId)
                    } label: {
                      Image(systemName: isHidden ? "eye" : "eye.slash")
                        .font(.system(size: 10.5))
                        .foregroundStyle(theme.ink.tertiary.color)
                        .frame(width: 20, height: 20)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .help(isHidden ? "取消隐藏" : "隐藏此项目")

                    Button {
                      pendingRemoveProject = proj
                    } label: {
                      Image(systemName: "trash")
                        .font(.system(size: 10.5))
                        .foregroundStyle(theme.ink.tertiary.color)
                        .frame(width: 20, height: 20)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .help("移除此项目")
                  } else if isSelected {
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
                .onHover { inside in
                  hoveredProjectId = inside ? proj.repoId : (hoveredProjectId == proj.repoId ? nil : hoveredProjectId)
                }
              }
            }
          }
          .frame(height: listHeight)
        }

        if hiddenCount > 0 && query.isEmpty {
          Button {
            showHiddenProjects.toggle()
          } label: {
            Text(showHiddenProjects ? "收起已隐藏项目" : "显示已隐藏 (\(hiddenCount))")
              .font(.system(size: 11))
              .foregroundStyle(theme.ink.tertiary.color)
              .padding(.horizontal, 9)
              .padding(.vertical, 4)
              .frame(maxWidth: .infinity, alignment: .leading)
              .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
        }
      }
    }
    .padding(6)
    .frame(width: 256)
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

        Button("查看活动") {
          NotificationCenter.default.post(
            name: .forgeOpenActivityPanel, object: activeAutopilotItems.first?.id)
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

}

/// Minimalist animated Bot mascot for the mobile-style default chat empty state.
private struct ForgeBotMascotView: View {
  var isTyping: Bool = false
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var floating = false
  @State private var blinking = false

  var body: some View {
    ZStack {
      // Soft ambient halo
      Circle()
        .fill(theme.semantic.accent.color.opacity(theme.isDark ? 0.14 : 0.08))
        .frame(width: 78, height: 78)
        .scaleEffect(floating ? 1.04 : 0.96)

      VStack(spacing: 0) {
        // Little antenna / spark dot
        Circle()
          .fill(theme.semantic.accent.color)
          .frame(width: 6, height: 6)
          .offset(y: isTyping ? -2 : 0)

        RoundedRectangle(cornerRadius: 1.5, style: .continuous)
          .fill(theme.ink.tertiary.color.opacity(0.6))
          .frame(width: 2, height: 5)

        // Bot head
        ZStack {
          RoundedRectangle(cornerRadius: 18, style: .continuous)
            .fill(theme.surfaces.card.color)
            .frame(width: 56, height: 44)
            .overlay(
              RoundedRectangle(cornerRadius: 18, style: .continuous)
                .strokeBorder(theme.strokes.hairline.color.opacity(1.4), lineWidth: 0.75)
            )
            .shadow(
              color: Color.black.opacity(theme.isDark ? 0.25 : 0.06),
              radius: 10,
              x: 0,
              y: 4
            )

          // Expressive visor / eyes
          RoundedRectangle(cornerRadius: 11, style: .continuous)
            .fill(theme.ink.primary.color)
            .frame(width: 40, height: 24)
            .overlay {
              HStack(spacing: 9) {
                Capsule()
                  .fill(theme.surfaces.canvasOpaque.color)
                  .frame(width: 5, height: blinking ? 1.5 : (isTyping ? 9 : 7.5))
                Capsule()
                  .fill(theme.surfaces.canvasOpaque.color)
                  .frame(width: 5, height: blinking ? 1.5 : (isTyping ? 9 : 7.5))
              }
              .offset(y: isTyping ? -1 : 0)
            }
        }
      }
      .offset(y: floating ? -4 : 4)
    }
    .frame(width: 84, height: 84)
    .onAppear {
      guard !reduceMotion else { return }
      withAnimation(.easeInOut(duration: 2.2).repeatForever(autoreverses: true)) {
        floating = true
      }
    }
    .task {
      guard !reduceMotion else { return }
      while !Task.isCancelled {
        try? await Task.sleep(nanoseconds: 3_400_000_000)
        withAnimation(.easeOut(duration: 0.09)) { blinking = true }
        try? await Task.sleep(nanoseconds: 130_000_000)
        withAnimation(.easeIn(duration: 0.11)) { blinking = false }
      }
    }
    .accessibilityHidden(true)
  }
}
