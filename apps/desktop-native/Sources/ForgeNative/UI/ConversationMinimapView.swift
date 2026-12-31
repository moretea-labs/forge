import SwiftUI

struct ConversationMinimapView: View {
  let nodes: [ConversationKeyNode]
  let loadedRange: Range<Int>
  let highlightedNodeId: String?
  var readingNodeId: String? = nil
  let onSelectNode: (ConversationKeyNode) -> Void

  @State private var hoveredNodeId: String?
  @Environment(\.forgeTheme) private var theme

  private var displayNodes: [ConversationKeyNode] {
    let cap = 44
    guard nodes.count > cap else { return nodes }
    var indices = Set<Int>()
    let step = Double(nodes.count - 1) / Double(cap - 1)
    for i in 0..<cap {
      indices.insert(min(nodes.count - 1, Int((Double(i) * step).rounded())))
    }
    if let highlightedNodeId, let idx = nodes.firstIndex(where: { $0.id == highlightedNodeId }) {
      indices.insert(idx)
    }
    if let readingNodeId, let idx = nodes.firstIndex(where: { $0.id == readingNodeId }) {
      indices.insert(idx)
    }
    return indices.sorted().map { nodes[$0] }
  }

  var body: some View {
    if nodes.count >= 8 {
      let visible = displayNodes
      VStack(alignment: .leading, spacing: 3) {
        ForEach(visible) { node in
          tickRow(for: node)
        }
      }
      .padding(.vertical, 8)
      .padding(.leading, 8)
      .padding(.trailing, 4)
      .frame(maxHeight: .infinity, alignment: .center)
      .accessibilityIdentifier("conversation.keyNodeMinimap")
    }
  }

  @ViewBuilder
  private func tickRow(for node: ConversationKeyNode) -> some View {
    let isHovered = hoveredNodeId == node.id
    let isHighlighted = highlightedNodeId == node.id
    let isReading = readingNodeId == node.id
    let inLoadedWindow = loadedRange.contains(node.messageIndex)

    let width: CGFloat = {
      if isHovered || isHighlighted { return 14 }
      if isReading { return 11.5 }
      return node.kind == .userTurn ? 9 : 5.5
    }()

    let fillColor: Color = {
      if isHighlighted || isHovered { return theme.ink.primary.color }
      if isReading { return theme.semantic.accent.color.opacity(0.9) }
      if inLoadedWindow {
        return node.kind == .userTurn
          ? theme.ink.secondary.color.opacity(0.85)
          : theme.ink.tertiary.color.opacity(0.65)
      }
      return node.kind == .userTurn
        ? theme.ink.tertiary.color.opacity(0.5)
        : theme.ink.tertiary.color.opacity(0.28)
    }()

    Button {
      onSelectNode(node)
    } label: {
      ZStack(alignment: .leading) {
        Color.clear
          .frame(width: 24, height: 9)
        Capsule(style: .continuous)
          .fill(fillColor)
          .frame(width: width, height: isHovered || isHighlighted ? 3 : 2.5)
      }
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .onHover { hovering in
      if hovering {
        hoveredNodeId = node.id
      } else if hoveredNodeId == node.id {
        hoveredNodeId = nil
      }
    }
    .overlay(alignment: .leading) {
      if isHovered {
        nodePreviewPill(node)
          .offset(x: 24)
          .allowsHitTesting(false)
      }
    }
  }

  private func nodePreviewPill(_ node: ConversationKeyNode) -> some View {
    HStack(spacing: 6) {
      Circle()
        .fill(
          node.kind == .userTurn
            ? theme.semantic.accent.color
            : theme.semantic.delivered.color
        )
        .frame(width: 6, height: 6)

      Text(node.kind == .userTurn ? L10n.t("conversationMinimap.prompt") : (node.toolCount > 0 ? L10n.t("conversationMinimap.taskSteps", "\(node.toolCount)") : L10n.t("conversationMinimap.reply")))
        .font(.system(size: 10.5, weight: .semibold))
        .foregroundStyle(theme.ink.secondary.color)

      Text(node.summary)
        .font(.system(size: 11.5, weight: .medium))
        .foregroundStyle(theme.ink.primary.color)
        .lineLimit(1)
        .frame(maxWidth: 220, alignment: .leading)
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 6)
    .background(
      theme.surfaces.cardElevated.color, in: RoundedRectangle(cornerRadius: 8, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: 8, style: .continuous)
        .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
    )
    .shadow(color: Color.black.opacity(theme.isDark ? 0.35 : 0.08), radius: 8, y: 2)
    .fixedSize()
  }
}


struct ConversationSegmentTopPill: View {
  let hiddenBefore: Int
  var warmSummary: ConversationHistorySegmentSummary? = nil
  var coldSummary: ConversationHistorySegmentSummary? = nil
  let onLoadOlder: () -> Void
  @State private var showSummaryDetails = false
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    if hiddenBefore > 0 {
      VStack(spacing: 6) {
        if warmSummary != nil || coldSummary != nil {
          VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 6) {
              if let cold = coldSummary {
                tierBadge(
                  text: L10n.t("conversationMinimap.coldSummary", "\(cold.messageCount)"),
                  tint: theme.ink.tertiary.color
                )
              }
              if let warm = warmSummary {
                tierBadge(
                  text: L10n.t("conversationMinimap.warmSummary", "\(warm.messageCount)"),
                  tint: theme.ink.secondary.color
                )
              }
              let totalTools = (coldSummary?.toolCallCount ?? 0) + (warmSummary?.toolCallCount ?? 0)
              if totalTools > 0 {
                Text(L10n.t("conversationMinimap.toolCallsCount", "\(totalTools)"))
                  .font(.system(size: 10.5, design: .monospaced))
                  .foregroundStyle(theme.ink.tertiary.color)
              }
              Spacer(minLength: 4)
              if !(warmSummary?.highlights.isEmpty ?? true) || !(coldSummary?.highlights.isEmpty ?? true) {
                Button {
                  showSummaryDetails.toggle()
                } label: {
                  ForgeIcon(showSummaryDetails ? .chevronUp : .chevronDown, size: 10)
                    .foregroundStyle(theme.ink.tertiary.color)
                    .frame(width: 18, height: 18)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(
                  L10n.t(
                    showSummaryDetails
                      ? "browser.authHints.a11y.collapse"
                      : "browser.authHints.a11y.expand"
                  )
                )
              }
            }
            if showSummaryDetails {
              let combined = Array(((coldSummary?.highlights ?? []) + (warmSummary?.highlights ?? [])).prefix(4))
              VStack(alignment: .leading, spacing: 3) {
                ForEach(combined, id: \.self) { item in
                  Text("· \(item)")
                    .font(.system(size: 11))
                    .foregroundStyle(theme.ink.secondary.color)
                    .lineLimit(1)
                }
              }
            }
          }
          .padding(.horizontal, 10)
          .padding(.vertical, 7)
          .frame(maxWidth: 460, alignment: .leading)
          .background(
            theme.surfaces.controlSecondary.color.opacity(0.45),
            in: RoundedRectangle(cornerRadius: 10, style: .continuous)
          )
          .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
              .stroke(theme.strokes.hairline.color.opacity(0.6), lineWidth: 0.5)
          )
        }

        Button(action: onLoadOlder) {
          Text(L10n.t("conversationMinimap.loadEarlier", "\(min(18, hiddenBefore))", "\(hiddenBefore)"))
            .font(.system(size: 12, weight: .medium))
            .foregroundStyle(theme.ink.secondary.color)
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .background(theme.surfaces.controlSecondary.color.opacity(0.6), in: Capsule())
        }
        .buttonStyle(.plain)
      }
      .frame(maxWidth: .infinity, alignment: .center)
    }
  }

  private func tierBadge(text: String, tint: Color) -> some View {
    Text(text)
      .font(.system(size: 10.5, weight: .medium))
      .foregroundStyle(tint)
      .padding(.horizontal, 7)
      .padding(.vertical, 2)
      .background(theme.surfaces.input.color.opacity(0.7), in: Capsule())
  }
}

struct ConversationSegmentBottomBar: View {
  let hiddenAfter: Int
  let onLoadNewer: () -> Void
  let onJumpLatest: () -> Void
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    if hiddenAfter > 0 {
      HStack(spacing: 8) {
        Button(action: onLoadNewer) {
          Text(L10n.t("conversationMinimap.loadNewer", "\(min(18, hiddenAfter))", "\(hiddenAfter)"))
            .font(.system(size: 12, weight: .medium))
            .foregroundStyle(theme.ink.secondary.color)
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .background(theme.surfaces.controlSecondary.color.opacity(0.6), in: Capsule())
        }
        .buttonStyle(.plain)

        Button(action: onJumpLatest) {
          Text(L10n.t("conversationMinimap.jumpToLatest"))
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(theme.semantic.accent.color)
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .background(theme.semantic.accent.color.opacity(0.12), in: Capsule())
        }
        .buttonStyle(.plain)
      }
      .frame(maxWidth: .infinity, alignment: .center)
    }
  }
}
