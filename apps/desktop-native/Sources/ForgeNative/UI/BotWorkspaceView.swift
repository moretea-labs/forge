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
  @Binding var sidebarCollapsed: Bool
  @Binding var inspectorVisible: Bool
  @Binding var clientMode: ForgeClientMode
  @State private var inspectorTab: BotInspectorTab = .progress
  @State private var inlineActivityExpanded = false
  @State private var copiedMessageId: String?
  @State private var showRoutingPopover = false
  @State private var showProjectPopover = false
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
    let isEmptyHero =
      messages.isEmpty && !model.busy && pendingDecisionCards.isEmpty
      && recentDecisionReceipts.isEmpty
    ForgePageShell(
      title: isEmptyHero
        ? "" : (model.thread?.title.isEmpty == false ? (model.thread?.title ?? "新对话") : "新对话"),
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
      },
      content: {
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
      })
  }

  // MARK: - Conversation Column

  private var conversationColumn: some View {
    VStack(spacing: 0) {
      if messages.isEmpty && !model.busy && pendingDecisionCards.isEmpty
        && recentDecisionReceipts.isEmpty
      {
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
            Text(model.selectedProviderReady ? "有什么可以帮你？" : "可以先写下你的想法")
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
            LazyVStack(alignment: .leading, spacing: 24) {
              if isAgentDetailMode
                && (model.busy || model.liveActivity != nil || !activeAutopilotItems.isEmpty)
              {
                inlineActivityStrip
              }
              ForEach(Array(messages.enumerated()), id: \.offset) { index, message in
                messageRow(message)
                  .id(index)
              }
              if !pendingDecisionCards.isEmpty || !recentDecisionReceipts.isEmpty {
                BotDecisionCardsSection(
                  model: model,
                  pendingDecisionCards: pendingDecisionCards,
                  recentDecisionReceipts: $recentDecisionReceipts
                )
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

      BotComposerPanel(
        model: model,
        clientMode: $clientMode,
        showRoutingPopover: $showRoutingPopover,
        showProjectPopover: $showProjectPopover,
        onChooseContextFiles: chooseContextFiles,
        onChooseImages: chooseImages
      )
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
    .onChange(of: model.selectedThreadId) { _ in recentDecisionReceipts.removeAll() }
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
            let imageLabels =
              (message.attachmentPaths ?? []).map { URL(fileURLWithPath: $0).lastPathComponent }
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
        } else if (message.toolActivityCount ?? 0) > 0 || (message.activityEvents?.isEmpty == false)
        {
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
