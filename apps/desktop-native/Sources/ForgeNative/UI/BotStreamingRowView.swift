import AppKit
import ForgeExtensionHost
import SwiftUI

struct BotStreamingRowView: View {
  let botName: String
  let selectReply: (String) -> Void
  let handleAction: (String, Any?) -> Void
  let invoke: (String, Any?) async throws -> Any?
  let mascotStyle: ForgeBotMascotStyle
  @ObservedObject var streamState: AgentStreamState
  @ObservedObject var extensionHost: ForgeExtensionHostCoordinator
  let hasPendingDecision: Bool
  let namespace: Namespace.ID
  @Environment(\.forgeTheme) private var theme

  private var humanizedLiveStatus: String {
    if let computerUseLabel = ComputerUseFeedbackProjection.compactLiveLabel(
      from: streamState.liveActivity?.events
    ) {
      return computerUseLabel
    }
    return BotLiveFeedbackProjection.liveStatusLine(
      busy: true,
      liveActivity: streamState.liveActivity,
      admissionReceipt: nil,
      hasPendingDecision: hasPendingDecision,
      hasStreamedAnswer: !streamState.streamedAnswer.trimmingCharacters(in: .whitespacesAndNewlines)
        .isEmpty
    ) ?? L10n.t("feedback.live.waitingForModel")
  }

  var body: some View {
    HStack(alignment: .top, spacing: 12) {
      ForgeBotMascotView(
        state: hasPendingDecision
          ? .waitingDecision
          : (streamState.streamedAnswer.isEmpty ? .thinking : .streaming),
        overrideStyle: mascotStyle,
        scale: 0.35
      )
      .frame(width: 34, height: 34)
      .matchedGeometryEffect(id: "bot.hero.mascot", in: namespace)
      .padding(.top, 2)

      VStack(alignment: .leading, spacing: 10) {
        HStack(spacing: 8) {
          Text(botName)
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(theme.ink.tertiary.color)
          if !streamState.streamedAnswer.isEmpty {
            HStack(spacing: 6) {
              Circle().fill(theme.semantic.accent.color.opacity(0.9)).frame(width: 6, height: 6)
              Text(humanizedLiveStatus)
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(theme.ink.secondary.color)
                .lineLimit(1)
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 3)
            .background(theme.surfaces.controlSecondary.color.opacity(0.55), in: Capsule())
          }
        }

        if !streamState.streamedAnswer.isEmpty {
          let bubbles = BotMarkdownReaderSheet.splitIntoBubbles(streamState.streamedAnswer)
          VStack(alignment: .leading, spacing: 6) {
            ForEach(Array(bubbles.enumerated()), id: \.offset) { _, bubbleText in
              ForgeContentRenderView(
                text: bubbleText,
                style: .from(theme),
                componentResolver: { componentId in
                  extensionHost.resolveActiveComponent(id: componentId)
                },
                onReplySelection: selectReply, onComponentAction: handleAction,
                onComponentInvoke: invoke
              )
              .padding(.horizontal, 16)
              .padding(.vertical, 12)
              .background(
                theme.surfaces.card.color,
                in: RoundedRectangle(cornerRadius: 16, style: .continuous)
              )
              .overlay(
                RoundedRectangle(cornerRadius: 16, style: .continuous)
                  .strokeBorder(theme.strokes.hairline.color.opacity(0.85), lineWidth: 0.5)
              )
            }
          }
        } else {
          HStack(spacing: 8) {
            ProgressView().controlSize(.small)
            Text(humanizedLiveStatus)
              .font(.system(size: 13))
              .foregroundStyle(theme.ink.secondary.color)
          }
          .padding(.horizontal, 16)
          .padding(.vertical, 12)
          .background(
            theme.surfaces.card.color,
            in: RoundedRectangle(cornerRadius: 16, style: .continuous)
          )
          .overlay(
            RoundedRectangle(cornerRadius: 16, style: .continuous)
              .strokeBorder(theme.strokes.hairline.color.opacity(0.85), lineWidth: 0.5)
          )
        }
      }
      Spacer(minLength: 0)
    }
  }
}
