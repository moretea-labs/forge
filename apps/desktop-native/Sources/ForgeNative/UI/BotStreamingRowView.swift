import AppKit
import ForgeExtensionHost
import SwiftUI

struct BotStreamingRowView: View {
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
    BotLiveFeedbackProjection.liveStatusLine(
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
          Circle().fill(theme.semantic.accent.color.opacity(0.9)).frame(width: 7, height: 7)
          Text(humanizedLiveStatus)
            .font(.system(size: 12.5, weight: .medium))
            .foregroundStyle(theme.ink.secondary.color)
            .lineLimit(1)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background(theme.surfaces.controlSecondary.color.opacity(0.55), in: Capsule())

        if !streamState.streamedAnswer.isEmpty {
          ForgeContentRenderView(
            text: streamState.streamedAnswer,
            style: .from(theme),
            componentResolver: { componentId in
              extensionHost.resolveActiveComponent(id: componentId)
            },
            onReplySelection: selectReply, onComponentAction: handleAction,
            onComponentInvoke: invoke
          )
        }
      }
      Spacer(minLength: 0)
    }
  }
}
