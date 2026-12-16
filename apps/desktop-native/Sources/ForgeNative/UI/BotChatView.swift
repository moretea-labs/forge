import AppKit
import ForgeExtensionHost
import SwiftUI

/// Pure Dot / Grok-inspired Detailless Bot surface (`clientMode == .bot`).
/// Borderless 40pt header, centered 680pt warm canvas, Dot-style greeting & starter pills,
/// hover-only message micro-actions, embedded decision cards, and zero engineering clutter.
struct BotChatView: View {
  @ObservedObject var model: NativeWorkspace
  @ObservedObject var extensionHost: ForgeExtensionHostCoordinator
  @Binding var sidebarCollapsed: Bool
  @Binding var clientMode: ForgeClientMode
  let onChooseContextFiles: () -> Void
  let onChooseImages: () -> Void

  @State private var showRoutingPopover = false
  @State private var showProjectPopover = false
  @State private var showBotSwitcher = false
  @State private var showThreadHistory = false
  @State private var creatingBotSheet = false
  @State private var editingBotSheet: ForgeBotProfile? = nil
  @State private var previewingComponent: ForgeExtensionRegistryEntry? = nil
  @StateObject private var windowModel = ConversationWindowModel()
  @State private var botSwitcherHovering = false
  @ObservedObject private var botStreamStore = BotStreamStore.shared
  @Namespace private var botStageNamespace
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private let contentMaxWidth: CGFloat = 680

  private var messages: [ChatMessage] {
    model.thread?.messages ?? []
  }

  private var pendingDecisionCards: [DetaillessInboxDedupeItem] {
    model.cachedPendingDecisionCards(forBot: model.selectedBotId)
  }

  private var inlineSystemItems: [BotInlineSystemItem] {
    botStreamStore.items(for: model.selectedThreadId)
  }

  var body: some View {
    let currentMessages = messages
    let currentPendingDecisionCards = pendingDecisionCards
    let currentInlineSystemItems = inlineSystemItems
    let emptyHero =
      currentMessages.isEmpty && !model.isActiveThreadBusy
      && model.activePendingBotFollowUps.isEmpty
      && currentInlineSystemItems.isEmpty
    let title: String = {
      guard !emptyHero else { return "" }
      let raw = model.thread?.title.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      return raw.isEmpty ? model.activeBot.name : raw
    }()

    ForgePageShell(
      title: title,
      metaBadge: nil,
      showHeaderDivider: false,
      headerHeight: 40,
      reserveActivityCornerSpace: model.busy
        || model.globalActivityItems.contains {
          $0.actuallyRunning || $0.status == .waitingDecision
        },
      backgroundColor: theme.surfaces.warmCanvas.color,
      leadingExtra: {
      },
      trailing: {
        botHeaderControls(
          hasMessages: !currentMessages.isEmpty,
          hasPendingDecisionCards: !currentPendingDecisionCards.isEmpty
        )
      },
      content: {
        VStack(spacing: 0) {
          if emptyHero {
            let recentThread = model.activeBotThreads.first(where: {
              !$0.messages.isEmpty
                && !$0.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            })
            VStack(spacing: 22) {
              Spacer(minLength: 16)
              BotEmptyHeroView(
                activeContextName: model.semanticProject?.displayName ?? model.project?.displayName
                  ?? model.projects.first?.displayName,
                recentThreadTitle: recentThread?.title,
                recentThreadId: recentThread?.id,
                isTyping: !model.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                mascotStyle: model.activeBotMascotStyle,
                hasConfiguredProvider: model.hasConfiguredModelProvider,
                namespace: botStageNamespace,
                pendingDecisionCards: currentPendingDecisionCards,
                onSelectStarter: { model.draft = $0 },
                onSendStarter: { prompt in
                  model.draft = prompt
                  Task { await model.sendOrAppendInBot() }
                },
                onOpenProviderSetup: {
                  if let threadId = model.ensureActiveThreadForBotInlineCard() {
                    withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
                      _ = BotStreamStore.shared.appendLocalCard(
                        threadId: threadId, afterMessageId: nil, userPrompt: "/provider",
                        match: BotLocalIntentMatch(
                          kind: .providerSetup, confidence: 1.0,
                          matchedRule: "hero:providerSetup", isExplicitSlashCommand: true
                        )
                      )
                    }
                  }
                }
              )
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
                LazyVStack(alignment: .leading, spacing: 28) {
                  let visibleMessages = Array(windowModel.visibleSlice(from: currentMessages))
                  let hiddenBefore = windowModel.loadedRange.lowerBound
                  let hiddenAfter = max(
                    0, currentMessages.count - windowModel.loadedRange.upperBound)
                  let visibleIds = Set(visibleMessages.map(\.id))
                  let (anchoredByMessageId, trailingCards):
                    (
                      [String: [BotInlineSystemItem]], [BotInlineSystemItem]
                    ) = {
                      var anchored: [String: [BotInlineSystemItem]] = [:]
                      var trailing: [BotInlineSystemItem] = []
                      for item in currentInlineSystemItems {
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
                      totalCount: currentMessages.count, messages: currentMessages,
                      scrollProxy: proxy)
                  }
                  ForEach(Array(visibleMessages.enumerated()), id: \.element.id) { idx, message in
                    let prevRole = idx > 0 ? visibleMessages[idx - 1].role : nil
                    let showAvatar = prevRole != message.role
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
                        isBusy: model.busy,
                        isLastMessageInThread: currentMessages.last?.id == message.id,
                        hasPendingDecision: isLastMsg && !currentPendingDecisionCards.isEmpty,
                        onPreviewComponent: { previewingComponent = $0 }
                      )
                      .id(message.id)
                    }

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
                    onLoadNewer: {
                      windowModel.loadNewerSegment(totalCount: currentMessages.count)
                    },
                    onJumpLatest: {
                      windowModel.jumpToLatest(
                        totalCount: currentMessages.count, scrollProxy: proxy,
                        lastMessageId: currentMessages.last?.id)
                    }
                  )

                  if windowModel.isAnchoredToTail {
                    if !currentPendingDecisionCards.isEmpty
                      || !botStreamStore.decisionReceipts(forBot: model.selectedBotId).isEmpty
                    {
                      BotDecisionCardsSection(
                        model: model,
                        botId: model.selectedBotId,
                        botName: model.activeBot.name,
                        botMascotStyle: model.activeBotMascotStyle,
                        pendingDecisionCards: currentPendingDecisionCards,
                        isBotMode: true
                      )
                      .id("decisions")
                    }

                    if model.isActiveThreadBusy {
                      BotStreamingRowView(
                        selectReply: { model.draft = $0 },
                        handleAction: { model.handleExtensionAction(action: $0, payload: $1) },
                        invoke: {
                          try await model.invokeExtensionHostBridge(actionName: $0, params: $1)
                        },
                        mascotStyle: model.activeBotMascotStyle,
                        streamState: model.streamState(for: model.selectedThreadId),
                        extensionHost: extensionHost,
                        hasPendingDecision: !currentPendingDecisionCards.isEmpty,
                        namespace: botStageNamespace
                      )
                      .id("streaming")
                    }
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
                        Text("已追加 · 紧随当前回复送达")
                          .font(.system(size: 10.5, weight: .medium))
                          .foregroundStyle(theme.ink.tertiary.color)
                      }
                    }
                    .id("queued-\(queued.id)")
                  }
                }
                .frame(maxWidth: contentMaxWidth, alignment: .leading)
                .padding(.horizontal, 24)
                .padding(.top, 16)
                .padding(.bottom, 28)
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
                  threadId: model.selectedThreadId ?? "",
                  messages: messages,
                  isStreaming: model.isActiveThreadBusy
                )
              }
              .onChange(of: model.selectedThreadId) { nextId in
                windowModel.sync(
                  threadId: nextId ?? "",
                  messages: messages,
                  isStreaming: model.isActiveThreadBusy
                )
              }
              .onChange(of: messages.count) { _ in
                windowModel.sync(
                  threadId: model.selectedThreadId ?? "",
                  messages: messages,
                  isStreaming: model.isActiveThreadBusy
                )
                guard windowModel.isAnchoredToTail || model.isActiveThreadBusy else { return }
                if model.isActiveThreadBusy {
                  proxy.scrollTo(AnyHashable("streaming"), anchor: .bottom)
                } else if let lastId = messages.last?.id {
                  proxy.scrollTo(AnyHashable(lastId), anchor: .bottom)
                }
              }
              .onReceive(ForgeWindowRouter.shared.routes) { route in
                if case .returnToMessage(let targetId) = route, !targetId.isEmpty {
                  windowModel.jumpToMessageId(targetId, in: messages, scrollProxy: proxy)
                }
              }
              .onChange(of: currentPendingDecisionCards.count) { count in
                guard count > 0 else { return }
                proxy.scrollTo(AnyHashable("decisions"), anchor: .bottom)
              }
              .onChange(of: model.busy) { busy in
                if busy && model.isActiveThreadBusy {
                  proxy.scrollTo(AnyHashable("streaming"), anchor: .bottom)
                } else if !busy && !model.activePendingBotFollowUps.isEmpty {
                  Task { await model.drainNextBotFollowUpIfReady() }
                }
              }
              .onChange(of: model.activePendingBotFollowUps.count) { _ in
                guard let last = model.activePendingBotFollowUps.last else { return }
                proxy.scrollTo(AnyHashable("queued-\(last.id)"), anchor: .bottom)
              }
            }
          }

          if !emptyHero {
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
          if model.userRequests.isEmpty {
            await model.loadUserRequests()
          }
        }
        .sheet(isPresented: $creatingBotSheet) {
          BotEditorSheet(
            input: BotEditorInput(
              bots: model.bots,
              apiProfiles: model.localApiSettings?.profiles ?? [],
              codexSignedIn: model.codexChatgptStatus?.signedIn == true,
              projects: model.projects
            ),
            editingBot: nil,
            onSave: {
              name, style, role, instructions, provider, defaultModel, repoId, workspaceIds in
              _ = model.createBot(
                name: name, mascotStyle: style, roleSummary: role,
                systemInstructions: instructions, defaultProvider: provider,
                defaultModel: defaultModel, defaultRepoId: repoId,
                boundWorkspaceIds: workspaceIds.isEmpty ? nil : workspaceIds
              )
            },
            onDismiss: { creatingBotSheet = false }
          )
        }
        .sheet(item: $previewingComponent) { entry in
          ForgeInstalledComponentPreview(
            entry: entry,
            manifest: extensionHost.componentsByID[entry.id],
            onAskBotRepair: { prompt in
              previewingComponent = nil
              model.draft = prompt
              Task { await model.sendOrAppendInBot() }
            }
          )
        }
        .sheet(item: $editingBotSheet) { bot in
          BotEditorSheet(
            input: BotEditorInput(
              bots: model.bots,
              apiProfiles: model.localApiSettings?.profiles ?? [],
              codexSignedIn: model.codexChatgptStatus?.signedIn == true,
              projects: model.projects
            ),
            editingBot: bot,
            onSave: {
              name, style, role, instructions, provider, defaultModel, repoId, workspaceIds in
              model.updateBot(
                bot.id, name: name, mascotStyle: style, roleSummary: .some(role),
                systemInstructions: .some(instructions), defaultProvider: .some(provider),
                defaultModel: .some(defaultModel), defaultRepoId: .some(repoId),
                boundWorkspaceIds: .some(workspaceIds.isEmpty ? nil : workspaceIds)
              )
            },
            onDelete: { model.deleteBot(bot.id) },
            onDismiss: { editingBotSheet = nil }
          )
        }
      }
    )
  }

  private var composerDock: some View {
    BotComposerPanel(
      model: model,
      clientMode: $clientMode,
      showRoutingPopover: $showRoutingPopover,
      showProjectPopover: $showProjectPopover,
      onChooseContextFiles: onChooseContextFiles,
      onChooseImages: onChooseImages
    )
  }

  // MARK: - Quiet Header Controls

  private func botHeaderControls(
    hasMessages: Bool,
    hasPendingDecisionCards: Bool
  ) -> some View {
    let historyThreads = model.activeBotThreads.filter { $0.hasMessages }
    return HStack(spacing: 6) {
      BrowserPaneHeaderToggleButton()

      Button {
        showBotSwitcher.toggle()
      } label: {
        HStack(alignment: .center, spacing: 6) {
          ForgeBotMascotView(
            isTyping: model.busy,
            overrideStyle: model.activeBotMascotStyle,
            scale: 0.21
          )
          .frame(width: 20, height: 20)

          Text(model.activeBot.name)
            .font(.system(size: 12.5, weight: .medium))
            .lineLimit(1)

          let totalInboxPending = model.cachedPendingDecisionCards.count
          if hasPendingDecisionCards || totalInboxPending > 0 {
            Circle()
              .fill(theme.semantic.decision.color)
              .frame(width: 6, height: 6)
          }

          ForgeIcon(.chevronDown, size: 10)
            .foregroundStyle(theme.ink.tertiary.color)
        }
        .foregroundStyle(
          botSwitcherHovering || showBotSwitcher
            ? theme.ink.primary.color : theme.ink.secondary.color
        )
        .padding(.leading, 8)
        .padding(.trailing, 10)
        .frame(height: 30)
        .background(
          botSwitcherHovering || showBotSwitcher
            ? theme.surfaces.controlSecondary.color
            : theme.surfaces.controlSecondary.color.opacity(0.55),
          in: Capsule()
        )
        .contentShape(Capsule())
      }
      .buttonStyle(.plain)
      .onHover { botSwitcherHovering = $0 }
      .animation(reduceMotion ? nil : ForgeTheme.interactiveSpring, value: botSwitcherHovering)
      .help("切换 Bot 实例、历史对话或管理 Bot")
      .accessibilityLabel("切换 Bot")
      .accessibilityIdentifier("bot.header.botSwitcher")
      .popover(isPresented: $showBotSwitcher, arrowEdge: .bottom) {
        botSwitcherPopover(hasMessages: hasMessages, hasHistory: !historyThreads.isEmpty)
      }
      .popover(isPresented: $showThreadHistory, arrowEdge: .bottom) {
        BotThreadHistoryPopover(
          botName: model.activeBot.name,
          threads: historyThreads.map { t in
            BotThreadHistoryPopover.ThreadRow(
              id: t.id,
              title: t.title,
              messageCount: t.messages.count,
              isCurrent: t.id == model.selectedThreadId,
              isPinned: t.isPinned == true
            )
          },
          onSelectThread: { id in
            showThreadHistory = false
            model.selectThread(id)
          },
          onNewThread: {
            showThreadHistory = false
            model.newThread(botId: model.selectedBotId, switchToAgentPage: false)
          }
        )
      }
    }
  }

  private func botSwitcherPopover(hasMessages: Bool, hasHistory: Bool) -> some View {
    let threadCounts = model.threadCountsByBot()
    return BotSwitcherPopoverView(
      rows: model.bots.map { bot in
        BotSwitcherPopoverView.BotRow(
          bot: bot,
          isCurrent: bot.id == model.selectedBotId,
          pendingCount: model.pendingDecisionCount(forBot: bot.id),
          threadCount: threadCounts[bot.id] ?? 0
        )
      },
      totalInboxPending: model.cachedPendingDecisionCards.count,
      canStartNewThread: hasMessages || !model.draft.isEmpty,
      hasThreadHistory: hasHistory,
      onNewThread: {
        showBotSwitcher = false
        model.newThread(botId: model.selectedBotId, switchToAgentPage: false)
      },
      onOpenThreadHistory: {
        showBotSwitcher = false
        showThreadHistory = true
      },
      onSelectBot: { id in
        model.selectBot(id)
        showBotSwitcher = false
      },
      onEditBot: { bot in
        showBotSwitcher = false
        editingBotSheet = bot
      },
      onCreateBot: {
        showBotSwitcher = false
        creatingBotSheet = true
      },
      onManageBots: {
        showBotSwitcher = false
        ForgeWindowRouter.shared.openSettings(SettingsTab.bot)
      },
      onOpenInbox: {
        showBotSwitcher = false
        ForgeWindowRouter.shared.navigate(to: DetaillessDestination.inbox)
      }
    )
  }
}
