import Combine
import ForgeExtensionHost
import SwiftUI

struct BotSpotlightView: View {
  let workspace: NativeWorkspace
  let focusTrigger: PassthroughSubject<Void, Never>
  @ObservedObject private var executionRegistry: ExecutionSessionRegistry
  @ObservedObject private var botStreamStore = BotStreamStore.shared
  @State private var draftsByBotId: [String: String] = [:]
  @State private var scopeRevision: UInt64 = 0
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @FocusState private var inputFocused: Bool
  @State private var botSwitcherPresented = false

  let isPinned: Bool
  let pinnedBotId: String?
  let pinnedThreadId: String?
  let onTogglePin: () -> Void
  let onSelectPinnedBot: (String) -> Void
  let onNewPinnedThread: () -> Void
  let onFocusChange: (Bool) -> Void
  let onClose: () -> Void
  let onDraftChange: (String) -> Void
  let onExpandToMain: () -> Void
  let onLayoutHeightChange: (Bool) -> Void

  init(
    workspace: NativeWorkspace,
    focusTrigger: PassthroughSubject<Void, Never> = PassthroughSubject(),
    isPinned: Bool = false,
    pinnedBotId: String? = nil,
    pinnedThreadId: String? = nil,
    onTogglePin: @escaping () -> Void = {},
    onSelectPinnedBot: @escaping (String) -> Void = { _ in },
    onNewPinnedThread: @escaping () -> Void = {},
    onFocusChange: @escaping (Bool) -> Void = { _ in },
    onClose: @escaping () -> Void,
    onDraftChange: @escaping (String) -> Void = { _ in },
    onExpandToMain: @escaping () -> Void,
    onLayoutHeightChange: @escaping (Bool) -> Void = { _ in }
  ) {
    self.workspace = workspace
    self.focusTrigger = focusTrigger
    self._executionRegistry = ObservedObject(wrappedValue: workspace.executionRegistry)
    self.onDraftChange = onDraftChange
    self.isPinned = isPinned
    self.pinnedBotId = pinnedBotId
    self.pinnedThreadId = pinnedThreadId
    self.onTogglePin = onTogglePin
    self.onSelectPinnedBot = onSelectPinnedBot
    self.onNewPinnedThread = onNewPinnedThread
    self.onFocusChange = onFocusChange
    self.onClose = onClose
    self.onExpandToMain = onExpandToMain
    self.onLayoutHeightChange = onLayoutHeightChange
  }

  private var effectiveBotId: String {
    isPinned ? (pinnedBotId ?? workspace.selectedBotId) : workspace.selectedBotId
  }

  private var effectiveThreadId: String? {
    isPinned ? (pinnedThreadId ?? workspace.selectedThreadId) : workspace.selectedThreadId
  }

  private var effectiveBot: ForgeBotProfile {
    workspace.bots.first(where: { $0.id == effectiveBotId }) ?? workspace.activeBot
  }

  private var effectiveThread: ChatThread? {
    guard let id = effectiveThreadId else { return nil }
    return workspace.threads.first(where: { $0.id == id })
  }

  private var isEffectiveThreadBusy: Bool {
    executionRegistry.isRunning(threadId: effectiveThreadId)
  }

  private var activeDraftText: String {
    draftsByBotId[effectiveBotId] ?? ""
  }

  private var activeDraftBinding: Binding<String> {
    Binding(
      get: { draftsByBotId[effectiveBotId] ?? "" },
      set: {
        draftsByBotId[effectiveBotId] = $0
        onDraftChange($0)
      }
    )
  }

  private var messages: [ChatMessage] {
    effectiveThread?.messages ?? []
  }

  private var inlineSystemItems: [BotInlineSystemItem] {
    botStreamStore.items(for: effectiveThreadId)
  }

  private var pendingDecisionCards: [DetaillessInboxDedupeItem] {
    workspace.cachedPendingDecisionCards(forBot: effectiveBotId)
  }

  private var hasExpandedContent: Bool {
    !messages.isEmpty || isEffectiveThreadBusy || !inlineSystemItems.isEmpty
      || !pendingDecisionCards.isEmpty
  }

  private var canSend: Bool {
    !activeDraftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  var body: some View {
    let _ = scopeRevision
    VStack(spacing: 0) {
      HStack(spacing: 10) {
        ForgeBotMascotView(
          isTyping: isEffectiveThreadBusy, overrideStyle: effectiveBot.mascotStyle,
          scale: 0.30
        )
        .frame(width: 28, height: 28)

        TextField(L10n.t("botSpotlight.inputPlaceholder"), text: activeDraftBinding)
          .textFieldStyle(.plain)
          .font(.system(size: 14.5, weight: .regular))
          .foregroundStyle(theme.ink.primary.color)
          .focused($inputFocused)
          .onSubmit {
            submitDraft()
          }

        if isEffectiveThreadBusy {
          Button {
            Task { await workspace.cancel(threadId: effectiveThreadId) }
          } label: {
            ForgeIcon(.square, size: 9, filled: true)
              .foregroundStyle(theme.semantic.failed.color)
              .frame(width: ForgeRhythm.toolbarTarget, height: ForgeRhythm.toolbarTarget)
              .background(theme.semantic.failed.color.opacity(0.14), in: Circle())
          }
          .buttonStyle(.plain)
          .help(L10n.t("botComposer.stopGenerating"))
          .accessibilityLabel(L10n.t("botComposer.stop"))
        }

        Button {
          submitDraft()
        } label: {
          ForgeIcon(.arrowUp, size: ForgeRhythm.toolbarIconSize)
            .foregroundStyle(canSend ? theme.surfaces.canvasOpaque.color : theme.ink.tertiary.color)
            .frame(width: ForgeRhythm.toolbarTarget, height: ForgeRhythm.toolbarTarget)
            .background(
              canSend ? theme.ink.primary.color : theme.surfaces.controlSecondary.color,
              in: Circle()
            )
            .scaleEffect(canSend ? 1.0 : 0.94)
            .animation(reduceMotion ? nil : ForgeTheme.interactiveSpring, value: canSend)
        }
        .buttonStyle(.plain)
        .disabled(!canSend)
        .help(
          isEffectiveThreadBusy
            ? L10n.t("botSpotlight.appendMessage") : L10n.t("botSpotlight.sendEnter"))
        .accessibilityLabel(
          isEffectiveThreadBusy
            ? L10n.t("botSpotlight.appendMessage") : L10n.t("botSpotlight.sendEnter")
        )

        Button {
          onTogglePin()
        } label: {
          ForgeIcon(
            systemName: isPinned ? "pin.fill" : "pin", size: ForgeRhythm.toolbarIconSize - 1
          )
          .foregroundStyle(isPinned ? theme.semantic.accent.color : theme.ink.secondary.color)
          .frame(width: ForgeRhythm.toolbarTarget, height: ForgeRhythm.toolbarTarget)
          .background(
            isPinned ? theme.semantic.accent.color.opacity(0.14) : Color.clear,
            in: Circle()
          )
          .forgeHoverFill(cornerRadius: 14)
        }
        .buttonStyle(.plain)
        .help(isPinned ? L10n.t("botSpotlight.unpinMini") : L10n.t("botSpotlight.pinMini"))
        .accessibilityLabel(
          isPinned ? L10n.t("botSpotlight.unpinMini") : L10n.t("botSpotlight.pinMini"))

        Button {
          onExpandToMain()
        } label: {
          ForgeIcon(.externalLink, size: ForgeRhythm.toolbarIconSize)
            .foregroundStyle(theme.ink.secondary.color)
            .frame(width: ForgeRhythm.toolbarTarget, height: ForgeRhythm.toolbarTarget)
            .forgeHoverFill(cornerRadius: 14)
        }
        .buttonStyle(.plain)
        .help(L10n.t("botSpotlight.continueHandlingInMainWindow"))
        .accessibilityLabel(L10n.t("botSpotlight.continueHandlingInMainWindow"))
      }
      .padding(.horizontal, 18)
      .frame(height: 58)

      if hasExpandedContent {
        Rectangle()
          .fill(theme.strokes.hairline.color.opacity(0.75))
          .frame(height: 0.5)

        ScrollViewReader { proxy in
          ForgeScrollView {
            let visibleMessages = Array(messages.suffix(8))
            let visibleIds = Set(visibleMessages.map(\.id))
            let currentInlineItems = inlineSystemItems
            let anchoredByMsg = Dictionary(
              grouping: currentInlineItems.filter {
                $0.afterMessageId.map(visibleIds.contains) == true
              }, by: { $0.afterMessageId ?? "" })
            let trailingCards = currentInlineItems.filter {
              $0.afterMessageId.map(visibleIds.contains) != true
            }
            let currentPendingDecisions = pendingDecisionCards
            LazyVStack(alignment: .leading, spacing: 14) {
              ForEach(visibleMessages, id: \.id) { msg in
                if msg.role == "user" {
                  HStack {
                    Spacer(minLength: 48)
                    Text(msg.text)
                      .font(.system(size: 13.5))
                      .foregroundStyle(theme.ink.primary.color)
                      .padding(.horizontal, 14)
                      .padding(.vertical, 9)
                      .background(
                        theme.surfaces.userBubble.color,
                        in: RoundedRectangle(cornerRadius: 18, style: .continuous)
                      )
                      .overlay(
                        RoundedRectangle(cornerRadius: 18, style: .continuous)
                          .strokeBorder(
                            theme.semantic.accent.color.opacity(theme.isDark ? 0.20 : 0.10),
                            lineWidth: 0.5
                          )
                      )
                  }
                  .id(msg.id)
                } else {
                  ForgeContentRenderView(
                    text: msg.text,
                    style: .from(theme),
                    componentResolver: { id in
                      workspace.extensionHost.resolveActiveComponent(id: id)
                    },
                    onComponentAction: { action, payload in
                      workspace.handleExtensionAction(action: action, payload: payload)
                    },
                    onComponentInvoke: { actionName, params in
                      try await workspace.invokeExtensionHostBridge(
                        actionName: actionName, params: params)
                    }
                  )
                  .id(msg.id)
                }
                if let cards = anchoredByMsg[msg.id] {
                  ForEach(cards) { card in
                    BotInlineSystemCardView(
                      item: card, showAvatar: false, context: workspace.inlineCardContext(for: card)
                    )
                    .id(card.id)
                  }
                }
              }

              ForEach(trailingCards) { card in
                BotInlineSystemCardView(
                  item: card, showAvatar: false, context: workspace.inlineCardContext(for: card)
                )
                .id(card.id)
              }

              if !currentPendingDecisions.isEmpty {
                BotDecisionCardsSection(
                  model: workspace,
                  botId: effectiveBotId,
                  botName: effectiveBot.name,
                  botMascotStyle: effectiveBot.mascotStyle,
                  pendingDecisionCards: currentPendingDecisions,
                  isBotMode: true
                )
                .id("spotlight-decisions")
              }

              if isEffectiveThreadBusy {
                BotSpotlightStreamingRow(
                  workspace: workspace,
                  streamState: workspace.streamState(for: effectiveThreadId)
                )
                .id("spotlight-streaming")
              }
            }
            .padding(18)
          }
          .onChange(of: messages.count) { _ in
            if isEffectiveThreadBusy {
              proxy.scrollTo("spotlight-streaming", anchor: .bottom)
            } else if let lastId = messages.last?.id {
              proxy.scrollTo(lastId, anchor: .bottom)
            }
          }
          .onReceive(
            workspace.streamState(for: effectiveThreadId).$streamedAnswer.dropFirst()
          ) {
            _ in
            if executionRegistry.isRunning(threadId: effectiveThreadId) {
              proxy.scrollTo("spotlight-streaming", anchor: .bottom)
            }
          }
        }
        .frame(maxHeight: 312)
      }

      Rectangle()
        .fill(theme.strokes.hairline.color.opacity(0.55))
        .frame(height: 0.5)

      HStack(spacing: 10) {
        Button {
          botSwitcherPresented.toggle()
        } label: {
          HStack(spacing: 5) {
            ForgeBotMascotView(
              isTyping: isEffectiveThreadBusy,
              overrideStyle: effectiveBot.mascotStyle,
              scale: 0.16
            )
            .frame(width: 15, height: 15)
            Text(effectiveBot.name)
              .font(.system(size: 11.5, weight: .medium))
              .foregroundStyle(theme.ink.secondary.color)
            ForgeIcon(.chevronDown, size: 9)
              .foregroundStyle(theme.ink.tertiary.color)
          }
          .padding(.horizontal, 6)
          .frame(height: 22)
          .forgeHoverFill(cornerRadius: 6)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .fixedSize()
        .help(L10n.t("botSpotlight.switchBotTooltip"))
        .popover(isPresented: $botSwitcherPresented, arrowEdge: .top) {
          ForgeCompactBotMenuPopover(
            bots: workspace.bots,
            selectedBotId: effectiveBotId,
            runningBotIds: workspace.runningBotIds,
            pendingDecisionCountByBot: Dictionary(
              uniqueKeysWithValues: workspace.bots.compactMap { bot in
                let count = workspace.cachedPendingDecisionCards(forBot: bot.id).count
                return count > 0 ? (bot.id, count) : nil
              }
            ),
            onSelectBot: { botId in
              if isPinned {
                onSelectPinnedBot(botId)
              } else {
                workspace.selectBot(botId)
              }
            },
            manageTitle: L10n.t("botSpotlight.manageBots"),
            onManageBots: {
              onExpandToMain()
              ForgeWindowRouter.shared.openSettings(SettingsTab.bot)
            },
            onDismiss: { botSwitcherPresented = false }
          )
        }

        Text(L10n.t("botSpotlight.shortcutHint"))
          .font(.system(size: 11))
          .foregroundStyle(theme.ink.tertiary.color)
        Spacer()
        if !messages.isEmpty {
          Button(L10n.t("nav.newChat")) {
            if isPinned {
              onNewPinnedThread()
            } else {
              workspace.newThread(switchToAgentPage: false)
            }
          }
          .buttonStyle(.forgeGhost)
        }
        Button(L10n.t("botSpotlight.continueInMainWindow")) {
          onExpandToMain()
        }
        .buttonStyle(.forgeSecondary)
      }
      .padding(.horizontal, 16)
      .frame(height: 38)
    }
    .onChange(of: inputFocused) { onFocusChange($0) }
    .onAppear {
      inputFocused = true
      onLayoutHeightChange(hasExpandedContent)
    }
    .onReceive(focusTrigger.receive(on: RunLoop.main)) { _ in
      inputFocused = true
    }
    .onChange(of: hasExpandedContent) { expanded in
      onLayoutHeightChange(expanded)
    }
    .onReceive(
      Publishers.Merge4(
        workspace.$threads.dropFirst().map { _ in () },
        workspace.$selectedThreadId.dropFirst().map { _ in () },
        workspace.$bots.dropFirst().map { _ in () },
        workspace.$selectedBotId.dropFirst().map { _ in () }
      ).receive(on: RunLoop.main)
    ) { _ in
      scopeRevision &+= 1
      onLayoutHeightChange(hasExpandedContent)
    }
  }

  private func submitDraft() {
    guard canSend else { return }
    let text = activeDraftText.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty else { return }
    draftsByBotId[effectiveBotId] = ""
    onDraftChange("")
    let targetBotId = effectiveBotId
    let targetThreadId = effectiveThreadId
    let switchSel = !(isPinned && targetThreadId != workspace.selectedThreadId)
    Task {
      await workspace.sendPromptInBot(
        text,
        botId: targetBotId,
        threadId: targetThreadId,
        switchSelection: switchSel
      )
    }
  }
}

private struct BotSpotlightStreamingRow: View {
  let workspace: NativeWorkspace
  @ObservedObject var streamState: AgentStreamState
  @Environment(\.forgeTheme) private var theme

  private var humanizedStatus: String {
    if !streamState.streamedAnswer.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      return L10n.t("botSpotlight.replying")
    }
    switch streamState.liveActivity?.phase {
    case "tool": return L10n.t("botSpotlight.verifying")
    case "thinking", "model": return L10n.t("botSpotlight.organizing")
    default: return L10n.t("botSpotlight.thinking")
    }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 7) {
        Circle().fill(theme.semantic.accent.color.opacity(0.85)).frame(width: 6, height: 6)
        Text(humanizedStatus)
          .font(.system(size: 12, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
          .lineLimit(1)
      }
      if !streamState.streamedAnswer.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        ForgeContentRenderView(
          text: streamState.streamedAnswer,
          style: .from(theme),
          componentResolver: { workspace.extensionHost.resolveActiveComponent(id: $0) },
          onComponentAction: { action, payload in
            workspace.handleExtensionAction(action: action, payload: payload)
          },
          onComponentInvoke: { actionName, params in
            try await workspace.invokeExtensionHostBridge(actionName: actionName, params: params)
          }
        )
      }
    }
  }
}
