import AppKit
import Combine
import ForgeBrowserHost
import ForgeExtensionHost
import SwiftUI

/// Unified Dot / Grok-inspired Detailless Mission surface.
/// Borderless 40pt header, centered 680pt warm canvas, Dot-style greeting & starter pills,
/// hover-only message micro-actions, embedded decision cards, and on-demand `⌘]` Inspector.
struct BotChatView: View {
  let model: NativeWorkspace
  @ObservedObject private var settingsStore: SettingsWorkspaceStore
  @ObservedObject private var userRequestsStatusStore: UserRequestsStatusStore
  @ObservedObject private var executionRegistry: ExecutionSessionRegistry
  @ObservedObject private var automationStore: AutomationWorkspaceStore
  @ObservedObject private var governanceStore: WorkflowGovernanceStore
  @ObservedObject private var botControlStore: RuntimeBotControlStore
  @ObservedObject private var globalActivityStore: GlobalActivityStore
  @ObservedObject private var browserStore = ForgeBrowserStore.shared
  @ObservedObject var extensionHost: ForgeExtensionHostCoordinator
  @Binding var sidebarCollapsed: Bool
  let onChooseContextFiles: () -> Void
  let onChooseImages: () -> Void

  init(
    model: NativeWorkspace,
    extensionHost: ForgeExtensionHostCoordinator,
    sidebarCollapsed: Binding<Bool>,
    onChooseContextFiles: @escaping () -> Void,
    onChooseImages: @escaping () -> Void
  ) {
    self.model = model
    self._settingsStore = ObservedObject(wrappedValue: model.settingsStore)
    self._userRequestsStatusStore = ObservedObject(wrappedValue: model.userRequestsStatusStore)
    self._executionRegistry = ObservedObject(wrappedValue: model.executionRegistry)
    self._automationStore = ObservedObject(wrappedValue: model.automationStore)
    self._governanceStore = ObservedObject(wrappedValue: model.governanceStore)
    self._botControlStore = ObservedObject(wrappedValue: model.runtimeBotControlStore)
    self._globalActivityStore = ObservedObject(wrappedValue: model.globalActivityStore)
    self._extensionHost = ObservedObject(wrappedValue: extensionHost)
    self._sidebarCollapsed = sidebarCollapsed
    self.onChooseContextFiles = onChooseContextFiles
    self.onChooseImages = onChooseImages
  }

  @State private var scopeRevision: UInt64 = 0

  @State private var showRoutingPopover = false
  @State private var showProjectPopover = false
  @State private var showBotSwitcher = false
  @State private var showThreadHistory = false
  @State private var creatingBotSheet = false
  @State private var editingBotSheet: ForgeBotProfile? = nil
  @State private var previewingComponent: ForgeExtensionRegistryEntry? = nil
  @State private var promotingWorkflowDraft: WorkflowPromotionDraft? = nil
  @StateObject private var windowModel = ConversationWindowModel()
  @State private var botSwitcherHovering = false
  @ObservedObject private var botStreamStore = BotStreamStore.shared
  @Namespace private var botStageNamespace
  @Environment(\.forgeTheme) var theme
  @Environment(\.accessibilityReduceMotion) var reduceMotion

  private let contentMaxWidth: CGFloat = 680

  private var messages: [ChatMessage] {
    model.thread?.messages ?? []
  }

  private var pendingDecisionCards: [DetaillessInboxDedupeItem] {
    model.cachedPendingDecisionCards(forBot: model.selectedBotId)
  }

  private var waitingDecisionTasks: [DetaillessActivityItem] {
    model.waitingDecisionTasks(forBot: model.selectedBotId, limit: 5)
  }

  private var inlineSystemItems: [BotInlineSystemItem] {
    botStreamStore.items(for: model.selectedThreadId)
  }

  var unpromotedWorkflowMemories: [RuntimeBotWorkflowMemoryItem] {
    WorkflowMemoryPromotionLookup.deduplicatedCandidates(
      recalled: botControlStore.recalledWorkflowMemories,
      all: botControlStore.workflowMemories,
      catalog: governanceStore.workflowCatalog
    )
    .filter { !$0.isPromoted }
    .map(\.item)
  }

  func openProjectPopover() {
    showProjectPopover = true
  }

  private func openOutcomeConversation(_ requirementId: String) {
    Task { await model.prepareGlobalTaskConversation(requirementId) }
  }

  var body: some View {
    let currentMessages = messages
    let currentPendingDecisionCards = pendingDecisionCards
    let currentWaitingDecisionTasks = waitingDecisionTasks
    let currentInlineSystemItems = inlineSystemItems
    let emptyHero =
      currentMessages.isEmpty && !model.isActiveThreadBusy
      && model.activePendingBotFollowUps.isEmpty
      && currentInlineSystemItems.isEmpty
    let _ = scopeRevision
    let title: String = {
      guard !emptyHero else { return "" }
      let raw = model.thread?.sidebarDisplayTitle.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      return raw.isEmpty ? model.activeBot.name : raw
    }()

    ForgePageShell(
      title: title,
      metaBadge: nil,
      showHeaderDivider: false,
      headerHeight: 44,
      backgroundColor: theme.surfaces.warmCanvas.color,
      leadingExtra: {
      },
      trailing: {
        botHeaderControls(
          hasMessages: !currentMessages.isEmpty,
          hasPendingDecisionCards: !currentPendingDecisionCards.isEmpty || !currentWaitingDecisionTasks.isEmpty,
          sidebarCollapsed: sidebarCollapsed,
          showBotSwitcher: $showBotSwitcher,
          showThreadHistory: $showThreadHistory,
          creatingBotSheet: $creatingBotSheet,
          editingBotSheet: $editingBotSheet,
          botSwitcherHovering: $botSwitcherHovering
        )
        .onChange(of: sidebarCollapsed) { collapsed in
          if !collapsed && showBotSwitcher {
            showBotSwitcher = false
          }
        }
      },
      content: {
        VStack(spacing: 0) {
          if emptyHero {
            let recentThread = model.activeBotThreads.first(where: {
              $0.isArchived != true
                && $0.hasMessages
                && !$0.sidebarDisplayTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            })
            let pendingByBot = Dictionary(
              model.bots.map { ($0.id, model.totalPendingDecisionCount(forBot: $0.id)) },
              uniquingKeysWith: { first, _ in first }
            )
            let allGlobalActivityItems = model.globalActivityItems
            let activeGoalsCount = allGlobalActivityItems.filter { $0.status == .running || $0.status == .waitingDecision }.count
            let pulseOutcomes = MissionOutcomesPulseLogic.prioritize(allGlobalActivityItems, limit: 3)
            let dedupedHero = MissionLiveStatusRibbonLogic.deduplicateEmptyHero(
              pulseItems: pulseOutcomes,
              runningGoals: allGlobalActivityItems.filter { $0.status == .running },
              waitingDecisionTasks: currentWaitingDecisionTasks
            )
            let pendingMemories = unpromotedWorkflowMemories
            VStack(spacing: 18) {
              Spacer(minLength: 12)
              MissionCommandStripView(
                bots: model.bots, selectedBotId: model.selectedBotId,
                runningBotIds: model.runningBotIds, pendingDecisionCountByBot: pendingByBot,
                activeGoalsCount: activeGoalsCount, pendingFlywheelCount: pendingMemories.count,
                desktopComputerUseState: executionRegistry.activeComputerUseLockState(),
                onSelectBot: { model.selectBot($0) },
                onOpenGoals: { ForgeWindowRouter.shared.navigate(to: .requirements) },
                onOpenFlywheel: { ForgeWindowRouter.shared.navigate(to: .workflows) },
                onToggleBrowserTakeover: { ForgeWindowRouter.shared.send(.toggleBrowserSplit) },
                onOpenDesktopTakeover: { ForgeWindowRouter.shared.openActivityPanel(itemId: nil) }
              )
              .frame(maxWidth: contentMaxWidth).padding(.horizontal, 24)
              if !pulseOutcomes.isEmpty {
                MissionOutcomesPulseView(
                  items: pulseOutcomes,
                  summary: MissionOutcomesPulseLogic.summarize(allGlobalActivityItems),
                  onOpenItem: { openOutcomeConversation($0.requirementId) },
                  onViewAllGoals: { ForgeWindowRouter.shared.navigate(to: .requirements) }
                )
                .frame(maxWidth: contentMaxWidth).padding(.horizontal, 24)
              }
              BotEmptyHeroView(
                activeContextName: model.semanticProject?.displayName ?? model.project?.displayName ?? model.projects.first?.displayName,
                recentThreadTitle: recentThread?.sidebarDisplayTitle, recentThreadId: recentThread?.id,
                isTyping: !model.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                mascotStyle: model.activeBotMascotStyle, namespace: botStageNamespace,
                pendingDecisionCards: currentPendingDecisionCards,
                waitingDecisionTasks: dedupedHero.waitingDecisionTasks,
                browserHandoffTabs: browserStore.pendingHandoffTabs,
                unpromotedWorkflowMemories: pendingMemories,
                runningGoals: dedupedHero.runningGoals,
                onSelectStarter: { model.draft = $0 }, onSendStarter: { sendPromptInBot($0) },
                onQuoteDecisionCard: { card in
                  let req = card.primaryRequest
                  model.composerState.quoteDecision(BotQuotedDecision(
                    id: req.requestId, title: req.title, projectName: nil,
                    summary: req.summary.isEmpty ? req.localizedActionRequired : req.summary,
                    requirementId: req.targetRequirementId, requestId: req.requestId
                  ))
                },
                onHandleWaitingTask: { task in Task { await model.prepareGlobalTaskConversation(task.requirementId) } },
                onOpenBrowserHandoff: { tabId in
                  ForgeBrowserStore.shared.selectTab(tabId)
                  ForgeWindowRouter.shared.send(.openBrowserPane(ForgeBrowserPaneRequest(action: .open)))
                },
                onOpenWorkflowMemory: { memory in promotingWorkflowDraft = .fromWorkflowMemory(memory) },
                onOpenRunningGoal: { openOutcomeConversation($0.requirementId) }
              )
              .frame(maxWidth: contentMaxWidth)
              .padding(.horizontal, 24)

              coldStartReadinessCard
                .frame(maxWidth: contentMaxWidth)
                .padding(.horizontal, 24)

              composerDock
                .matchedGeometryEffect(id: "bot.composer.dock", in: botStageNamespace)
                .frame(maxWidth: contentMaxWidth)
                .padding(.horizontal, 24)
              Spacer(minLength: 24)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
          } else {
            MissionLiveStatusRibbon.make(model: model)
            ScrollViewReader { proxy in
              ForgeScrollView(
                onReachTopBoundary: {
                  windowModel.loadOlderSegment(
                    totalCount: messages.count, messages: messages, scrollProxy: proxy)
                },
                onReachBottomBoundary: {
                  windowModel.loadNewerSegment(totalCount: messages.count)
                  windowModel.markNearBottom()
                },
                onScrollProgress: { progress in
                  windowModel.updateReadingProgress(progress, totalCount: messages.count)
                }
              ) {
                LazyVStack(alignment: .leading, spacing: 28) {
                  let visibleMessages = Array(windowModel.visibleSlice(from: currentMessages))
                  let hiddenBefore = windowModel.loadedRange.lowerBound
                  let hiddenAfter = max(
                    0, currentMessages.count - windowModel.loadedRange.upperBound)
                  let visibleIds = Set(visibleMessages.map(\.id))
                  let (leadingCards, anchoredByMessageId, trailingCards):
                    (
                      [BotInlineSystemItem], [String: [BotInlineSystemItem]], [BotInlineSystemItem]
                    ) = {
                      var leading: [BotInlineSystemItem] = []
                      var anchored: [String: [BotInlineSystemItem]] = [:]
                      var trailing: [BotInlineSystemItem] = []
                      for item in currentInlineSystemItems {
                        if let afterId = item.afterMessageId {
                          if visibleIds.contains(afterId) {
                            anchored[afterId, default: []].append(item)
                          } else {
                            trailing.append(item)
                          }
                        } else if hiddenBefore == 0 {
                          leading.append(item)
                        }
                      }
                      return (leading, anchored, trailing)
                    }()
                  let hiddenSummary = windowModel.hiddenHistorySummary(totalCount: currentMessages.count)
                  ConversationSegmentTopPill(
                    hiddenBefore: hiddenBefore,
                    warmSummary: hiddenSummary.warm,
                    coldSummary: hiddenSummary.cold
                  ) {
                    windowModel.loadOlderSegment(
                      totalCount: currentMessages.count, messages: currentMessages,
                      scrollProxy: proxy)
                  }
                  ForEach(Array(leadingCards.enumerated()), id: \.element.id) { cardIdx, card in
                    BotInlineSystemCardView(
                      item: card,
                      showAvatar: cardIdx == 0,
                      context: model.inlineCardContext(for: card)
                    )
                    .id(card.id)
                  }
                  ForEach(Array(visibleMessages.enumerated()), id: \.element.id) { idx, message in
                    let prevMessage = idx > 0 ? visibleMessages[idx - 1] : nil
                    let prevEndedWithBotCard: Bool = {
                      if let prev = prevMessage {
                        return !(anchoredByMessageId[prev.id]?.isEmpty ?? true)
                      }
                      return !leadingCards.isEmpty
                    }()
                    let showAvatar: Bool = {
                      if message.role == "assistant" {
                        if prevEndedWithBotCard { return false }
                        return prevMessage?.role != "assistant"
                      }
                      return prevMessage?.role != message.role
                    }()
                    if message.role == "user" {
                      BotUserMessageRow(
                        message: message,
                        showAvatar: showAvatar,
                        onReedit: { model.reeditMessage(message) }
                      )
                      .id(message.id)
                    } else {
                      let isLastMsg = idx == visibleMessages.count - 1 && !model.isActiveThreadBusy
                      BotAssistantMessageRow(
                        model: model,
                        extensionHost: extensionHost,
                        message: message,
                        botName: model.activeBot.name,
                        mascotStyle: model.activeBotMascotStyle,
                        threadID: model.selectedThreadId,
                        showAvatar: showAvatar,
                        isLatestAssistant: isLastMsg,
                        isBusy: model.isActiveThreadBusy,
                        isLastMessageInThread: currentMessages.last?.id == message.id,
                        hasPendingDecision: isLastMsg && !currentPendingDecisionCards.isEmpty,
                        onPreviewComponent: { previewingComponent = $0 }
                      )
                      .id(message.id)
                    }

                    if let anchoredCards = anchoredByMessageId[message.id] {
                      ForEach(Array(anchoredCards.enumerated()), id: \.element.id) { cardIdx, card in
                        BotInlineSystemCardView(
                          item: card,
                          showAvatar: cardIdx == 0 && message.role != "assistant",
                          context: model.inlineCardContext(for: card)
                        )
                        .id(card.id)
                      }
                    }
                  }

                  let lastMsgIsAssistant = visibleMessages.last?.role == "assistant"
                  let lastMsgHasCards = visibleMessages.last.map { !(anchoredByMessageId[$0.id]?.isEmpty ?? true) } ?? false
                  ForEach(Array(trailingCards.enumerated()), id: \.element.id) { cardIdx, card in
                    BotInlineSystemCardView(
                      item: card,
                      showAvatar: cardIdx == 0 && !lastMsgIsAssistant && !lastMsgHasCards,
                      context: model.inlineCardContext(for: card)
                    )
                    .id(card.id)
                  }

                  ConversationSegmentBottomBar(
                    hiddenAfter: hiddenAfter,
                    onLoadNewer: {
                      windowModel.loadNewerSegment(totalCount: currentMessages.count)
                    },
                    onJumpLatest: {
                      windowModel.jumpToLatest(
                        totalCount: currentMessages.count, scrollProxy: proxy,
                        lastMessageId: currentMessages.last?.id)
                    }
                  )

                  if windowModel.isAnchoredToTail && model.isActiveThreadBusy {
                    BotStreamingRowView(
                      botName: model.activeBot.name, requirementId: model.thread?.requirementId,
                      selectReply: { model.draft = $0 }, handleAction: { model.handleExtensionAction(action: $0, payload: $1) },
                      invoke: { try await model.invokeExtensionHostBridge(actionName: $0, params: $1) },
                      onComponentRepair: { id, payload in
                        model.draft = L10n.t("botAssistantRow.componentFallbackPrompt", id, String(payload.prefix(500)))
                        Task { await model.sendOrAppendInBot() }
                      },
                      onStopAndTakeOver: { Task { await model.cancel() } },
                      mascotStyle: model.activeBotMascotStyle, streamState: model.streamState(for: model.selectedThreadId),
                      extensionHost: extensionHost, hasPendingDecision: !currentPendingDecisionCards.isEmpty, namespace: botStageNamespace
                    )
                    .id("streaming")
                  }

                  ForEach(model.activePendingBotFollowUps) { queued in
                    VStack(alignment: .trailing, spacing: 4) {
                      HStack {
                        Spacer(minLength: 56)
                        Text(queued.text)
                          .font(.system(size: 14))
                          .lineSpacing(3)
                          .foregroundStyle(theme.ink.primary.color.opacity(0.85))
                          .padding(.horizontal, 16)
                          .padding(.vertical, 11)
                          .background(
                            theme.surfaces.userBubble.color.opacity(0.75),
                            in: RoundedRectangle(cornerRadius: 18, style: .continuous)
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

                  if windowModel.isAnchoredToTail {
                    if !currentPendingDecisionCards.isEmpty
                      || !currentWaitingDecisionTasks.isEmpty
                      || !botStreamStore.decisionReceipts(forBot: model.selectedBotId).isEmpty
                    {
                      BotDecisionCardsSection(
                        model: model,
                        botId: model.selectedBotId,
                        botName: model.activeBot.name,
                        botMascotStyle: model.activeBotMascotStyle,
                        pendingDecisionCards: currentPendingDecisionCards,
                        waitingDecisionTasks: currentWaitingDecisionTasks,
                        isBotMode: true,
                        compactCollapsedByDefault: !(currentMessages.isEmpty && currentInlineSystemItems.isEmpty)
                      )
                      .id("decisions")
                    }
                  }

                  Color.clear
                    .frame(height: 1)
                    .id("bot-stream-tail")
                }
                .frame(maxWidth: contentMaxWidth, alignment: .leading)
                .padding(.horizontal, 24)
                .padding(.top, 16)
                .padding(.bottom, 108)
                .frame(maxWidth: .infinity)
              }
              .overlay(alignment: .leading) {
                GeometryReader { scrollGeo in
                  if scrollGeo.size.width >= 560 {
                    ConversationMinimapView(
                      nodes: windowModel.keyNodes,
                      loadedRange: windowModel.loadedRange,
                      highlightedNodeId: windowModel.highlightedNodeId,
                      readingNodeId: windowModel.readingNodeId,
                      onSelectNode: { node in
                        windowModel.jumpToNode(node, totalCount: messages.count, scrollProxy: proxy)
                      }
                    )
                    .frame(maxHeight: .infinity, alignment: .center)
                  }
                }
              }
              .overlay(alignment: .bottom) {
                if windowModel.showsJumpToLatest {
                  BotJumpToLatestPill(
                    isStreaming: model.isActiveThreadBusy,
                    hiddenAfter: max(0, currentMessages.count - windowModel.loadedRange.upperBound)
                  ) {
                    windowModel.jumpToLatest(totalCount: currentMessages.count, scrollProxy: proxy, lastMessageId: "bot-stream-tail")
                  }
                  .padding(.bottom, 12)
                  .transition(reduceMotion ? .opacity : .move(edge: .bottom).combined(with: .opacity))
                }
              }
              .onReceive(
                model.streamState(for: model.selectedThreadId).$streamedAnswer
                  .throttle(for: .milliseconds(140), scheduler: RunLoop.main, latest: true)
              ) { answer in
                guard !answer.isEmpty, model.isActiveThreadBusy, windowModel.isNearBottom, windowModel.isAnchoredToTail else { return }
                scrollToStreamTail(proxy, animated: false)
              }
              .onAppear {
                windowModel.sync(threadId: model.selectedThreadId ?? "", messages: messages, isStreaming: model.isActiveThreadBusy)
                if !messages.isEmpty || !currentInlineSystemItems.isEmpty { scrollToStreamTail(proxy, animated: false) }
              }
              .onChange(of: model.selectedThreadId) { nextId in
                windowModel.sync(threadId: nextId ?? "", messages: messages, isStreaming: model.isActiveThreadBusy)
                if !messages.isEmpty || !currentInlineSystemItems.isEmpty { scrollToStreamTail(proxy, animated: false) }
              }
              .onChange(of: messages.count) { _ in
                windowModel.sync(threadId: model.selectedThreadId ?? "", messages: messages, isStreaming: model.isActiveThreadBusy)
                let userJustSent = messages.last?.role == "user"
                guard userJustSent || (windowModel.isNearBottom && windowModel.isAnchoredToTail) else { return }
                if userJustSent { windowModel.markNearBottom() }
                scrollToStreamTail(proxy)
              }
              .onChange(of: currentInlineSystemItems.count) { _ in
                guard !currentInlineSystemItems.isEmpty else { return }
                scrollToStreamTail(proxy)
              }
              .onChange(of: model.records.count) { _ in
                guard !currentInlineSystemItems.isEmpty, windowModel.isAnchoredToTail else { return }
                scrollToStreamTail(proxy)
              }
              .onReceive(ForgeWindowRouter.shared.routes) { route in
                if case .returnToMessage(let targetId) = route, !targetId.isEmpty {
                  windowModel.jumpToMessageId(targetId, in: messages, scrollProxy: proxy)
                }
              }
              .onChange(of: currentPendingDecisionCards.count) { count in
                guard count > 0, windowModel.isAnchoredToTail else { return }
                scrollToStreamTail(proxy)
              }
              .onChange(of: model.isActiveThreadBusy) { activeBusy in
                if activeBusy {
                  scrollToStreamTail(proxy)
                } else {
                  if windowModel.isAnchoredToTail {
                    scrollToStreamTail(proxy)
                  }
                  if !model.activePendingBotFollowUps.isEmpty {
                    drainFollowUpIfReady()
                  }
                }
              }
              .onChange(of: model.activePendingBotFollowUps.count) { _ in
                guard !model.activePendingBotFollowUps.isEmpty else { return }
                scrollToStreamTail(proxy)
              }
            }
          }

          if !emptyHero {
            if !model.selectedProviderReady {
              coldStartReadinessCard
                .frame(maxWidth: contentMaxWidth)
                .padding(.horizontal, 24)
                .padding(.top, 4)
            }
            composerDock
              .matchedGeometryEffect(id: "bot.composer.dock", in: botStageNamespace)
              .frame(maxWidth: contentMaxWidth)
              .padding(.horizontal, 24)
              .padding(.bottom, 22)
              .padding(.top, 8)
              .frame(maxWidth: .infinity)
          }
        }
        .animation(reduceMotion ? nil : ForgeTheme.interactiveSpring, value: emptyHero)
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
          if model.userRequests.isEmpty { await model.loadUserRequests(includeAllProjects: true) }
          await model.loadGlobalActivityIfNeeded()
          async let memories: Void = botControlStore.refreshWorkflowMemoriesAsync()
          async let governance: Void = model.loadWorkflowGovernance()
          _ = await (memories, governance)
        }
        .sheet(isPresented: $creatingBotSheet) {
          BotEditorSheet(
            input: BotEditorInput(
              bots: model.bots, apiProfiles: model.localApiSettings?.profiles ?? [],
              codexSignedIn: model.codexChatgptStatus?.signedIn == true, projects: model.projects
            ),
            editingBot: nil, onSave: { _ = model.createBot(from: $0) },
            onDismiss: { creatingBotSheet = false }
          )
        }
        .sheet(item: $previewingComponent) { entry in
          ForgeInstalledComponentPreview(
            entry: entry, manifest: extensionHost.componentsByID[entry.id],
            onAskBotRepair: { prompt in previewingComponent = nil; sendPromptInBot(prompt) }
          )
        }
        .sheet(item: $promotingWorkflowDraft) { draft in
          WorkflowPromotionSheet(
            model: model, draft: draft,
            onPromoteInBot: { prompt in promotingWorkflowDraft = nil; sendPromptInBot(prompt) },
            onOpenExistingCanvas: { wfId in promotingWorkflowDraft = nil; ForgeWindowRouter.shared.openWorkflowCanvas(workflowId: wfId) },
            onPromoted: { _, scheduleAttached in
              Task {
                await botControlStore.refreshWorkflowMemoriesAsync()
                if scheduleAttached { await model.loadSchedulePage() }
              }
            }
          )
        }
        .onReceive(scopeRevisionPublisher) { _ in scopeRevision &+= 1 }
        .sheet(item: $editingBotSheet) { bot in
          BotEditorSheet(
            input: BotEditorInput(
              bots: model.bots, apiProfiles: model.localApiSettings?.profiles ?? [],
              codexSignedIn: model.codexChatgptStatus?.signedIn == true, projects: model.projects
            ),
            editingBot: bot, onSave: { model.updateBot(bot.id, from: $0) },
            onDelete: { model.deleteBot(bot.id) }, onDismiss: { editingBotSheet = nil }
          )
        }
      }
    )
  }

  private var scopeRevisionPublisher: AnyPublisher<Void, Never> {
    Publishers.MergeMany([
      model.$threads.dropFirst().map { _ in () }.eraseToAnyPublisher(),
      model.$selectedThreadId.dropFirst().map { _ in () }.eraseToAnyPublisher(),
      model.$bots.dropFirst().map { _ in () }.eraseToAnyPublisher(),
      model.$selectedBotId.dropFirst().map { _ in () }.eraseToAnyPublisher(),
      model.$projects.dropFirst().map { _ in () }.eraseToAnyPublisher(),
      model.$semanticProjects.dropFirst().map { _ in () }.eraseToAnyPublisher(),
      model.$selectedProjectId.dropFirst().map { _ in () }.eraseToAnyPublisher(),
      model.$repoId.dropFirst().map { _ in () }.eraseToAnyPublisher(),
      model.$records.dropFirst().map { _ in () }.eraseToAnyPublisher(),
      model.composerState.$text
        .map { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        .removeDuplicates().dropFirst().map { _ in () }.eraseToAnyPublisher(),
    ])
    .receive(on: RunLoop.main)
    .eraseToAnyPublisher()
  }

  private func scrollToStreamTail(_ proxy: ScrollViewProxy, animated: Bool = true) {
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.06) {
      if !animated || reduceMotion {
        proxy.scrollTo("bot-stream-tail", anchor: .bottom)
      } else {
        withAnimation(.easeOut(duration: 0.18)) {
          proxy.scrollTo("bot-stream-tail", anchor: .bottom)
        }
      }
    }
  }

  private var composerDock: some View {
    BotComposerPanel(
      model: model,
      showRoutingPopover: $showRoutingPopover,
      showProjectPopover: $showProjectPopover,
      onChooseContextFiles: onChooseContextFiles,
      onChooseImages: onChooseImages
    )
  }

  private func sendPromptInBot(_ prompt: String) {
    model.draft = prompt
    Task { await model.sendOrAppendInBot() }
  }

  private func drainFollowUpIfReady() {
    Task { await model.drainNextBotFollowUpIfReady() }
  }
}
