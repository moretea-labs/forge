import AppKit
import ForgeBrowserHost
import SwiftUI

enum BotStarterActionKind: Equatable {
  case quoteDecision(cardId: String)
  case handleWaitingTask(requirementId: String)
  case browserHandoff(tabId: String)
  case promoteWorkflowMemory(memoryId: String)
  case openRunningGoal(requirementId: String)
  case insertPrompt(String)
  case sendPrompt(String)
}

struct BotStarterSuggestion: Identifiable, Equatable {
  let id: String
  let symbol: String
  let title: String
  let prompt: String
  let autoSend: Bool
  let actionKind: BotStarterActionKind
  let isUrgentSignal: Bool
}

enum BotEmptyHeroStarterBuilder {
  static let maxVisibleStarters = 4

  static func build(
    pendingDecisionCards: [DetaillessInboxDedupeItem],
    waitingDecisionTasks: [DetaillessActivityItem],
    browserHandoffTabs: [ForgeBrowserTabSnapshot],
    unpromotedWorkflowMemories: [RuntimeBotWorkflowMemoryItem],
    runningGoals: [DetaillessActivityItem] = [],
    recentThreadTitle: String?,
    recentThreadId: String?,
    activeContextName: String?,
    hasQuoteDecisionHandler: Bool = true,
    maxCount: Int = maxVisibleStarters
  ) -> [BotStarterSuggestion] {
    guard maxCount > 0 else { return [] }
    var items: [BotStarterSuggestion] = []
    var seenRequirementIds = Set<String>()

    for card in pendingDecisionCards.prefix(2) where items.count < maxCount {
      let title = card.primaryRequest.title.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !title.isEmpty else { continue }
      if let reqId = card.primaryRequest.targetRequirementId, !reqId.isEmpty {
        seenRequirementIds.insert(reqId)
      }
      let prompt = L10n.t("botChatEmpty.promptReviewPending", "\(title)")
      items.append(
        BotStarterSuggestion(
          id: "decision-\(card.id)",
          symbol: "checkmark.circle",
          title: L10n.t("botChatEmpty.chipConfirmItem", "\(title)"),
          prompt: prompt,
          autoSend: !hasQuoteDecisionHandler,
          actionKind: hasQuoteDecisionHandler
            ? .quoteDecision(cardId: card.id)
            : .sendPrompt(prompt),
          isUrgentSignal: true
        )
      )
    }

    for task in waitingDecisionTasks where items.count < min(2, maxCount) {
      let title = task.title.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !title.isEmpty, seenRequirementIds.insert(task.requirementId).inserted else { continue }
      items.append(
        BotStarterSuggestion(
          id: "waiting-task-\(task.requirementId)",
          symbol: "checkmark.circle",
          title: L10n.t("botChatEmpty.chipConfirmItem", "\(title)"),
          prompt: task.requirementId,
          autoSend: true,
          actionKind: .handleWaitingTask(requirementId: task.requirementId),
          isUrgentSignal: true
        )
      )
    }

    var seenTabIds = Set<String>()
    var browserCount = 0
    for tab in browserHandoffTabs where items.count < maxCount && browserCount < 2 {
      guard seenTabIds.insert(tab.id).inserted else { continue }
      let displayLabel = browserTabDisplayLabel(tab)
      items.append(
        BotStarterSuggestion(
          id: "browser-handoff-\(tab.id)",
          symbol: "hand.raised",
          title: L10n.t("botChatEmpty.chipBrowserHandoff", "\(displayLabel)"),
          prompt: "",
          autoSend: true,
          actionKind: .browserHandoff(tabId: tab.id),
          isUrgentSignal: true
        )
      )
      browserCount += 1
    }

    if items.count < maxCount, let memory = unpromotedWorkflowMemories.first {
      let title = memory.memory.displayTitle.trimmingCharacters(in: .whitespacesAndNewlines)
      if !title.isEmpty {
        items.append(
          BotStarterSuggestion(
            id: "workflow-memory-\(memory.memory.memoryId)",
            symbol: "arrow.trianglehead.2.clockwise.rotate.90",
            title: L10n.t("botChatEmpty.chipPromoteMemory", "\(title)"),
            prompt: "",
            autoSend: true,
            actionKind: .promoteWorkflowMemory(memoryId: memory.memory.memoryId),
            isUrgentSignal: false
          )
        )
      }
    }

    if items.count < maxCount,
      let runningGoal = runningGoals.first(where: {
        !$0.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
          && !seenRequirementIds.contains($0.requirementId)
      })
    {
      let title = runningGoal.title.trimmingCharacters(in: .whitespacesAndNewlines)
      items.append(
        BotStarterSuggestion(
          id: "running-goal-\(runningGoal.requirementId)",
          symbol: "bolt.circle",
          title: L10n.t("botChatEmpty.chipRunningGoal", "\(title)"),
          prompt: runningGoal.requirementId,
          autoSend: true,
          actionKind: .openRunningGoal(requirementId: runningGoal.requirementId),
          isUrgentSignal: false
        )
      )
    }

    if items.count < maxCount,
      let recentTitle = recentThreadTitle?.trimmingCharacters(in: .whitespacesAndNewlines),
      !recentTitle.isEmpty,
      let recentId = recentThreadId?.trimmingCharacters(in: .whitespacesAndNewlines),
      !recentId.isEmpty
    {
      let prompt = L10n.t("botChatEmpty.promptReviewProject", "\(recentTitle)")
      items.append(
        BotStarterSuggestion(
          id: "recent-\(recentId)",
          symbol: "clock.arrow.circlepath",
          title: L10n.t("botChatEmpty.chipContinueItem", "\(recentTitle)"),
          prompt: prompt,
          autoSend: false,
          actionKind: .insertPrompt(prompt),
          isUrgentSignal: false
        )
      )
    }

    if items.count < maxCount,
      let name = activeContextName?.trimmingCharacters(in: .whitespacesAndNewlines),
      !name.isEmpty
    {
      let prompt = L10n.t("botChatEmpty.promptTopPriorities", "\(name)")
      items.append(
        BotStarterSuggestion(
          id: "project-summary",
          symbol: "sparkles",
          title: L10n.t("botChatEmpty.chipTodayFocus", "\(name)"),
          prompt: prompt,
          autoSend: true,
          actionKind: .sendPrompt(prompt),
          isUrgentSignal: false
        )
      )
    }

    return Array(items.prefix(maxCount))
  }

  private static func browserTabDisplayLabel(_ tab: ForgeBrowserTabSnapshot) -> String {
    let trimmedTitle = tab.title.trimmingCharacters(in: .whitespacesAndNewlines)
    if !trimmedTitle.isEmpty { return trimmedTitle }
    if let host = URL(string: tab.url)?.host, !host.isEmpty {
      return host
    }
    let trimmedURL = tab.url.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmedURL.isEmpty ? tab.id : trimmedURL
  }
}

struct BotEmptyHeroView: View {
  let activeContextName: String?
  let recentThreadTitle: String?
  let recentThreadId: String?
  let isTyping: Bool
  let mascotStyle: ForgeBotMascotStyle
  let namespace: Namespace.ID
  let pendingDecisionCards: [DetaillessInboxDedupeItem]
  var waitingDecisionTasks: [DetaillessActivityItem] = []
  var browserHandoffTabs: [ForgeBrowserTabSnapshot] = []
  var unpromotedWorkflowMemories: [RuntimeBotWorkflowMemoryItem] = []
  var runningGoals: [DetaillessActivityItem] = []
  let onSelectStarter: (String) -> Void
  let onSendStarter: (String) -> Void
  var onQuoteDecisionCard: ((DetaillessInboxDedupeItem) -> Void)? = nil
  var onHandleWaitingTask: ((DetaillessActivityItem) -> Void)? = nil
  var onOpenBrowserHandoff: ((String) -> Void)? = nil
  var onOpenWorkflowMemory: ((RuntimeBotWorkflowMemoryItem) -> Void)? = nil
  var onOpenRunningGoal: ((DetaillessActivityItem) -> Void)? = nil

  @State private var hoveredStarterId: String?
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private var timeGreeting: String {
    let hour = Calendar.current.component(.hour, from: Date())
    switch hour {
    case 5..<12: return L10n.t("botChatEmpty.goodMorning")
    case 12..<14: return L10n.t("botChatEmpty.goodNoon")
    case 14..<18: return L10n.t("botChatEmpty.goodAfternoon")
    case 18..<23: return L10n.t("botChatEmpty.goodEvening")
    default: return L10n.t("botChatEmpty.lateNight")
    }
  }

  private var greetingHeadline: String {
    let totalPending = pendingDecisionCards.count + waitingDecisionTasks.count
    if totalPending > 0 {
      return L10n.t("botChatEmpty.greetingDecisions", "\(timeGreeting)", "\(totalPending)")
    }
    if let name = activeContextName {
      return L10n.t("botChatEmpty.greetingContinue", "\(timeGreeting)", "\(name)")
    }
    return L10n.t("botChatEmpty.greetingDefault", "\(timeGreeting)")
  }

  private var starterSuggestions: [BotStarterSuggestion] {
    BotEmptyHeroStarterBuilder.build(
      pendingDecisionCards: pendingDecisionCards,
      waitingDecisionTasks: waitingDecisionTasks,
      browserHandoffTabs: browserHandoffTabs,
      unpromotedWorkflowMemories: unpromotedWorkflowMemories,
      runningGoals: runningGoals,
      recentThreadTitle: recentThreadTitle,
      recentThreadId: recentThreadId,
      activeContextName: activeContextName,
      hasQuoteDecisionHandler: onQuoteDecisionCard != nil
    )
  }

  var body: some View {
    VStack(spacing: 14) {
      ForgeBotMascotView(
        state: isTyping ? .listening : .idle,
        overrideStyle: mascotStyle
      )
      .matchedGeometryEffect(id: "bot.hero.mascot", in: namespace)

      Text(greetingHeadline)
        .font(.system(size: 19, weight: .semibold))
        .tracking(-0.2)
        .foregroundStyle(theme.ink.primary.color)
        .multilineTextAlignment(.center)
        .lineLimit(2)

      if !starterSuggestions.isEmpty {
        ForgeFlowLayout(alignment: .center, spacing: 8) {
          ForEach(starterSuggestions) { item in
            let hovering = hoveredStarterId == item.id
            Button {
              handleStarterTap(item)
            } label: {
              HStack(alignment: .center, spacing: 6) {
                ForgeIcon(systemName: item.symbol, size: ForgeRhythm.compactIconSize)
                  .foregroundStyle(
                    item.isUrgentSignal
                      ? theme.semantic.decision.color
                      : (hovering ? theme.semantic.accent.color : theme.ink.tertiary.color)
                  )
                Text(starterLabel(for: item))
                  .font(.system(size: 12.5, weight: .medium))
                  .foregroundStyle(hovering ? theme.ink.primary.color : theme.ink.secondary.color)
                  .lineLimit(1)
              }
              .padding(.horizontal, 13)
              .frame(height: 32)
              .background(
                hovering ? theme.surfaces.controlSecondary.color : .clear,
                in: Capsule()
              )
              .overlay(
                Capsule()
                  .strokeBorder(
                    hovering
                      ? theme.strokes.hairline.color.opacity(1.4)
                      : theme.strokes.hairline.color,
                    lineWidth: 0.5
                  )
              )
              .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .help(starterTooltip(for: item))
            .onHover { inside in
              hoveredStarterId =
                inside ? item.id : (hoveredStarterId == item.id ? nil : hoveredStarterId)
            }
            .animation(reduceMotion ? nil : ForgeTheme.interactiveSpring, value: hovering)
          }
        }
        .padding(.top, 4)
      }
    }
    .frame(maxWidth: .infinity)
  }

  private func starterLabel(for item: BotStarterSuggestion) -> String {
    switch item.actionKind {
    case .insertPrompt:
      return "\(item.title)…"
    default:
      return item.title
    }
  }

  private func starterTooltip(for item: BotStarterSuggestion) -> String {
    switch item.actionKind {
    case .quoteDecision:
      return L10n.t("botChatEmpty.tooltipQuoteDecision")
    case .browserHandoff:
      return L10n.t("botChatEmpty.tooltipBrowserHandoff")
    case .promoteWorkflowMemory:
      return L10n.t("botChatEmpty.tooltipPromoteMemory")
    case .openRunningGoal:
      return L10n.t("botChatEmpty.tooltipRunningGoal")
    case .handleWaitingTask, .sendPrompt:
      return L10n.t("botChatEmpty.tooltipSendDirectly")
    case .insertPrompt:
      return L10n.t("botChatEmpty.tooltipInsertToInput")
    }
  }

  private func handleStarterTap(_ item: BotStarterSuggestion) {
    switch item.actionKind {
    case .quoteDecision(let cardId):
      if let card = pendingDecisionCards.first(where: { $0.id == cardId }),
        let onQuoteDecisionCard
      {
        onQuoteDecisionCard(card)
      } else {
        onSendStarter(item.prompt)
      }
    case .handleWaitingTask(let requirementId):
      if let task = waitingDecisionTasks.first(where: { $0.requirementId == requirementId }),
        let onHandleWaitingTask
      {
        onHandleWaitingTask(task)
      } else {
        onSendStarter(item.prompt)
      }
    case .browserHandoff(let tabId):
      onOpenBrowserHandoff?(tabId)
    case .promoteWorkflowMemory(let memoryId):
      if let memory = unpromotedWorkflowMemories.first(where: { $0.memory.memoryId == memoryId }) {
        onOpenWorkflowMemory?(memory)
      }
    case .openRunningGoal(let requirementId):
      if let goal = runningGoals.first(where: { $0.requirementId == requirementId }) {
        onOpenRunningGoal?(goal)
      }
    case .sendPrompt(let prompt):
      onSendStarter(prompt)
    case .insertPrompt(let prompt):
      onSelectStarter(prompt)
    }
  }
}

// MARK: - Hover-Only Message Rows

struct BotUserMessageRow: View {
  let message: ChatMessage
  var showAvatar: Bool = true
  let onReedit: () -> Void

  @State private var hovering = false
  @State private var copied = false
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    VStack(alignment: .trailing, spacing: 5) {
      HStack(alignment: .top, spacing: 10) {
        Spacer(minLength: 48)
        VStack(alignment: .trailing, spacing: 6) {
          let imageLabels =
            (message.attachmentPaths ?? []).map { URL(fileURLWithPath: $0).lastPathComponent }
            + (message.attachmentNames ?? [])
          if !imageLabels.isEmpty || !(message.contextPaths ?? []).isEmpty {
            HStack(spacing: 5) {
              ForEach(Array(imageLabels.enumerated()), id: \.offset) { _, name in
                ForgeMetaBadge(text: name, tone: .neutral)
              }
              ForEach(message.contextPaths ?? [], id: \.self) { path in
                ForgeMetaBadge(text: URL(fileURLWithPath: path).lastPathComponent, tone: .neutral)
              }
            }
          }

          let parsed = Self.splitQuotedHeader(from: message.text)
          let pageRef = Self.extractBrowserPageReference(from: message.text)
          VStack(alignment: .leading, spacing: 8) {
            if let pageRef {
              Button {
                ForgeWindowRouter.shared.openBrowserPane(
                  ForgeBrowserPaneRequest(action: .open, url: pageRef.url)
                )
              } label: {
                HStack(spacing: 6) {
                  ForgeIcon(systemName: "globe", size: 11.5)
                    .foregroundStyle(theme.semantic.accent.color)
                  Text(pageRef.label)
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(theme.ink.primary.color)
                    .lineLimit(1)
                  ForgeIcon(systemName: "arrow.up.right", size: 10)
                    .foregroundStyle(theme.ink.tertiary.color)
                }
                .padding(.horizontal, 9)
                .padding(.vertical, 5)
                .background(
                  theme.surfaces.canvasRecessed.color.opacity(0.85),
                  in: RoundedRectangle(cornerRadius: 8, style: .continuous)
                )
                .overlay(
                  RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
                )
                .contentShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
              }
              .buttonStyle(.plain)
              .help(L10n.t("bot.browser.openReferencedPageHelp", pageRef.url))
              .accessibilityIdentifier("bot.userMessage.browserPageRef")
            }
            if !parsed.quoteLines.isEmpty {
              HStack(alignment: .top, spacing: 8) {
                RoundedRectangle(cornerRadius: 1.5, style: .continuous)
                  .fill(theme.semantic.accent.color.opacity(0.8))
                  .frame(width: 2.5)
                VStack(alignment: .leading, spacing: 2) {
                  if let firstLine = parsed.quoteLines.first {
                    Text(firstLine)
                      .font(.system(size: 11.5, weight: .semibold))
                      .foregroundStyle(theme.ink.secondary.color)
                      .lineLimit(2)
                  }
                  if parsed.quoteLines.count > 1 {
                    Text(parsed.quoteLines.dropFirst().joined(separator: " "))
                      .font(.system(size: 11))
                      .foregroundStyle(theme.ink.tertiary.color)
                      .lineLimit(2)
                  }
                }
              }
              .padding(.horizontal, 10)
              .padding(.vertical, 6)
              .background(
                theme.surfaces.canvasRecessed.color.opacity(0.75),
                in: RoundedRectangle(cornerRadius: 10, style: .continuous)
              )
            }
            Text(parsed.body.isEmpty ? message.text : parsed.body)
              .font(.system(size: 14))
              .lineSpacing(3)
              .foregroundStyle(theme.ink.primary.color)
              .multilineTextAlignment(.leading)
              .fixedSize(horizontal: false, vertical: true)
              .textSelection(.enabled)
          }
          .padding(.horizontal, 16)
          .padding(.vertical, 11)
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

        if showAvatar {
          Circle()
            .fill(theme.surfaces.controlSecondary.color)
            .frame(width: 30, height: 30)
            .overlay {
              ForgeIcon(systemName: "person.fill", size: 13.5)
                .foregroundStyle(theme.ink.secondary.color)
            }
            .overlay(Circle().strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5))
            .padding(.top, 2)
        } else {
          Color.clear.frame(width: 30, height: 1)
        }
      }

      HStack(spacing: 4) {
        Spacer()
        Button {
          onReedit()
        } label: {
          HStack(alignment: .center, spacing: 4) {
            ForgeIcon(.pencil, size: 12.5)
            Text(L10n.t("botChatEmpty.editMessage"))
              .font(.system(size: 11.5, weight: .medium))
          }
          .foregroundStyle(theme.ink.tertiary.color)
          .padding(.horizontal, 7)
          .padding(.vertical, 3)
          .forgeHoverFill(cornerRadius: 6)
        }
        .buttonStyle(.plain)

        Button {
          NSPasteboard.general.clearContents()
          NSPasteboard.general.setString(message.text, forType: .string)
          copied = true
          Task {
            try? await Task.sleep(for: .seconds(1.5))
            copied = false
          }
        } label: {
          HStack(alignment: .center, spacing: 4) {
            ForgeIcon(copied ? .check : .copy, size: 12.5)
            Text(copied ? L10n.t("botAssistantRow.copied") : L10n.t("agentMessageRow.copy"))
              .font(.system(size: 11.5, weight: .medium))
          }
          .foregroundStyle(copied ? theme.semantic.delivered.color : theme.ink.tertiary.color)
          .padding(.horizontal, 7)
          .padding(.vertical, 3)
          .forgeHoverFill(cornerRadius: 6)
        }
        .buttonStyle(.plain)
      }
      .frame(height: 22)
      .opacity(hovering || copied ? 1 : 0)
      .allowsHitTesting(hovering || copied)
    }
    .contentShape(Rectangle())
    .onHover { hovering = $0 }
    .animation(reduceMotion ? nil : ForgeTheme.interactiveSpring, value: hovering)
  }

  private static func splitQuotedHeader(from text: String) -> (quoteLines: [String], body: String) {
    let lines = text.components(separatedBy: "\n")
    var quoteLines: [String] = []
    var idx = 0
    while idx < lines.count {
      let trimmed = lines[idx].trimmingCharacters(in: .whitespaces)
      if trimmed.hasPrefix("> ") {
        quoteLines.append(String(trimmed.dropFirst(2)))
        idx += 1
      } else {
        break
      }
    }
    guard !quoteLines.isEmpty else { return ([], text) }
    while idx < lines.count && lines[idx].trimmingCharacters(in: .whitespaces).isEmpty {
      idx += 1
    }
    let body = lines[idx...].joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
    return (quoteLines, body)
  }

  struct BrowserPageReference: Equatable {
    let title: String?
    let url: String

    var label: String {
      if let title, !title.isEmpty { return title }
      return URL(string: url)?.host ?? url
    }
  }

  static func extractBrowserPageReference(from text: String) -> BrowserPageReference? {
    let titlePrefixes = [
      L10n.t("bot.browser.pageTitle", language: .zhHans).replacingOccurrences(of: "%@", with: ""),
      L10n.t("bot.browser.pageTitle", language: .en).replacingOccurrences(of: "%@", with: ""),
    ]
    let urlPrefixes = [
      L10n.t("bot.browser.pageUrl", language: .zhHans).replacingOccurrences(of: "%@", with: ""),
      L10n.t("bot.browser.pageUrl", language: .en).replacingOccurrences(of: "%@", with: ""),
    ]
    var foundTitle: String?
    var foundURL: String?

    for rawLine in text.components(separatedBy: "\n") {
      let line = rawLine.trimmingCharacters(in: .whitespaces)
      if foundTitle == nil,
        let prefix = titlePrefixes.first(where: { line.hasPrefix($0) })
      {
        let value = String(line.dropFirst(prefix.count)).trimmingCharacters(in: .whitespaces)
        if !value.isEmpty { foundTitle = value }
      } else if foundURL == nil,
        let prefix = urlPrefixes.first(where: { line.hasPrefix($0) })
      {
        let candidate = String(line.dropFirst(prefix.count)).trimmingCharacters(in: .whitespaces)
        if let parsed = URL(string: candidate),
          let scheme = parsed.scheme?.lowercased(),
          scheme == "http" || scheme == "https",
          let host = parsed.host,
          !host.isEmpty
        {
          foundURL = candidate
        }
      }
      if foundTitle != nil && foundURL != nil { break }
    }

    guard let url = foundURL else { return nil }
    return BrowserPageReference(title: foundTitle, url: url)
  }
}

/// Wrapping flow layout for badges and starter pills so long labels wrap cleanly without overlapping.
struct ForgeFlowLayout: Layout {
  var alignment: HorizontalAlignment = .leading
  var spacing: CGFloat = 8

  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
    let maxWidth = proposal.width ?? .infinity
    let rows = arrangeRows(maxWidth: maxWidth, subviews: subviews)
    let height =
      rows.reduce(CGFloat(0)) { $0 + $1.height } + CGFloat(max(0, rows.count - 1)) * spacing
    let width = rows.map(\.width).max() ?? 0
    return CGSize(width: min(width, maxWidth), height: height)
  }

  func placeSubviews(
    in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()
  ) {
    let rows = arrangeRows(maxWidth: bounds.width, subviews: subviews)
    var y = bounds.minY
    for row in rows {
      let leadingOffset: CGFloat = switch alignment {
      case .center: max(0, (bounds.width - row.width) / 2)
      case .trailing: max(0, bounds.width - row.width)
      default: 0
      }
      var x = bounds.minX + leadingOffset
      for item in row.items {
        item.subview.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(item.size))
        x += item.size.width + spacing
      }
      y += row.height + spacing
    }
  }

  private struct Row {
    var items: [(subview: LayoutSubview, size: CGSize)] = []
    var width: CGFloat = 0
    var height: CGFloat = 0
  }

  private func arrangeRows(maxWidth: CGFloat, subviews: Subviews) -> [Row] {
    var rows: [Row] = []
    var current = Row()
    for subview in subviews {
      let size = subview.sizeThatFits(.unspecified)
      let nextWidth = current.items.isEmpty ? size.width : current.width + spacing + size.width
      if !current.items.isEmpty && nextWidth > maxWidth {
        rows.append(current)
        current = Row()
      }
      current.width = current.items.isEmpty ? size.width : current.width + spacing + size.width
      current.height = max(current.height, size.height)
      current.items.append((subview, size))
    }
    if !current.items.isEmpty { rows.append(current) }
    return rows
  }
}
