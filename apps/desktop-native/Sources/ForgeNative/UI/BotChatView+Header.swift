import SwiftUI

enum ForgeBotSwitcherIndicatorState: Equatable, Sendable {
  case none
  case otherRunning
  case otherPending
  case currentPending
}

enum ForgeBotSwitcherChromeLogic {
  static func shouldShowHeaderBotSwitcher(sidebarCollapsed: Bool) -> Bool {
    sidebarCollapsed
  }

  static func indicatorState(
    selectedBotId: String,
    currentHasPending: Bool,
    runningBotIds: Set<String>,
    pendingDecisionCountByBot: [String: Int]
  ) -> ForgeBotSwitcherIndicatorState {
    if currentHasPending || (pendingDecisionCountByBot[selectedBotId] ?? 0) > 0 {
      return .currentPending
    }
    if pendingDecisionCountByBot.contains(where: { $0.key != selectedBotId && $0.value > 0 }) {
      return .otherPending
    }
    if runningBotIds.contains(where: { $0 != selectedBotId }) {
      return .otherRunning
    }
    return .none
  }

  static func tooltipKey(for state: ForgeBotSwitcherIndicatorState) -> String {
    switch state {
    case .currentPending: return "botChatHeader.currentBotPendingDecision"
    case .otherPending: return "botChatHeader.otherBotPendingDecision"
    case .otherRunning: return "botChatHeader.otherBotRunning"
    case .none: return "botChatHeader.switchOrManageBot"
    }
  }
}

extension BotChatView {
  // MARK: - Quiet Header Controls

  func botHeaderControls(
    hasMessages: Bool,
    hasPendingDecisionCards: Bool,
    sidebarCollapsed: Bool = true,
    showBotSwitcher: Binding<Bool>,
    showThreadHistory: Binding<Bool>,
    creatingBotSheet: Binding<Bool>,
    editingBotSheet: Binding<ForgeBotProfile?>,
    botSwitcherHovering: Binding<Bool>
  ) -> some View {
    let historyThreads = model.activeBotThreads.filter { $0.hasMessages && $0.isArchived != true }
    let canStartNewThread = hasMessages || !model.draft.isEmpty
    return HStack(spacing: 6) {
      ForgeSegmentedControl(
        options: ForgeClientMode.allCases,
        selection: $clientMode,
        title: { $0.rawValue }
      )
      .help(L10n.t("agentSession.toggleBotAgentMode"))
      .accessibilityIdentifier("bot.header.modeToggle")

      if canStartNewThread {
        ForgeFlatIconButton(
          systemName: "square.and.pencil",
          helpText: L10n.t("nav.newChatShortcut")
        ) {
          model.newThread(botId: model.selectedBotId, switchToAgentPage: false)
        }
        .accessibilityIdentifier("bot.header.newThread")
      }

      if !historyThreads.isEmpty {
        ForgeFlatIconButton(
          systemName: "clock",
          helpText: L10n.t("shell.threadHistory")
        ) {
          showThreadHistory.wrappedValue.toggle()
        }
        .accessibilityIdentifier("bot.header.threadHistory")
        .popover(isPresented: showThreadHistory, arrowEdge: .bottom) {
          BotThreadHistoryPopover(
            botName: model.activeBot.name,
            threads: historyThreads.map { t in
              BotThreadHistoryPopover.ThreadRow(
                id: t.id,
                title: t.sidebarDisplayTitle,
                messageCount: t.displayMessageCount,
                isCurrent: t.id == model.selectedThreadId,
                isPinned: t.isPinned == true,
                updatedAt: t.updatedAt,
                preview: t.cachedLastMessagePreview ?? t.messages.last?.text
              )
            },
            onSelectThread: { id in
              showThreadHistory.wrappedValue = false
              model.selectThread(id)
            },
            onNewThread: {
              showThreadHistory.wrappedValue = false
              model.newThread(botId: model.selectedBotId, switchToAgentPage: false)
            }
          )
        }
      }

      BrowserPaneHeaderToggleButton()

      if ForgeBotSwitcherChromeLogic.shouldShowHeaderBotSwitcher(sidebarCollapsed: sidebarCollapsed) {
        let pendingByBot = Dictionary(
          model.bots.map { ($0.id, model.totalPendingDecisionCount(forBot: $0.id)) },
          uniquingKeysWith: { first, _ in first }
        )
        let indicator = ForgeBotSwitcherChromeLogic.indicatorState(
          selectedBotId: model.selectedBotId,
          currentHasPending: hasPendingDecisionCards,
          runningBotIds: model.runningBotIds,
          pendingDecisionCountByBot: pendingByBot
        )
        Button {
          showBotSwitcher.wrappedValue.toggle()
        } label: {
          ViewThatFits(in: .horizontal) {
            HStack(alignment: .center, spacing: 6) {
              ForgeBotMascotView(
                isTyping: model.runningBotIds.contains(model.selectedBotId),
                overrideStyle: model.activeBotMascotStyle,
                scale: 0.21
              )
              .frame(width: 20, height: 20)

              Text(model.activeBot.name)
                .font(.system(size: 12.5, weight: .medium))
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)

              switch indicator {
              case .currentPending:
                Circle()
                  .fill(theme.semantic.decision.color)
                  .frame(width: 6, height: 6)
              case .otherPending:
                Circle()
                  .fill(theme.semantic.decision.color.opacity(0.65))
                  .frame(width: 5.5, height: 5.5)
              case .otherRunning:
                ForgeStatusDot(status: .running, size: 5.5)
              case .none:
                EmptyView()
              }

              ForgeIcon(.chevronDown, size: 10)
                .foregroundStyle(theme.ink.tertiary.color)
            }
            HStack(alignment: .center, spacing: 4) {
              ForgeBotMascotView(
                isTyping: model.runningBotIds.contains(model.selectedBotId),
                overrideStyle: model.activeBotMascotStyle,
                scale: 0.21
              )
              .frame(width: 20, height: 20)
              ForgeIcon(.chevronDown, size: 10)
                .foregroundStyle(theme.ink.tertiary.color)
            }
          }
          .foregroundStyle(
            botSwitcherHovering.wrappedValue || showBotSwitcher.wrappedValue
              ? theme.ink.primary.color : theme.ink.secondary.color
          )
          .padding(.leading, 8)
          .padding(.trailing, 10)
          .frame(height: 30)
          .background(
            botSwitcherHovering.wrappedValue || showBotSwitcher.wrappedValue
              ? theme.surfaces.controlSecondary.color
              : theme.surfaces.controlSecondary.color.opacity(0.55),
            in: Capsule()
          )
          .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .onHover { botSwitcherHovering.wrappedValue = $0 }
        .animation(reduceMotion ? nil : ForgeTheme.interactiveSpring, value: botSwitcherHovering.wrappedValue)
        .help(L10n.t(ForgeBotSwitcherChromeLogic.tooltipKey(for: indicator)))
        .accessibilityLabel(L10n.t("botChatHeader.switchBot"))
        .accessibilityIdentifier("bot.header.botSwitcher")
        .popover(isPresented: showBotSwitcher, arrowEdge: .bottom) {
          botSwitcherPopover(
            showBotSwitcher: showBotSwitcher,
            creatingBotSheet: creatingBotSheet,
            editingBotSheet: editingBotSheet
          )
        }
      }
    }
  }

  private func botSwitcherPopover(
    showBotSwitcher: Binding<Bool>,
    creatingBotSheet: Binding<Bool>,
    editingBotSheet: Binding<ForgeBotProfile?>
  ) -> some View {
    let threadCounts = model.threadCountsByBot()
    return BotSwitcherPopoverView(
      rows: model.bots.map { bot in
        BotSwitcherPopoverView.BotRow(
          bot: bot,
          isCurrent: bot.id == model.selectedBotId,
          pendingCount: model.totalPendingDecisionCount(forBot: bot.id),
          threadCount: threadCounts[bot.id] ?? 0,
          isRunning: model.runningBotIds.contains(bot.id)
        )
      },
      totalPendingDecisions: model.bots.reduce(0) { $0 + model.totalPendingDecisionCount(forBot: $1.id) },
      canStartNewThread: false,
      hasThreadHistory: false,
      onNewThread: {
        showBotSwitcher.wrappedValue = false
        model.newThread(botId: model.selectedBotId, switchToAgentPage: false)
      },
      onOpenThreadHistory: {
        showBotSwitcher.wrappedValue = false
      },
      onSelectBot: { id in
        model.selectBot(id)
        showBotSwitcher.wrappedValue = false
      },
      onEditBot: { bot in
        showBotSwitcher.wrappedValue = false
        editingBotSheet.wrappedValue = bot
      },
      onCreateBot: {
        showBotSwitcher.wrappedValue = false
        creatingBotSheet.wrappedValue = true
      },
      onManageBots: {
        showBotSwitcher.wrappedValue = false
        ForgeWindowRouter.shared.openSettings(SettingsTab.bot)
      },
      onOpenDecisions: {
        showBotSwitcher.wrappedValue = false
        if let targetBot = model.bots.first(where: { model.totalPendingDecisionCount(forBot: $0.id) > 0 }) {
          model.selectBot(targetBot.id)
        } else if let waitingTask = model.globalActivityItems.first(where: { $0.status == .waitingDecision }) {
          Task { await model.prepareGlobalTaskConversation(waitingTask.requirementId) }
        } else {
          ForgeWindowRouter.shared.navigate(to: DetaillessDestination.requirements)
        }
      }
    )
  }
}
