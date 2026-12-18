import SwiftUI

/// Closed-loop natural-language activity card for the active conversation shown at the top
/// of the right-side Activity drawer. Replaces raw command/tool sequences with human-readable
/// progress and one-click return/follow-up back into the conversation.
struct ConversationActivityCardView: View {
  let entry: BotLiveFeedbackProjection.ConversationActivityEntry
  let onLocateMessage: (String) -> Void
  let onFollowUp: (String) -> Void
  @Environment(\.forgeTheme) private var theme

  private var statusLabel: String {
    switch entry.state {
    case .running: return L10n.t("activityCorner.statusInProgress")
    case .completed: return L10n.t("activityCorner.statusCompleted")
    case .needsReview: return L10n.t("activityCorner.statusNeedsReview")
    }
  }

  private var statusColor: Color {
    switch entry.state {
    case .running: return theme.semantic.accent.color
    case .completed: return theme.semantic.delivered.color
    case .needsReview: return theme.semantic.decision.color
    }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 6) {
        if entry.state == .running {
          ProgressView().controlSize(.mini)
        } else {
          Circle()
            .fill(statusColor)
            .frame(width: 6, height: 6)
        }
        Text(entry.title)
          .font(.system(size: 12.5, weight: .medium))
          .foregroundStyle(theme.ink.primary.color)
          .lineLimit(1)
        Spacer(minLength: 6)
        Text(statusLabel)
          .font(.system(size: 10.5, weight: .medium))
          .foregroundStyle(statusColor)
      }

      Text(entry.summary)
        .font(.system(size: 11.5))
        .foregroundStyle(theme.ink.secondary.color)
        .lineLimit(2)
        .frame(maxWidth: .infinity, alignment: .leading)

      HStack(spacing: 8) {
        Spacer()
        if let messageId = entry.messageId, !messageId.isEmpty {
          Button(L10n.t("activityCorner.locateMessage")) {
            onLocateMessage(messageId)
          }
          .buttonStyle(.forgeGhost)
        }
        Button(L10n.t("activityCorner.followUp")) {
          onFollowUp(entry.followUpPrompt)
        }
        .buttonStyle(.forgeGhost)
      }
      .padding(.top, 2)
    }
    .padding(11)
    .background(
      entry.state == .running
        ? theme.surfaces.canvasRecessed.color : theme.surfaces.card.color,
      in: RoundedRectangle(cornerRadius: 10, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: 10, style: .continuous)
        .strokeBorder(
          entry.state == .running
            ? theme.semantic.accent.color.opacity(0.28) : theme.strokes.hairline.color,
          lineWidth: 0.5
        )
    )
  }
}
