import AppKit
import ForgeExtensionHost
import SwiftUI

/// Linear + Cursor/Codex-inspired structured Agent Workbench (`clientMode == .agent`).
/// 44pt single-row header, full tool-call disclosure rows, execution trace, model/timing/token metadata,
/// inline & parallel activity strips, and on-demand trailing Inspector (`⌘]`).
struct AgentSessionView: View {
  @ObservedObject var model: NativeWorkspace
  @ObservedObject private var streamState: AgentStreamState
  @ObservedObject private var navigationStore: NavigationAndSearchStore
  @ObservedObject var extensionHost: ForgeExtensionHostCoordinator
  @Binding var sidebarCollapsed: Bool
  @Binding var inspectorVisible: Bool
  @Binding var clientMode: ForgeClientMode
  let onChooseContextFiles: () -> Void
  let onChooseImages: () -> Void

  init(
    model: NativeWorkspace,
    extensionHost: ForgeExtensionHostCoordinator,
    sidebarCollapsed: Binding<Bool>,
    inspectorVisible: Binding<Bool>,
    clientMode: Binding<ForgeClientMode>,
    onChooseContextFiles: @escaping () -> Void,
    onChooseImages: @escaping () -> Void
  ) {
    self._model = ObservedObject(wrappedValue: model)
    self._streamState = ObservedObject(wrappedValue: model.streamState)
    self._navigationStore = ObservedObject(wrappedValue: model.navigationStore)
    self._extensionHost = ObservedObject(wrappedValue: extensionHost)
    self._sidebarCollapsed = sidebarCollapsed
    self._inspectorVisible = inspectorVisible
    self._clientMode = clientMode
    self.onChooseContextFiles = onChooseContextFiles
    self.onChooseImages = onChooseImages
  }

  @State private var inspectorTab: BotInspectorTab = .progress
  @State private var inlineActivityExpanded = false
  @State private var copiedMessageId: String?
  @State private var showRoutingPopover = false
  @State private var showProjectPopover = false
  @StateObject private var windowModel = ConversationWindowModel()
  @ObservedObject private var botStreamStore = BotStreamStore.shared
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private var messages: [ChatMessage] {
    model.thread?.messages ?? []
  }

  private var pendingDecisionCards: [DetaillessInboxDedupeItem] {
    model.cachedPendingDecisionCards
  }

  private var statusTone: ForgeNeutralTone {
    if model.busy { return .caution }
    if model.selectedProviderReady { return .positive }
    return .neutral
  }

  private var allActivityItems: [DetaillessActivityItem] {
    model.cachedScopedActivityItems
  }

  private var activeAutopilotItems: [DetaillessActivityItem] {
    allActivityItems.filter {
      $0.actuallyRunning || $0.status == .waitingDecision || $0.status == .blocked
    }
  }

  private var headerTitle: String {
    let threadTitle = model.thread?.title.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let projectName = model.semanticProject?.displayName ?? model.project?.displayName
    if let projectName, !projectName.isEmpty {
      return threadTitle.isEmpty ? projectName : "\(projectName) · \(threadTitle)"
    }
    return threadTitle.isEmpty ? "新会话" : threadTitle
  }

  var body: some View {
    ForgePageShell(
      title: headerTitle,
      statusPill: model.busy ? (status: .running, detail: model.liveActivity?.phase) : nil,
      metaBadge: model.busy ? nil : (statusTone, model.agentWorkspaceStatusLabel),
      showHeaderDivider: true,
      headerHeight: 44,
      reserveActivityCornerSpace: true,
      leadingExtra: {
        if let anchor = navigationStore.botReturnAnchor {
          AgentReturnToBotPill(botName: anchor.botName) {
            navigationStore.botReturnAnchor = nil
            model.selectBot(anchor.botId)
            if let tid = anchor.threadId { model.selectThread(tid) }
            withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) { clientMode = .bot }
            if let mid = anchor.messageId {
              NotificationCenter.default.post(name: .forgeReturnToMessage, object: mid)
            }
          }
        }
      },
      trailing: {
        HStack(spacing: 6) {
          if model.busy {
            Button {
              withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
                inspectorVisible.toggle()
              }
            } label: {
              ForgeMetaBadge(text: "会话执行中", tone: .caution, showDot: true)
            }
            .buttonStyle(.plain)
            .help("切换当前会话检查器")
          }

          BrowserPaneHeaderToggleButton()
          ForgeFlatIconButton(
            systemName: "sidebar.right",
            helpText: inspectorVisible ? "收起检查器 (⌘])" : "展开检查器 (⌘])"
          ) {
            withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
              inspectorVisible.toggle()
            }
          }
          .accessibilityIdentifier("agent.header.inspectorToggle")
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
              onChooseImages: onChooseImages,
              onChooseContextFiles: onChooseContextFiles
            )
            .frame(width: 360)
            .frame(maxHeight: .infinity)
            .transition(reduceMotion ? .identity : .move(edge: .trailing).combined(with: .opacity))
          }
        }
        .animation(reduceMotion ? nil : ForgeTheme.interactiveSpring, value: inspectorVisible)
      }
    )
  }

  // MARK: - Conversation Column

  private var conversationColumn: some View {
    VStack(spacing: 0) {
      if messages.isEmpty && !model.busy && pendingDecisionCards.isEmpty {
        VStack(spacing: 0) {
          if model.liveActivity != nil || !activeAutopilotItems.isEmpty {
            inlineActivityStrip
              .frame(maxWidth: 740)
              .padding(.horizontal, 24)
              .padding(.top, 12)
          }

          Spacer(minLength: 24)

          VStack(spacing: 8) {
            ForgeIconBadge(systemName: "terminal", tone: .accent, size: 36)
            Text("Agent 工作台已就绪")
              .font(.system(size: 15, weight: .semibold))
              .foregroundStyle(theme.ink.primary.color)
            Text("完整展示工具调用轨迹、Git 改动与模型元数据，按 ⌘] 展开右侧检查器。")
              .font(.system(size: 12))
              .foregroundStyle(theme.ink.secondary.color)
          }
          .frame(maxWidth: .infinity)

          Spacer(minLength: 24)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
      } else {
        ScrollViewReader { proxy in
          ForgeScrollView(
            onReachTopBoundary: {
              windowModel.loadOlderSegment(totalCount: messages.count)
            },
            onReachBottomBoundary: {
              windowModel.loadNewerSegment(totalCount: messages.count)
            }
          ) {
            LazyVStack(alignment: .leading, spacing: 24) {
              if model.busy || model.liveActivity != nil || !activeAutopilotItems.isEmpty {
                inlineActivityStrip
              }
              let visibleMessages = Array(windowModel.visibleSlice(from: messages))
              let hiddenBefore = windowModel.loadedRange.lowerBound
              let hiddenAfter = max(0, messages.count - windowModel.loadedRange.upperBound)
              if hiddenBefore > 0 {
                Button {
                  windowModel.loadOlderSegment(totalCount: messages.count)
                } label: {
                  Text("加载更早的 \(min(18, hiddenBefore)) 条（上方还有 \(hiddenBefore) 条）")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(theme.ink.secondary.color)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .background(
                      theme.surfaces.controlSecondary.color.opacity(0.6), in: Capsule())
                }
                .buttonStyle(.plain)
                .frame(maxWidth: .infinity, alignment: .center)
              }
              let activityItems = allActivityItems
              ForEach(visibleMessages, id: \.id) { message in
                messageRow(message, activityItems: activityItems)
                  .id(message.id)
              }
              if hiddenAfter > 0 {
                HStack(spacing: 8) {
                  Button {
                    windowModel.loadNewerSegment(totalCount: messages.count)
                  } label: {
                    Text("向下加载 \(min(18, hiddenAfter)) 条（下方还有 \(hiddenAfter) 条）")
                      .font(.system(size: 12, weight: .medium))
                      .foregroundStyle(theme.ink.secondary.color)
                      .padding(.horizontal, 12)
                      .padding(.vertical, 6)
                      .background(
                        theme.surfaces.controlSecondary.color.opacity(0.6), in: Capsule())
                  }
                  .buttonStyle(.plain)

                  Button {
                    windowModel.jumpToLatest(
                      totalCount: messages.count,
                      scrollProxy: proxy,
                      lastMessageId: messages.last?.id
                    )
                  } label: {
                    Text("回到底部最新")
                      .font(.system(size: 12, weight: .semibold))
                      .foregroundStyle(theme.semantic.accent.color)
                      .padding(.horizontal, 12)
                      .padding(.vertical, 6)
                      .background(
                        theme.semantic.accent.color.opacity(0.12), in: Capsule())
                  }
                  .buttonStyle(.plain)
                }
                .frame(maxWidth: .infinity, alignment: .center)
              }
              if windowModel.isAnchoredToTail {
                if !pendingDecisionCards.isEmpty
                  || !botStreamStore.decisionReceipts(forBot: model.selectedBotId).isEmpty
                {
                  BotDecisionCardsSection(
                    model: model,
                    pendingDecisionCards: pendingDecisionCards,
                    isBotMode: false
                  )
                  .id("decisions")
                }
                if model.busy {
                  streamingRow
                    .id("streaming")
                }
              }
            }
            .frame(maxWidth: 760, alignment: .leading)
            .padding(.horizontal, 24)
            .padding(.vertical, 20)
            .frame(maxWidth: .infinity)
          }
          .overlay(alignment: .leading) {
            ConversationMinimapView(
              nodes: windowModel.keyNodes,
              loadedRange: windowModel.loadedRange,
              highlightedNodeId: windowModel.highlightedNodeId,
              onSelectNode: { node in
                windowModel.jumpToNode(node, totalCount: messages.count, scrollProxy: proxy)
              }
            )
          }
          .onAppear {
            windowModel.sync(
              threadId: model.selectedThreadId ?? "",
              messages: messages,
              isStreaming: model.busy
            )
          }
          .onChange(of: model.selectedThreadId) { nextId in
            windowModel.sync(
              threadId: nextId ?? "",
              messages: messages,
              isStreaming: model.busy
            )
          }
          .onChange(of: messages.count) { _ in
            windowModel.sync(
              threadId: model.selectedThreadId ?? "",
              messages: messages,
              isStreaming: model.busy
            )
            guard windowModel.isAnchoredToTail || model.busy else { return }
            if model.busy {
              proxy.scrollTo(AnyHashable("streaming"), anchor: .bottom)
            } else if let lastId = messages.last?.id {
              proxy.scrollTo(AnyHashable(lastId), anchor: .bottom)
            }
          }
          .onReceive(NotificationCenter.default.publisher(for: .forgeReturnToMessage)) { note in
            guard let targetId = note.object as? String, !targetId.isEmpty else { return }
            guard let idx = messages.firstIndex(where: { $0.id == targetId }) else { return }
            if windowModel.loadedRange.contains(idx) {
              proxy.scrollTo(AnyHashable(targetId), anchor: .center)
            } else {
              let node = ConversationKeyNode(
                id: targetId,
                messageIndex: idx,
                kind: messages[idx].role == "user" ? .userTurn : .taskMilestone,
                summary: "",
                toolCount: 0,
                createdAt: messages[idx].createdAt
              )
              windowModel.jumpToNode(node, totalCount: messages.count, scrollProxy: proxy)
            }
          }
          .onChange(of: pendingDecisionCards.count) { count in
            guard count > 0 else { return }
            proxy.scrollTo(AnyHashable("decisions"), anchor: .bottom)
          }
          .onChange(of: model.busy) {
            if $0 { proxy.scrollTo(AnyHashable("streaming"), anchor: .bottom) }
          }
          .onChange(of: model.liveActivity?.events?.count ?? 0) { _ in
            if model.busy { proxy.scrollTo(AnyHashable("streaming"), anchor: .bottom) }
          }
        }
      }

      if !activeAutopilotItems.isEmpty {
        BotParallelActivityBarView(activeItems: activeAutopilotItems)
          .frame(maxWidth: 740)
          .padding(.horizontal, 24)
          .padding(.top, 6)
          .frame(maxWidth: .infinity)
      }

      BotComposerPanel(
        model: model,
        clientMode: $clientMode,
        showRoutingPopover: $showRoutingPopover,
        showProjectPopover: $showProjectPopover,
        onChooseContextFiles: onChooseContextFiles,
        onChooseImages: onChooseImages
      )
      .frame(maxWidth: 740)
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
    .animation(reduceMotion ? nil : ForgeTheme.interactiveSpring, value: showRoutingPopover)
    .animation(reduceMotion ? nil : ForgeTheme.interactiveSpring, value: showProjectPopover)
    .task {
      if model.userRequests.isEmpty {
        await model.loadUserRequests()
      }
    }
  }

  // MARK: - Message Rows (Full Engineering Detail)

  @ViewBuilder
  private func messageRow(_ message: ChatMessage, activityItems: [DetaillessActivityItem])
    -> some View
  {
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
              .overlay(
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                  .strokeBorder(
                    theme.semantic.accent.color.opacity(theme.isDark ? 0.22 : 0.12),
                    lineWidth: 0.5
                  )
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
        HStack(alignment: .center, spacing: 5) {
          ForgeIcon(.sparkles, size: 13)
            .foregroundStyle(theme.ink.tertiary.color)
          Text("Forge Agent")
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(theme.ink.secondary.color)
        }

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
          },
          onComponentRepair: { componentId, payloadJSON in
            model.draft =
              "组件 `\(componentId)` 渲染降级，请检查并修复其声明式模板以兼容当前数据结构，保存新版本并刷新组件目录：\n```json\n\(String(payloadJSON.prefix(600)))\n```"
            Task { await model.send() }
          }
        )

        if message.incomplete != true {
          BotComponentSuggestionSection(
            model: model,
            threadID: model.thread?.id,
            message: message,
            extensionHost: extensionHost
          )
        }

        let messageActivityId = BotLiveFeedbackProjection.attributedActivityId(for: message)
        let matchedActivityItem = messageActivityId.flatMap { id in
          activityItems.first(where: { $0.id == id || $0.taskRef == id })
        }

        if let item = matchedActivityItem {
          BotMessageActivityLinkView(
            item: item,
            allItems: activityItems,
            messageId: message.id
          )
        } else if let events = message.activityEvents, !events.isEmpty {
          let toolEvents = events.filter { $0.phase == "tool" }
          if !toolEvents.isEmpty {
            ForgeDisclosureRow(showDivider: false) {
              HStack(spacing: 6) {
                Text("已执行 \(message.toolActivityCount ?? toolEvents.count) 项工具调用")
                  .font(.system(size: 11.5))
                  .foregroundStyle(theme.ink.secondary.color)
                Spacer()
                Button("会话检查器") {
                  inspectorVisible = true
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
            NotificationCenter.default.post(
              name: .forgeOpenActivityPanel,
              object: ForgeActivityOpenRequest(
                itemId: messageActivityId,
                sourceMessageId: message.id
              )
            )
          } label: {
            Text("已执行 \(count) 项工具调用 · 查看活动")
              .font(.system(size: 11))
              .foregroundStyle(theme.ink.tertiary.color)
          }
          .buttonStyle(.plain)
        } else if let summary = BotLiveFeedbackProjection.completedSummaryLine(for: message) {
          HStack(spacing: 6) {
            Text(summary)
              .font(.system(size: 11))
              .foregroundStyle(theme.ink.tertiary.color)
            if let messageActivityId {
              Button("查看进展") {
                NotificationCenter.default.post(
                  name: .forgeOpenActivityPanel,
                  object: ForgeActivityOpenRequest(
                    itemId: messageActivityId,
                    sourceMessageId: message.id
                  )
                )
              }
              .buttonStyle(.plain)
              .font(.system(size: 11, weight: .medium))
              .foregroundStyle(theme.ink.secondary.color)
            }
          }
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
            Button(message.effectOutcomeUnknown == true ? "核对原执行" : "填入核对指令") {
              _ = model.prepareInterruptedTurnReview(message)
            }
            .buttonStyle(.forgeSecondary)
            .disabled(model.busy || model.thread?.messages.last?.id != message.id)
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
        Text(model.liveActivity?.lastActivity ?? model.liveActivity?.phase ?? "处理中…")
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
          .lineLimit(1)
        Button("查看活动") {
          NotificationCenter.default.post(
            name: .forgeOpenActivityPanel,
            object: model.thread?.requirementId
          )
        }
        .buttonStyle(.forgeGhost)
      }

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
          },
          onComponentRepair: { componentId, payloadJSON in
            model.draft =
              "组件 `\(componentId)` 渲染降级，请检查并修复其声明式模板以兼容当前数据结构，保存新版本并刷新组件目录：\n```json\n\(String(payloadJSON.prefix(600)))\n```"
            Task { await model.send() }
          }
        )
      }
    }
  }

  // MARK: - Inline Activity Strip

  private var inlineActivityStrip: some View {
    AgentInlineActivityStrip(
      model: model,
      activeAutopilotItems: activeAutopilotItems,
      expanded: $inlineActivityExpanded
    )
  }
}
