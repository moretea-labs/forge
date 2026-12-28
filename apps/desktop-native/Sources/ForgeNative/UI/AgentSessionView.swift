import AppKit
import Combine
import ForgeExtensionHost
import SwiftUI

/// Linear + Cursor/Codex-inspired structured Agent Workbench (`clientMode == .agent`).
/// 44pt single-row header, full tool-call disclosure rows, execution trace, model/timing/token metadata,
/// inline & parallel activity strips, and on-demand trailing Inspector (`⌘]`).
struct AgentSessionView: View {
  let model: NativeWorkspace
  @ObservedObject private var settingsStore: SettingsWorkspaceStore
  @ObservedObject private var navigationStore: NavigationAndSearchStore
  @ObservedObject private var automationStore: AutomationWorkspaceStore
  @ObservedObject private var userRequestsStatusStore: UserRequestsStatusStore
  @ObservedObject private var executionRegistry: ExecutionSessionRegistry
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
    self.model = model
    self._settingsStore = ObservedObject(wrappedValue: model.settingsStore)
    self._navigationStore = ObservedObject(wrappedValue: model.navigationStore)
    self._automationStore = ObservedObject(wrappedValue: model.automationStore)
    self._userRequestsStatusStore = ObservedObject(wrappedValue: model.userRequestsStatusStore)
    self._executionRegistry = ObservedObject(wrappedValue: model.executionRegistry)
    self._extensionHost = ObservedObject(wrappedValue: extensionHost)
    self._sidebarCollapsed = sidebarCollapsed
    self._inspectorVisible = inspectorVisible
    self._clientMode = clientMode
    self.onChooseContextFiles = onChooseContextFiles
    self.onChooseImages = onChooseImages
  }

  @State private var scopeRevision: UInt64 = 0

  @SceneStorage("forge.v4.inspectorRailWidth") private var inspectorRailWidth: Double = ForgePaneWidthSpec.inspector.defaultWidth
  @State private var inspectorTab: BotInspectorTab = .progress
  @State private var inlineActivityExpanded = false
  @State private var copiedMessageId: String?
  @State private var showRoutingPopover = false
  @State private var showProjectPopover = false
  @StateObject private var windowModel = ConversationWindowModel()
  @Environment(\.forgeTheme) var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var currentThreadId: String? {
    model.selectedThreadId
  }

  var isCurrentThreadRunning: Bool {
    executionRegistry.isRunning(threadId: currentThreadId)
  }

  private var currentPendingFollowUps: [ForgeBotFollowUpItem] {
    executionRegistry.pendingFollowUps(forBot: model.selectedBotId, threadId: currentThreadId)
  }

  private var statusTone: ForgeNeutralTone {
    if isCurrentThreadRunning { return .caution }
    if model.selectedProviderReady { return .positive }
    return .neutral
  }

  private var headerTitle: String {
    let threadTitle = model.thread?.title.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let projectName = model.semanticProject?.displayName ?? model.project?.displayName
    if let projectName, !projectName.isEmpty {
      return threadTitle.isEmpty ? projectName : "\(projectName) · \(threadTitle)"
    }
    return threadTitle.isEmpty ? L10n.t("chat.model.newSession") : threadTitle
  }

  var body: some View {
    let _ = scopeRevision
    let activeThreadId = currentThreadId
    let threadRunning = executionRegistry.isRunning(threadId: activeThreadId)
    let streamState = executionRegistry.streamState(for: activeThreadId)
    let currentMessages = model.thread?.messages ?? []
    let currentPendingDecisionCards = model.cachedPendingDecisionCards(forBot: model.selectedBotId)
    let currentInlineSystemItems = BotStreamStore.shared.items(for: activeThreadId)
    let currentActivityItems = model.cachedScopedActivityItems
    let currentActiveAutopilotItems = currentActivityItems.filter {
      $0.actuallyRunning || $0.status == .waitingDecision || $0.status == .blocked
    }
    ForgePageShell(
      title: headerTitle,
      statusPill: threadRunning ? (status: .running, detail: streamState.liveActivity?.phase) : nil,
      metaBadge: threadRunning ? nil : (statusTone, model.agentWorkspaceStatusLabel),
      showHeaderDivider: true,
      headerHeight: 44,
      leadingExtra: {
        if let anchor = navigationStore.botReturnAnchor {
          AgentReturnToBotPill(botName: anchor.botName) {
            navigationStore.botReturnAnchor = nil
            model.selectBot(anchor.botId)
            if let tid = anchor.threadId { model.selectThread(tid) }
            withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) { clientMode = .bot }
            if let mid = anchor.messageId {
              ForgeWindowRouter.shared.send(.returnToMessage(mid))
            }
          }
        }
      },
      trailing: {
        HStack(spacing: 6) {
          ForgeSegmentedControl(
            options: ForgeClientMode.allCases,
            selection: $clientMode,
            title: { $0.rawValue }
          )
          .help(L10n.t("agentSession.toggleBotAgentMode"))
          .accessibilityIdentifier("agent.header.modeToggle")

          BrowserPaneHeaderToggleButton()
          ForgeFlatIconButton(
            systemName: "sidebar.right",
            helpText: inspectorVisible ? L10n.t("agentSession.collapseInspector") : L10n.t("agentSession.expandInspector")
          ) {
            withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
              inspectorVisible.toggle()
            }
          }
          .accessibilityIdentifier("agent.header.inspectorToggle")
        }
      },
      content: {
        GeometryReader { proxy in
          let containerWidth = Double(max(proxy.size.width, 360))
          let maxInspectorWidth = ForgePaneLayoutState.dynamicMaxWidth(
            for: .inspector,
            containerWidth: containerWidth,
            reservedOtherWidth: 0
          )
          let activeInspectorWidth = ForgePaneLayoutState.clampedWidth(
            raw: inspectorRailWidth,
            spec: .inspector,
            containerWidth: containerWidth,
            reservedOtherWidth: 0
          )
          HStack(spacing: 0) {
            conversationColumn(
              threadId: activeThreadId, isThreadRunning: threadRunning, streamState: streamState,
              messages: currentMessages, pendingDecisionCards: currentPendingDecisionCards,
              inlineSystemItems: currentInlineSystemItems,
              activityItems: currentActivityItems, activeAutopilotItems: currentActiveAutopilotItems
            )
            .frame(minWidth: min(CGFloat(ForgePaneLayoutState.centerMinWidth), proxy.size.width), maxWidth: .infinity, maxHeight: .infinity)
            .layoutPriority(1)

            if inspectorVisible {
              ForgeSplitHandle(
                width: $inspectorRailWidth,
                edge: .leading,
                spec: .inspector,
                dynamicMaxWidth: maxInspectorWidth,
                tooltipKey: "inspector.resizeHint"
              )
              BotInspectorPanel(
                model: model,
                extensionHost: extensionHost,
                inspectorVisible: $inspectorVisible,
                inspectorTab: $inspectorTab,
                messages: currentMessages,
                activeAutopilotItems: currentActiveAutopilotItems,
                onChooseImages: onChooseImages,
                onChooseContextFiles: onChooseContextFiles
              )
              .frame(width: activeInspectorWidth)
              .frame(maxHeight: .infinity)
              .transition(reduceMotion ? .identity : .move(edge: .trailing).combined(with: .opacity))
            }
          }
          .animation(reduceMotion ? nil : ForgeTheme.interactiveSpring, value: inspectorVisible)
        }
      }
    )
    .onReceive(
      Publishers.MergeMany([
        model.$threads.dropFirst().map { _ in () }.eraseToAnyPublisher(),
        model.$selectedThreadId.dropFirst().map { _ in () }.eraseToAnyPublisher(),
        model.$selectedBotId.dropFirst().map { _ in () }.eraseToAnyPublisher(),
        model.$projects.dropFirst().map { _ in () }.eraseToAnyPublisher(),
        model.$semanticProjects.dropFirst().map { _ in () }.eraseToAnyPublisher(),
        model.$selectedProjectId.dropFirst().map { _ in () }.eraseToAnyPublisher(),
        model.$repoId.dropFirst().map { _ in () }.eraseToAnyPublisher(),
        model.$records.dropFirst().map { _ in () }.eraseToAnyPublisher(),
        model.settingsStore.objectWillChange.map { _ in () }.eraseToAnyPublisher(),
      ]).receive(on: RunLoop.main)
    ) { _ in scopeRevision &+= 1 }
    .onReceive(
      streamState.$liveActivity
        .dropFirst()
        .map { activity in
          "\(activity?.phase ?? "")|\(activity?.events?.count ?? 0)"
        }
        .removeDuplicates()
        .receive(on: RunLoop.main)
    ) { _ in scopeRevision &+= 1 }
    .onReceive(
      BotStreamStore.shared.$inlineItemsByThread
        .dropFirst()
        .map { itemsByThread -> [String] in
          guard let tid = activeThreadId, let items = itemsByThread[tid] else { return [] }
          return items.map {
            "\($0.id)|\($0.isCollapsed)|\($0.isBypassedToLLM)|\($0.resolvedSummary ?? "")"
          }
        }
        .removeDuplicates()
        .receive(on: RunLoop.main)
    ) { _ in scopeRevision &+= 1 }
    .onReceive(
      BotStreamStore.shared.$decisionReceiptsByBot
        .dropFirst()
        .map { receiptsByBot -> [String] in
          (receiptsByBot[model.selectedBotId] ?? []).map(\.id)
        }
        .removeDuplicates()
        .receive(on: RunLoop.main)
    ) { _ in scopeRevision &+= 1 }
  }

  // MARK: - Conversation Column

  private func conversationColumn(
    threadId: String?, isThreadRunning: Bool, streamState: AgentStreamState,
    messages: [ChatMessage], pendingDecisionCards: [DetaillessInboxDedupeItem],
    inlineSystemItems: [BotInlineSystemItem],
    activityItems: [DetaillessActivityItem], activeAutopilotItems: [DetaillessActivityItem]
  ) -> some View {
    VStack(spacing: 0) {
      if messages.isEmpty && !isThreadRunning && pendingDecisionCards.isEmpty
        && inlineSystemItems.isEmpty && currentPendingFollowUps.isEmpty
      {
        VStack(spacing: 0) {
          if !activeAutopilotItems.isEmpty {
            inlineActivityStrip(activeAutopilotItems: activeAutopilotItems)
              .frame(maxWidth: 740)
              .padding(.horizontal, 24)
              .padding(.top, 12)
          }

          Spacer(minLength: 24)

          VStack(spacing: 8) {
            ForgeIconBadge(systemName: "terminal", tone: .accent, size: 36)
            Text(L10n.t("agentSession.workbenchReady"))
              .font(.system(size: 15, weight: .semibold))
              .foregroundStyle(theme.ink.primary.color)
            Text(L10n.t("agentSession.workbenchDescription"))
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
              windowModel.loadOlderSegment(
                totalCount: messages.count, messages: messages, scrollProxy: proxy)
            },
            onReachBottomBoundary: {
              windowModel.loadNewerSegment(totalCount: messages.count)
            },
            onScrollProgress: { progress in
              windowModel.updateReadingProgress(progress, totalCount: messages.count)
            }
          ) {
            LazyVStack(alignment: .leading, spacing: 24) {
              if !activeAutopilotItems.isEmpty {
                inlineActivityStrip(activeAutopilotItems: activeAutopilotItems)
              }
              let visibleMessages = Array(windowModel.visibleSlice(from: messages))
              let hiddenBefore = windowModel.loadedRange.lowerBound
              let hiddenAfter = max(0, messages.count - windowModel.loadedRange.upperBound)
              let visibleIds = Set(visibleMessages.map(\.id))
              let (anchoredByMessageId, trailingCards):
                (
                  [String: [BotInlineSystemItem]], [BotInlineSystemItem]
                ) = {
                  var anchored: [String: [BotInlineSystemItem]] = [:]
                  var trailing: [BotInlineSystemItem] = []
                  for item in inlineSystemItems {
                    if let afterId = item.afterMessageId, visibleIds.contains(afterId) {
                      anchored[afterId, default: []].append(item)
                    } else {
                      trailing.append(item)
                    }
                  }
                  return (anchored, trailing)
                }()
              ConversationSegmentTopPill(hiddenBefore: hiddenBefore) {
                windowModel.loadOlderSegment(
                  totalCount: messages.count, messages: messages, scrollProxy: proxy)
              }
              let activityByKey: [String: DetaillessActivityItem] = {
                var map: [String: DetaillessActivityItem] = [:]
                for item in activityItems {
                  if map[item.id] == nil { map[item.id] = item }
                  if !item.taskRef.isEmpty, map[item.taskRef] == nil { map[item.taskRef] = item }
                }
                return map
              }()
              ForEach(visibleMessages, id: \.id) { message in
                messageRow(message, activityItems: activityItems, activityByKey: activityByKey, copiedMessageId: $copiedMessageId)
                  .id(message.id)
                if let anchoredCards = anchoredByMessageId[message.id] {
                  ForEach(anchoredCards) { card in
                    BotInlineSystemCardView(
                      item: card, showAvatar: true, context: model.inlineCardContext(for: card)
                    )
                    .id(card.id)
                  }
                }
              }
              ForEach(trailingCards) { card in
                BotInlineSystemCardView(
                  item: card, showAvatar: true, context: model.inlineCardContext(for: card)
                )
                .id(card.id)
              }
              ConversationSegmentBottomBar(
                hiddenAfter: hiddenAfter,
                onLoadNewer: { windowModel.loadNewerSegment(totalCount: messages.count) },
                onJumpLatest: {
                  windowModel.jumpToLatest(
                    totalCount: messages.count, scrollProxy: proxy, lastMessageId: messages.last?.id
                  )
                }
              )
              if windowModel.isAnchoredToTail {
                if !pendingDecisionCards.isEmpty
                  || !BotStreamStore.shared.decisionReceipts(forBot: model.selectedBotId).isEmpty
                {
                  BotDecisionCardsSection(
                    model: model,
                    botId: model.selectedBotId,
                    botName: model.activeBot.name,
                    botMascotStyle: model.activeBotMascotStyle,
                    pendingDecisionCards: pendingDecisionCards,
                    isBotMode: false
                  )
                  .id("decisions")
                }
                if isThreadRunning {
                  streamingRow(streamState: streamState)
                    .id("streaming")
                }
              }
              ForEach(currentPendingFollowUps) { queued in
                VStack(alignment: .trailing, spacing: 4) {
                  HStack {
                    Spacer(minLength: 48)
                    Text(queued.text)
                      .font(.system(size: 13.5))
                      .foregroundStyle(theme.ink.primary.color.opacity(0.85))
                      .padding(.horizontal, 15)
                      .padding(.vertical, 10)
                      .background(
                        theme.surfaces.userBubble.color.opacity(0.75),
                        in: RoundedRectangle(cornerRadius: 16, style: .continuous)
                      )
                  }
                  HStack(spacing: 4) {
                    Spacer()
                    Circle()
                      .fill(theme.semantic.accent.color.opacity(0.75))
                      .frame(width: 5, height: 5)
                    Text(L10n.t("agentSession.queuedAfterReply"))
                      .font(.system(size: 10.5, weight: .medium))
                      .foregroundStyle(theme.ink.tertiary.color)
                  }
                }
                .id("queued-\(queued.id)")
              }
              Color.clear
                .frame(height: 1)
                .id("agent-stream-tail")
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
              readingNodeId: windowModel.readingNodeId,
              onSelectNode: { node in
                windowModel.jumpToNode(node, totalCount: messages.count, scrollProxy: proxy)
              }
            )
          }
          .onAppear {
            windowModel.sync(
              threadId: threadId ?? "",
              messages: messages,
              isStreaming: isThreadRunning
            )
          }
          .onChange(of: threadId) { nextId in
            windowModel.sync(
              threadId: nextId ?? "",
              messages: messages,
              isStreaming: executionRegistry.isRunning(threadId: nextId)
            )
          }
          .onChange(of: messages.count) { _ in
            windowModel.sync(
              threadId: threadId ?? "",
              messages: messages,
              isStreaming: isThreadRunning
            )
            guard windowModel.isAnchoredToTail || isThreadRunning else { return }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.06) {
              proxy.scrollTo("agent-stream-tail", anchor: .bottom)
            }
          }
          .onReceive(ForgeWindowRouter.shared.routes) { route in
            if case .returnToMessage(let targetId) = route, !targetId.isEmpty {
              windowModel.jumpToMessageId(targetId, in: messages, scrollProxy: proxy)
            }
          }
          .onChange(of: pendingDecisionCards.count) { count in
            guard count > 0, windowModel.isAnchoredToTail else { return }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.06) {
              proxy.scrollTo("agent-stream-tail", anchor: .bottom)
            }
          }
          .onChange(of: isThreadRunning) { isRunning in
            if isRunning || windowModel.isAnchoredToTail {
              DispatchQueue.main.asyncAfter(deadline: .now() + 0.06) {
                proxy.scrollTo("agent-stream-tail", anchor: .bottom)
              }
            }
            if !isRunning && !currentPendingFollowUps.isEmpty {
              Task { await model.drainNextBotFollowUpIfReady() }
            }
          }
          .onChange(of: streamState.liveActivity?.events?.count ?? 0) { _ in
            if isThreadRunning {
              DispatchQueue.main.asyncAfter(deadline: .now() + 0.06) {
                proxy.scrollTo("agent-stream-tail", anchor: .bottom)
              }
            }
          }
        }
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
        await model.loadUserRequests(includeAllProjects: true)
      }
    }
  }

  private func streamingRow(streamState: AgentStreamState) -> some View {
    AgentSessionStreamingRow(
      requirementId: model.thread?.requirementId,
      extensionHost: extensionHost,
      streamState: streamState,
      onReplySelection: { model.draft = $0 },
      onComponentAction: { model.handleExtensionAction(action: $0, payload: $1) },
      onComponentInvoke: { try await model.invokeExtensionHostBridge(actionName: $0, params: $1) },
      onComponentRepair: { componentId, payloadJSON in
        model.draft =
          L10n.t("agentMessageRow.componentFallbackPrompt", "\(componentId)", "\(String(payloadJSON.prefix(600)))")
        Task { await model.send() }
      },
      onStopComputerUse: {
        Task { await model.cancel() }
      }
    )
  }

  // MARK: - Inline Activity Strip

  private func inlineActivityStrip(activeAutopilotItems: [DetaillessActivityItem]) -> some View {
    AgentInlineActivityStrip(
      model: model,
      activeAutopilotItems: activeAutopilotItems,
      expanded: $inlineActivityExpanded
    )
  }
}
