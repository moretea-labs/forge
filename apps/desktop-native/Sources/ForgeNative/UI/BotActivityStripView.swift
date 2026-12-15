import SwiftUI

/// Single-line live activity bar anchored above the Bot composer (#649 C04/C08).
struct BotParallelActivityBarView: View {
  let activeItems: [DetaillessActivityItem]
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    let branches = activeItems.map(ActivityExecutionBranch.init(from:))
    let first = activeItems.first
    let snapshot = ActivityTopologySnapshot.build(
      goalTitle: first?.title ?? "并行活动",
      goalRef: first?.taskRef ?? "",
      primaryStatus: first?.status ?? .running,
      branches: branches
    )
    Button {
      NotificationCenter.default.post(
        name: .forgeOpenActivityPanel,
        object: first?.id
      )
    } label: {
      HStack(spacing: 8) {
        Circle()
          .fill(
            snapshot.attentionCount > 0
              ? theme.semantic.decision.color : theme.semantic.accent.color
          )
          .frame(width: 6, height: 6)
        Text(
          snapshot.isParallel
            ? snapshot.summaryLine
            : "\(first?.status.label ?? "推进中") · \(first?.title ?? "")"
        )
        .font(.system(size: 11.5, weight: .medium))
        .foregroundStyle(theme.ink.primary.color)
        .monospacedDigit()
        .lineLimit(1)
        Spacer(minLength: 8)
        Text("打开活动")
          .font(.system(size: 11, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
        ForgeIcon(systemName: "chevron.right", size: 9.5)
          .foregroundStyle(theme.ink.tertiary.color)
      }
      .padding(.horizontal, 11)
      .padding(.vertical, 6)
      .background(
        theme.surfaces.canvasRecessed.color,
        in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
      )
      .overlay(
        RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
          .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
      )
    }
    .buttonStyle(.plain)
  }
}

/// Single-line activity entry beneath a Bot assistant bubble (#649 C04/C08).
struct BotMessageActivityLinkView: View {
  let item: DetaillessActivityItem
  let allItems: [DetaillessActivityItem]
  let messageId: String
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    let snapshot = ActivityTopologySnapshot.build(primary: item, allItems: allItems)
    Button {
      NotificationCenter.default.post(
        name: .forgeOpenActivityPanel,
        object: ForgeActivityOpenRequest(itemId: item.id, sourceMessageId: messageId)
      )
    } label: {
      HStack(spacing: 8) {
        Circle()
          .fill(dotColor(for: snapshot.overallStatus))
          .frame(width: 6, height: 6)
        Text(snapshot.isParallel ? snapshot.summaryLine : item.title)
          .font(.system(size: 12, weight: .medium))
          .foregroundStyle(theme.ink.primary.color)
          .monospacedDigit()
          .lineLimit(1)
        if !snapshot.isParallel {
          Text("·")
            .foregroundStyle(theme.ink.tertiary.color)
          Text(item.blocker ?? item.stageSummary)
            .font(.system(size: 11.5))
            .foregroundStyle(
              item.blocker != nil ? theme.semantic.decision.color : theme.ink.secondary.color
            )
            .lineLimit(1)
        }
        Spacer(minLength: 8)
        Text("查看进展")
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
        ForgeIcon(systemName: "chevron.right", size: 9.5)
          .foregroundStyle(theme.ink.tertiary.color)
      }
      .padding(.horizontal, 10)
      .padding(.vertical, 7)
      .background(
        theme.surfaces.canvasRecessed.color,
        in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
      )
      .overlay(
        RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
          .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
      )
    }
    .buttonStyle(.plain)
  }

  private func dotColor(for status: ForgeTaskStatus) -> Color {
    switch status {
    case .failed: return theme.semantic.failed.color
    case .waitingDecision, .blocked: return theme.semantic.decision.color
    case .delivered: return theme.semantic.delivered.color
    default: return theme.semantic.accent.color
    }
  }
}
