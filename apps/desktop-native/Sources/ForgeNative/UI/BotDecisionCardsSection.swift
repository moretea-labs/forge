import AppKit
import SwiftUI

/// Inline human-in-the-loop decision cards and bidirectionally synced resolution receipts
/// inside `BotChatView` / `AgentSessionView`.
struct BotDecisionCardsSection: View {
  let model: NativeWorkspace
  @ObservedObject private var userRequestsStatusStore: UserRequestsStatusStore
  let botId: String
  let botName: String
  let botMascotStyle: ForgeBotMascotStyle
  let pendingDecisionCards: [DetaillessInboxDedupeItem]
  var waitingDecisionTasks: [DetaillessActivityItem] = []
  var isBotMode: Bool = true
  var compactCollapsedByDefault: Bool = false

  @ObservedObject private var botStreamStore = BotStreamStore.shared
  @State private var resolvingDecisionIds: Set<String> = []
  @State private var expandedInActiveChat: Bool = false
  @State private var showErrorDiagnostics: Bool = false
  @State private var copiedErrorDiagnostics: Bool = false
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  init(
    model: NativeWorkspace,
    botId: String,
    botName: String,
    botMascotStyle: ForgeBotMascotStyle,
    pendingDecisionCards: [DetaillessInboxDedupeItem],
    waitingDecisionTasks: [DetaillessActivityItem] = [],
    isBotMode: Bool = true,
    compactCollapsedByDefault: Bool = false
  ) {
    self.model = model
    self._userRequestsStatusStore = ObservedObject(wrappedValue: model.userRequestsStatusStore)
    self.botId = botId
    self.botName = botName
    self.botMascotStyle = botMascotStyle
    self.pendingDecisionCards = pendingDecisionCards
    self.waitingDecisionTasks = waitingDecisionTasks
    self.isBotMode = isBotMode
    self.compactCollapsedByDefault = compactCollapsedByDefault
  }

  private var totalDecisionCount: Int {
    pendingDecisionCards.count + waitingDecisionTasks.count
  }

  private var shouldRenderCompactSummary: Bool {
    compactCollapsedByDefault && !expandedInActiveChat && totalDecisionCount > 0
  }

  var body: some View {
    let receipts = botStreamStore.decisionReceipts(forBot: botId)
    let activeBotName = botName
    let activeBotMascot = botMascotStyle
    VStack(alignment: .leading, spacing: 10) {
      if shouldRenderCompactSummary {
        compactDecisionSummaryBar
      } else {
        if compactCollapsedByDefault && totalDecisionCount > 0 {
          HStack(spacing: 6) {
            ForgeMetaBadge(text: L10n.t("bot.decision.pendingCountBadge", "\(totalDecisionCount)"), tone: .caution, showDot: true)
            Spacer()
            Button(L10n.t("bot.decision.collapse")) {
              withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
                expandedInActiveChat = false
              }
            }
            .buttonStyle(.forgeGhost)
          }
        }
        if !pendingDecisionCards.isEmpty {
          if !isBotMode {
            HStack(spacing: 6) {
              Text(L10n.t("botDecisionCards.pendingDecisions"))
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(theme.ink.tertiary.color)
              if pendingDecisionCards.count > 1 {
                ForgeMetaBadge(text: "\(pendingDecisionCards.count)", tone: .caution)
              }
              Spacer()
            }
          }
          ForEach(pendingDecisionCards) { item in
            botDecisionCard(item, botName: activeBotName, mascotStyle: activeBotMascot)
              .transition(
                reduceMotion
                  ? .opacity
                  : .asymmetric(
                    insertion: .move(edge: .bottom).combined(with: .opacity),
                    removal: .scale(scale: 0.96, anchor: .top).combined(with: .opacity)
                  )
              )
          }
        }
        if !waitingDecisionTasks.isEmpty {
          ForEach(waitingDecisionTasks) { task in
            waitingDecisionTaskCard(task, botName: activeBotName, mascotStyle: activeBotMascot)
          }
        }
        if let error = userRequestsStatusStore.error, !error.isEmpty, !pendingDecisionCards.isEmpty {
          let notice = ForgeBridgeErrorLocalizer.presentableNotice(error)
          VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .top, spacing: 8) {
              Text(notice.message)
                .font(.system(size: 11.5))
                .foregroundStyle(theme.semantic.decision.color)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
              Spacer(minLength: 4)
              if notice.diagnosticDetail != nil {
                Button(L10n.t(copiedErrorDiagnostics ? "notice.copied" : "notice.copyDiagnostics")) {
                  NSPasteboard.general.clearContents()
                  NSPasteboard.general.setString(error, forType: .string)
                  copiedErrorDiagnostics = true
                  Task {
                    try? await Task.sleep(for: .seconds(1.5))
                    copiedErrorDiagnostics = false
                  }
                }
                .buttonStyle(.forgeGhost)
                .accessibilityIdentifier("bot.decisions.copyErrorDiagnostics")
              }
            }
            if let diagnosticDetail = notice.diagnosticDetail, !diagnosticDetail.isEmpty {
              DisclosureGroup(isExpanded: $showErrorDiagnostics) {
                Text(diagnosticDetail)
                  .font(.system(size: 10.5, design: .monospaced))
                  .foregroundStyle(theme.ink.tertiary.color)
                  .textSelection(.enabled)
                  .fixedSize(horizontal: false, vertical: true)
                  .padding(.top, 3)
              } label: {
                Text(L10n.t("notice.technicalDetails"))
                  .font(.system(size: 11, weight: .medium))
                  .foregroundStyle(theme.ink.tertiary.color)
              }
            }
          }
          .padding(.horizontal, 10)
          .padding(.vertical, 8)
          .background(
            theme.surfaces.canvasRecessed.color.opacity(0.65),
            in: RoundedRectangle(cornerRadius: 10, style: .continuous)
          )
        }
      }
      ForEach(receipts) { receipt in
        HStack(spacing: 8) {
          ForgeIcon(systemName: "checkmark.circle.fill", size: 12)
            .foregroundStyle(theme.semantic.delivered.color)
          Text(receipt.displayText)
            .font(.system(size: 12, weight: .medium))
            .foregroundStyle(theme.ink.secondary.color)
            .lineLimit(1)
          Spacer()
          Button {
            withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
              botStreamStore.dismissDecisionReceipt(id: receipt.id, botId: receipt.botId)
            }
          } label: {
            ForgeIcon(.x, size: 10.5)
              .foregroundStyle(theme.ink.tertiary.color)
              .frame(width: 20, height: 20)
              .forgeHoverFill(cornerRadius: 5)
          }
          .buttonStyle(.plain)
          .help(L10n.t("botDecisionCards.collapseSyncedReceipts"))
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 7)
        .background(
          theme.surfaces.canvasRecessed.color,
          in: Capsule()
        )
        .overlay(
          Capsule()
            .strokeBorder(theme.strokes.hairline.color.opacity(0.6), lineWidth: 0.5)
        )
        .transition(
          reduceMotion
            ? .opacity
            : .move(edge: .top).combined(with: .opacity)
        )
      }
    }
    .animation(
      reduceMotion ? nil : ForgeTheme.interactiveSpring, value: pendingDecisionCards.map(\.id)
    )
    .animation(reduceMotion ? nil : ForgeTheme.interactiveSpring, value: receipts.map(\.id))
  }

  private var compactDecisionSummaryBar: some View {
    let topQuote: BotQuotedDecision? = {
      if let req = pendingDecisionCards.first?.primaryRequest {
        return BotQuotedDecision(
          id: req.requestId,
          title: req.title,
          projectName: nil,
          summary: req.summary.isEmpty ? req.localizedActionRequired : req.summary,
          requirementId: req.targetRequirementId,
          requestId: req.requestId
        )
      }
      if let task = waitingDecisionTasks.first {
        let detail = (task.blocker?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap {
          $0.isEmpty ? nil : $0
        } ?? task.stageSummary
        return BotQuotedDecision(
          id: task.requirementId,
          title: task.title,
          projectName: task.projectName,
          summary: detail,
          requirementId: task.requirementId,
          requestId: nil
        )
      }
      return nil
    }()

    return HStack(spacing: 8) {
      ForgeMetaBadge(text: L10n.t("bot.decision.pendingCountBadge", "\(totalDecisionCount)"), tone: .caution, showDot: true)
      if let topTitle = topQuote?.title {
        Text(topTitle)
          .font(.system(size: 12, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
          .lineLimit(1)
      }
      Spacer(minLength: 4)
      if let topQuote {
        Button(L10n.t("bot.decision.quoteReply")) {
          model.composerState.quoteDecision(topQuote)
        }
        .buttonStyle(.forgeSecondary)
        .accessibilityIdentifier("bot.decisions.compactQuoteReply")
      }
      Button(L10n.t("bot.decision.expand")) {
        withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
          expandedInActiveChat = true
        }
      }
      .buttonStyle(.forgeGhost)
      .accessibilityIdentifier("bot.decisions.expandAll")
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 8)
    .background(
      theme.surfaces.cardElevated.color,
      in: RoundedRectangle(cornerRadius: 12, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: 12, style: .continuous)
        .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.75)
    )
  }

  private func botDecisionCard(
    _ item: DetaillessInboxDedupeItem,
    botName: String,
    mascotStyle: ForgeBotMascotStyle
  ) -> some View {
    let req = item.primaryRequest
    let tone: ForgeNeutralTone = {
      switch item.category {
      case .delivery: return .positive
      case .decision: return .caution
      case .failure: return .critical
      }
    }()

    return VStack(alignment: .leading, spacing: 10) {
      if isBotMode {
        HStack(spacing: 7) {
          ForgeBotMascotView(overrideStyle: mascotStyle, scale: 0.21)
            .frame(width: 20, height: 20)
          Text(botName)
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          ForgeMetaBadge(text: L10n.t("botDecisionCards.needsYourDecision"), tone: tone)
          Spacer()
        }
      }
      HStack(spacing: 8) {
        if !isBotMode {
          ForgeStatusDot(status: item.category.taskStatus, size: 7)
        }
        Text(req.title)
          .font(.system(size: 13.5, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
          .lineLimit(2)
        if !isBotMode {
          ForgeMetaBadge(text: item.category.label, tone: tone)
        }
        if item.occurrenceCount > 1 {
          ForgeMetaBadge(text: "×\(item.occurrenceCount)", tone: .neutral)
        }
        Spacer()
        if !isBotMode {
          Button(L10n.t("agentActivityStrip.viewActivity")) {
            ForgeWindowRouter.shared.openActivityPanel()
          }
          .buttonStyle(.forgeGhost)
        }
      }

      if !req.summary.isEmpty {
        Text(req.summary)
          .font(.system(size: 12.5))
          .lineSpacing(2)
          .foregroundStyle(theme.ink.secondary.color)
          .fixedSize(horizontal: false, vertical: true)
      }
      if !req.actionRequired.isEmpty {
        Text(isBotMode ? req.localizedActionRequired : L10n.t("botDecisionCards.actionRequired", "\(req.localizedActionRequired)"))
          .font(.system(size: 12, weight: .medium))
          .foregroundStyle(theme.semantic.decision.color)
          .fixedSize(horizontal: false, vertical: true)
      }

      let isResolving = resolvingDecisionIds.contains(req.requestId)
      HStack(spacing: 8) {
        UserRequestDecisionActions(
          request: req, isBusy: isResolving || userRequestsStatusStore.loading
        ) { decision in
          resolveDecision(
            req, decision: decision, dismiss: false,
            outcomeLabel: decision == "approved" ? L10n.t("workspace.inbox.statusApproved") : L10n.t("workspace.inbox.statusRejected"))
        }

        Spacer()

        Button(L10n.t("bot.decision.quoteReply")) {
          if compactCollapsedByDefault {
            withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
              expandedInActiveChat = false
            }
          }
          model.composerState.quoteDecision(
            BotQuotedDecision(
              id: req.requestId,
              title: req.title,
              projectName: nil,
              summary: req.summary.isEmpty ? req.localizedActionRequired : req.summary,
              requirementId: req.targetRequirementId,
              requestId: req.requestId
            )
          )
        }
        .buttonStyle(.forgeSecondary)
      }
    }
    .padding(isBotMode ? 16 : 14)
    .forgeElevatedSurface(
      cornerRadius: isBotMode ? 18 : 16,
      surfaceColor: theme.surfaces.cardElevated.color
    )
  }

  private func waitingDecisionTaskCard(
    _ task: DetaillessActivityItem,
    botName: String,
    mascotStyle: ForgeBotMascotStyle
  ) -> some View {
    let detailText = (task.blocker?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 }
      ?? (task.stageSummary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : task.stageSummary)
    return VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 7) {
        ForgeBotMascotView(overrideStyle: mascotStyle, scale: 0.21)
          .frame(width: 20, height: 20)
        Text(botName)
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        ForgeMetaBadge(text: L10n.t("designSystem.status.needsDecision"), tone: .caution)
        if let projectName = task.projectName, !projectName.isEmpty {
          ForgeMetaBadge(text: projectName, tone: .neutral)
        }
        Spacer()
      }
      Text(task.title)
        .font(.system(size: 13.5, weight: .semibold))
        .foregroundStyle(theme.ink.primary.color)
        .lineLimit(2)
      if let detailText {
        Text(detailText)
          .font(.system(size: 12.5))
          .lineSpacing(2)
          .foregroundStyle(theme.ink.secondary.color)
          .lineLimit(3)
          .fixedSize(horizontal: false, vertical: true)
      }
      HStack(spacing: 8) {
        Button(L10n.t("bot.decision.quoteReply")) {
          if compactCollapsedByDefault {
            withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
              expandedInActiveChat = false
            }
          }
          model.composerState.quoteDecision(
            BotQuotedDecision(
              id: task.requirementId,
              title: task.title,
              projectName: task.projectName,
              summary: detailText,
              requirementId: task.requirementId,
              requestId: nil
            )
          )
        }
        .buttonStyle(.forgePrimary(size: .sm))
        .accessibilityIdentifier("bot.decision.quoteReply.\(task.requirementId)")

        Button(L10n.t("task.decision.handleInChatButton")) {
          Task { await model.prepareGlobalTaskConversation(task.requirementId) }
        }
        .buttonStyle(.forgeGhost)
        Spacer()
      }
    }
    .padding(isBotMode ? 16 : 14)
    .forgeElevatedSurface(
      cornerRadius: isBotMode ? 18 : 16,
      surfaceColor: theme.surfaces.cardElevated.color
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
      _ = await model.resolveUserRequest(
        req, decision: decision, dismiss: dismiss, source: .botStream)
      resolvingDecisionIds.remove(req.requestId)
    }
  }
}
