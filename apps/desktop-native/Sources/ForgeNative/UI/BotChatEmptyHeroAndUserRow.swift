import AppKit
import SwiftUI

struct BotStarterSuggestion: Identifiable {
  let id: String
  let symbol: String
  let title: String
  let prompt: String
  let autoSend: Bool
}

struct BotEmptyHeroView: View {
  let activeContextName: String?
  let recentThreadTitle: String?
  let recentThreadId: String?
  let isTyping: Bool
  let mascotStyle: ForgeBotMascotStyle
  let hasConfiguredProvider: Bool
  let namespace: Namespace.ID
  let pendingDecisionCards: [DetaillessInboxDedupeItem]
  var waitingDecisionTasks: [DetaillessActivityItem] = []
  let onSelectStarter: (String) -> Void
  let onSendStarter: (String) -> Void
  var onQuoteDecisionCard: ((DetaillessInboxDedupeItem) -> Void)? = nil
  var onHandleWaitingTask: ((DetaillessActivityItem) -> Void)? = nil
  let onOpenProviderSetup: () -> Void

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
    var items: [BotStarterSuggestion] = []

    for card in pendingDecisionCards.prefix(2) {
      let title = card.primaryRequest.title
      items.append(
        BotStarterSuggestion(
          id: "decision-\(card.id)",
          symbol: "checkmark.circle",
          title: L10n.t("botChatEmpty.chipConfirmItem", "\(title)"),
          prompt: L10n.t("botChatEmpty.promptReviewPending", "\(title)"),
          autoSend: onQuoteDecisionCard == nil
        )
      )
    }

    for task in waitingDecisionTasks where items.count < 2 {
      items.append(
        BotStarterSuggestion(
          id: "waiting-task-\(task.requirementId)",
          symbol: "checkmark.circle",
          title: L10n.t("botChatEmpty.chipConfirmItem", "\(task.title)"),
          prompt: task.requirementId,
          autoSend: true
        )
      )
    }

    if items.count < 3, let recentTitle = recentThreadTitle, let recentId = recentThreadId {
      items.append(
        BotStarterSuggestion(
          id: "recent-\(recentId)",
          symbol: "clock.arrow.circlepath",
          title: L10n.t("botChatEmpty.chipContinueItem", "\(recentTitle)"),
          prompt: L10n.t("botChatEmpty.promptReviewProject", "\(recentTitle)"),
          autoSend: false
        )
      )
    }

    if items.count < 3, let name = activeContextName {
      items.append(
        BotStarterSuggestion(
          id: "project-summary",
          symbol: "sparkles",
          title: L10n.t("botChatEmpty.chipTodayFocus", "\(name)"),
          prompt: L10n.t("botChatEmpty.promptTopPriorities", "\(name)"),
          autoSend: true
        )
      )
    }

    let defaults: [BotStarterSuggestion] = [
      BotStarterSuggestion(
        id: "default-plan",
        symbol: "lightbulb",
        title: L10n.t("botChatEmpty.chipOrganizeIdea"),
        prompt: L10n.t("botChatEmpty.promptOrganizeIdea"),
        autoSend: false
      ),
      BotStarterSuggestion(
        id: "default-summary",
        symbol: "doc.text",
        title: L10n.t("botChatEmpty.chipSummarizeProgress"),
        prompt: L10n.t("botChatEmpty.promptSummarizeProgress"),
        autoSend: true
      ),
      BotStarterSuggestion(
        id: "default-draft",
        symbol: "wand.and.stars",
        title: L10n.t("botChatEmpty.chipDraftBrief"),
        prompt: L10n.t("botChatEmpty.promptDraftBrief"),
        autoSend: false
      ),
    ]
    for fallback in defaults where items.count < 3 {
      items.append(fallback)
    }
    return Array(items.prefix(3))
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

      ForgeFlowLayout(alignment: .center, spacing: 8) {
        ForEach(starterSuggestions) { item in
          let hovering = hoveredStarterId == item.id
          let isDecisionChip = item.id.hasPrefix("decision-")
          Button {
            if isDecisionChip,
              let card = pendingDecisionCards.first(where: { "decision-\($0.id)" == item.id }),
              let onQuoteDecisionCard
            {
              onQuoteDecisionCard(card)
            } else if item.id.hasPrefix("waiting-task-"),
              let task = waitingDecisionTasks.first(where: { "waiting-task-\($0.requirementId)" == item.id }),
              let onHandleWaitingTask
            {
              onHandleWaitingTask(task)
            } else if item.autoSend {
              onSendStarter(item.prompt)
            } else {
              onSelectStarter(item.prompt)
            }
          } label: {
            HStack(alignment: .center, spacing: 6) {
              ForgeIcon(systemName: item.symbol, size: ForgeRhythm.compactIconSize)
                .foregroundStyle(
                  isDecisionChip || item.id.hasPrefix("waiting-task-")
                    ? theme.semantic.decision.color
                    : (hovering ? theme.semantic.accent.color : theme.ink.tertiary.color)
                )
              Text((item.autoSend || isDecisionChip) ? item.title : "\(item.title)…")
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
          .help(
            isDecisionChip && onQuoteDecisionCard != nil
              ? L10n.t("botChatEmpty.tooltipQuoteDecision")
              : (item.autoSend ? L10n.t("botChatEmpty.tooltipSendDirectly") : L10n.t("botChatEmpty.tooltipInsertToInput"))
          )
          .onHover { inside in
            hoveredStarterId =
              inside ? item.id : (hoveredStarterId == item.id ? nil : hoveredStarterId)
          }
          .animation(reduceMotion ? nil : ForgeTheme.interactiveSpring, value: hovering)
        }
      }
      .padding(.top, 4)

      if !hasConfiguredProvider {
        Button {
          onOpenProviderSetup()
        } label: {
          HStack(spacing: 8) {
            ForgeIcon(.slidersHorizontal, size: 12.5)
              .foregroundStyle(theme.semantic.decision.color)
            Text(L10n.t("botChatEmpty.noProviderBanner"))
              .font(.system(size: 12, weight: .medium))
              .foregroundStyle(theme.ink.primary.color)
            ForgeIcon(.chevronRight, size: 11)
              .foregroundStyle(theme.ink.tertiary.color)
          }
          .padding(.horizontal, 14)
          .padding(.vertical, 8)
          .background(theme.semantic.decision.color.opacity(0.12), in: Capsule())
          .overlay(
            Capsule().strokeBorder(theme.semantic.decision.color.opacity(0.35), lineWidth: 0.75))
        }
        .buttonStyle(.plain)
        .padding(.top, 4)
      }
    }
    .frame(maxWidth: .infinity)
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
