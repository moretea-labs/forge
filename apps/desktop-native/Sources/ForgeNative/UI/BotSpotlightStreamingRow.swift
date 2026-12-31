import AppKit
import ForgeExtensionHost
import SwiftUI

struct SpotlightTailMaxYKey: PreferenceKey {
  static var defaultValue: CGFloat = 0
  static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
    value = nextValue()
  }
}

/// Shared compact status & execution-step helpers across Spotlight, Subsystem Bot Dock, and Menu Bar.
enum BotCompactLiveFeedback {
  static func statusText(
    liveActivity: AgentLiveActivity?,
    hasPendingDecision: Bool,
    hasStreamedAnswer: Bool,
    fallback: String
  ) -> String {
    if let computerUseLabel = ComputerUseFeedbackProjection.compactLiveLabel(
      from: liveActivity?.events
    ) {
      return computerUseLabel
    }
    return BotLiveFeedbackProjection.liveStatusLine(
      busy: true,
      liveActivity: liveActivity,
      admissionReceipt: nil,
      hasPendingDecision: hasPendingDecision,
      hasStreamedAnswer: hasStreamedAnswer
    ) ?? fallback
  }

  static func recentSteps(
    from events: [AgentLiveActivityEvent]?,
    limit: Int = 3
  ) -> [BotLiveFeedbackProjection.LiveExecutionStep] {
    guard limit > 0 else { return [] }
    return Array(BotLiveFeedbackProjection.liveExecutionSteps(from: events).suffix(limit))
  }
}

struct BotCompactLiveStepsList: View {
  let steps: [BotLiveFeedbackProjection.LiveExecutionStep]
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    if !steps.isEmpty {
      VStack(alignment: .leading, spacing: 4) {
        ForEach(steps) { step in
          HStack(spacing: 6) {
            switch step.status {
            case .running:
              ProgressView().controlSize(.mini).frame(width: 11, height: 11)
            case .completed:
              ForgeIcon(systemName: "checkmark.circle.fill", size: 10.5)
                .foregroundStyle(theme.semantic.delivered.color)
                .frame(width: 11, height: 11)
            case .failed:
              ForgeIcon(systemName: "exclamationmark.circle.fill", size: 10.5)
                .foregroundStyle(theme.semantic.decision.color)
                .frame(width: 11, height: 11)
            }
            Text(step.title)
              .font(.system(size: 11.5, weight: step.status == .running ? .medium : .regular))
              .foregroundStyle(
                step.status == .running ? theme.ink.primary.color : theme.ink.secondary.color
              )
              .lineLimit(1)
          }
        }
      }
      .padding(.horizontal, 10)
      .padding(.vertical, 7)
      .background(
        theme.surfaces.canvasRecessed.color,
        in: RoundedRectangle(cornerRadius: 10, style: .continuous)
      )
      .overlay(
        RoundedRectangle(cornerRadius: 10, style: .continuous)
          .strokeBorder(theme.strokes.hairline.color.opacity(0.75), lineWidth: 0.5)
      )
    }
  }
}

/// Shared multi-bubble card renderer for Spotlight replies (both completed and live streaming).
struct BotSpotlightMessageBubbles: View {
  let text: String
  let workspace: NativeWorkspace
  let onReplySelection: (String) -> Void
  var onOpenDocumentWorkspace: ((String) -> Void)? = nil
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    let bubbles = BotMarkdownReaderSheet.splitIntoBubbles(text)
    VStack(alignment: .leading, spacing: 6) {
      ForEach(Array(bubbles.enumerated()), id: \.offset) { _, bubbleText in
        ForgeContentRenderView(
          text: bubbleText,
          style: .from(theme),
          componentResolver: { workspace.extensionHost.resolveActiveComponent(id: $0) },
          onReplySelection: onReplySelection,
          onComponentAction: { action, payload in
            workspace.handleExtensionAction(action: action, payload: payload)
          },
          onComponentInvoke: { actionName, params in
            try await workspace.invokeExtensionHostBridge(actionName: actionName, params: params)
          }
        )
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(
          theme.surfaces.card.color,
          in: RoundedRectangle(cornerRadius: 15, style: .continuous)
        )
        .overlay(
          RoundedRectangle(cornerRadius: 15, style: .continuous)
            .strokeBorder(theme.strokes.hairline.color.opacity(0.82), lineWidth: 0.5)
        )
      }
      if let onOpenDocumentWorkspace,
        let docBody = BotMarkdownReaderSheet.promotedMarkdownDocument(from: text)
      {
        BotMarkdownDocumentCard(
          title: BotMarkdownReaderSheet.suggestedTitle(from: docBody),
          markdown: docBody,
          onOpenWorkspace: { onOpenDocumentWorkspace(docBody) }
        )
      }
    }
  }
}

struct BotSpotlightStreamingRow: View {
  let workspace: NativeWorkspace
  @ObservedObject var streamState: AgentStreamState
  let hasPendingDecision: Bool
  let onReplySelection: (String) -> Void
  @Environment(\.forgeTheme) private var theme

  private var trimmedAnswer: String {
    streamState.streamedAnswer.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  private var liveSteps: [BotLiveFeedbackProjection.LiveExecutionStep] {
    BotCompactLiveFeedback.recentSteps(from: streamState.liveActivity?.events)
  }

  private var humanizedStatus: String {
    BotCompactLiveFeedback.statusText(
      liveActivity: streamState.liveActivity,
      hasPendingDecision: hasPendingDecision,
      hasStreamedAnswer: !trimmedAnswer.isEmpty,
      fallback: L10n.t("botSpotlight.thinking")
    )
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      if !liveSteps.isEmpty || !trimmedAnswer.isEmpty {
        HStack(spacing: 6) {
          Circle().fill(theme.semantic.accent.color.opacity(0.9)).frame(width: 6, height: 6)
          Text(humanizedStatus)
            .font(.system(size: 11.5, weight: .medium))
            .foregroundStyle(theme.ink.secondary.color)
            .lineLimit(1)
        }
        .padding(.horizontal, 9)
        .padding(.vertical, 3)
        .background(theme.surfaces.controlSecondary.color.opacity(0.55), in: Capsule())
      }

      BotCompactLiveStepsList(steps: liveSteps)

      if !trimmedAnswer.isEmpty {
        BotSpotlightMessageBubbles(
          text: streamState.streamedAnswer,
          workspace: workspace,
          onReplySelection: onReplySelection
        )
      } else if liveSteps.isEmpty {
        HStack(spacing: 8) {
          ProgressView().controlSize(.small)
          Text(humanizedStatus)
            .font(.system(size: 12.5))
            .foregroundStyle(theme.ink.secondary.color)
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(
          theme.surfaces.card.color,
          in: RoundedRectangle(cornerRadius: 15, style: .continuous)
        )
        .overlay(
          RoundedRectangle(cornerRadius: 15, style: .continuous)
            .strokeBorder(theme.strokes.hairline.color.opacity(0.82), lineWidth: 0.5)
        )
      }
    }
  }
}
