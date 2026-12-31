import AppKit
import ForgeExtensionHost
import SwiftUI

struct BotStreamingRowView: View {
  let botName: String
  var requirementId: String? = nil
  let selectReply: (String) -> Void
  let handleAction: (String, Any?) -> Void
  let invoke: (String, Any?) async throws -> Any?
  var onComponentRepair: ((String, String) -> Void)? = nil
  var onStopAndTakeOver: (() -> Void)? = nil
  let mascotStyle: ForgeBotMascotStyle
  @ObservedObject var streamState: AgentStreamState
  @ObservedObject var extensionHost: ForgeExtensionHostCoordinator
  let hasPendingDecision: Bool
  let namespace: Namespace.ID
  @State private var reasoningExpanded: Bool = false
  @State private var userToggledReasoning: Bool = false
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private var trimmedAnswer: String {
    streamState.streamedAnswer.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  private var trimmedReasoning: String {
    streamState.streamedReasoning.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  private var liveSteps: [BotLiveFeedbackProjection.LiveExecutionStep] {
    BotLiveFeedbackProjection.liveExecutionSteps(from: streamState.liveActivity?.events)
  }

  private var hasComputerUseActivity: Bool {
    let snapshot = ComputerUseFeedbackProjection.snapshot(from: streamState.liveActivity?.events)
    return snapshot.hasSteps || snapshot.lockState == .handedOff
  }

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
      hasStreamedAnswer: !trimmedAnswer.isEmpty
    ) ?? L10n.t("feedback.live.waitingForModel")
  }

  private var hasRichProgressContent: Bool {
    hasComputerUseActivity || !liveSteps.isEmpty || !trimmedReasoning.isEmpty
  }

  var body: some View {
    HStack(alignment: .top, spacing: 12) {
      ForgeBotMascotView(
        state: hasPendingDecision
          ? .waitingDecision
          : (trimmedAnswer.isEmpty ? .thinking : .streaming),
        overrideStyle: mascotStyle,
        scale: 0.35
      )
      .frame(width: 34, height: 34)
      .matchedGeometryEffect(id: "bot.hero.mascot", in: namespace)
      .padding(.top, 2)

      VStack(alignment: .leading, spacing: 8) {
        HStack(spacing: 8) {
          Text(botName)
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(theme.ink.tertiary.color)
          if !trimmedAnswer.isEmpty || hasRichProgressContent {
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
          if hasRichProgressContent {
            Button(L10n.t("agentActivityStrip.viewActivity")) {
              ForgeWindowRouter.shared.openActivityPanel(itemId: requirementId)
            }
            .buttonStyle(.forgeGhost)
            .accessibilityIdentifier("bot.streaming.viewActivity")
          }
        }

        ComputerUseLivePreviewCard(
          events: streamState.liveActivity?.events,
          compact: true,
          onStopAndTakeOver: onStopAndTakeOver
        )

        if !liveSteps.isEmpty && !hasComputerUseActivity {
          liveStepTrailCard
        }

        if !trimmedReasoning.isEmpty {
          liveReasoningDisclosureCard
        }

        if !trimmedAnswer.isEmpty {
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
                onComponentInvoke: invoke,
                onComponentRepair: onComponentRepair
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
        } else if !hasRichProgressContent {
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
    .onChange(of: trimmedAnswer.isEmpty) { isEmpty in
      if !isEmpty && !userToggledReasoning {
        withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
          reasoningExpanded = false
        }
      }
    }
  }

  private var liveStepTrailCard: some View {
    VStack(alignment: .leading, spacing: 5) {
      ForEach(liveSteps) { step in
        HStack(spacing: 7) {
          switch step.status {
          case .running:
            ProgressView()
              .controlSize(.mini)
              .frame(width: 12, height: 12)
          case .completed:
            ForgeIcon(systemName: "checkmark.circle.fill", size: 11.5)
              .foregroundStyle(theme.semantic.delivered.color)
              .frame(width: 12, height: 12)
          case .failed:
            ForgeIcon(systemName: "exclamationmark.circle.fill", size: 11.5)
              .foregroundStyle(theme.semantic.decision.color)
              .frame(width: 12, height: 12)
          }
          Text(step.title)
            .font(.system(size: 12, weight: step.status == .running ? .medium : .regular))
            .foregroundStyle(
              step.status == .running ? theme.ink.primary.color : theme.ink.secondary.color
            )
            .lineLimit(1)
        }
      }
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 9)
    .background(
      theme.surfaces.canvasRecessed.color,
      in: RoundedRectangle(cornerRadius: 12, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: 12, style: .continuous)
        .strokeBorder(theme.strokes.hairline.color.opacity(0.75), lineWidth: 0.5)
    )
    .accessibilityIdentifier("bot.streaming.stepTrail")
  }

  private var liveReasoningDisclosureCard: some View {
    let showBody = reasoningExpanded || (trimmedAnswer.isEmpty && !userToggledReasoning)
    let preview = BotLiveFeedbackProjection.condensedReasoningPreview(from: trimmedReasoning)
    return VStack(alignment: .leading, spacing: 6) {
      Button {
        withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
          userToggledReasoning = true
          reasoningExpanded = !showBody
        }
      } label: {
        HStack(spacing: 6) {
          ForgeIcon(systemName: showBody ? "chevron.down" : "chevron.right", size: 9.5)
            .foregroundStyle(theme.ink.tertiary.color)
          Text(L10n.t("botSpotlight.thinking"))
            .font(.system(size: 11.5, weight: .medium))
            .foregroundStyle(theme.ink.secondary.color)
          if !showBody, let preview {
            Text(preview)
              .font(.system(size: 11.5))
              .foregroundStyle(theme.ink.tertiary.color)
              .lineLimit(1)
              .truncationMode(.tail)
          }
          Spacer(minLength: 0)
        }
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityIdentifier("bot.streaming.reasoningToggle")

      if showBody {
        Text(trimmedReasoning)
          .font(.system(size: 12))
          .foregroundStyle(theme.ink.tertiary.color)
          .lineLimit(reasoningExpanded ? nil : 4)
          .fixedSize(horizontal: false, vertical: true)
          .textSelection(.enabled)
      }
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 8)
    .background(
      theme.surfaces.canvasRecessed.color,
      in: RoundedRectangle(cornerRadius: 12, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: 12, style: .continuous)
        .strokeBorder(theme.strokes.hairline.color.opacity(0.65), lineWidth: 0.5)
    )
    .accessibilityIdentifier("bot.streaming.reasoningCard")
  }
}
