import ForgeExtensionHost
import SwiftUI

/// Floating Bot feedback & Q&A overlay anchored on top of an active Subsystem workspace.
/// Streams live step status and progressive Markdown bubbles directly in context.
struct SubsystemFloatingBotDock: View {
  let subsystemId: String
  let botName: String
  let mascotStyle: ForgeBotMascotStyle
  let isBusy: Bool
  @ObservedObject var streamState: AgentStreamState
  @ObservedObject var extensionHost: ForgeExtensionHostCoordinator
  let latestAssistantMessage: ChatMessage?
  let subsystemTitle: String
  let onSubmitQuestion: (String) -> Void
  let onCancel: () -> Void
  let onReturnToChat: () -> Void
  var onReplySelection: (String) -> Void = { _ in }
  var onComponentAction: (String, Any?) -> Void = { _, _ in }
  var onComponentInvoke: (String, Any?) async throws -> Any? = { _, _ in nil }
  var onDismiss: (() -> Void)? = nil

  @State private var expanded = true
  @State private var promptText = ""
  @State private var sentQuestion: String?
  @State private var baselineAssistantMessageId: String?
  @Environment(\.forgeTheme) private var theme

  /// Resolves the reply text to display for the active dock question without flashing
  /// a stale pre-submit assistant reply while the new turn is starting or running.
  static func resolveDisplayedReply(
    isBusy: Bool,
    streamedAnswer: String,
    latestAssistantMessage: ChatMessage?,
    baselineAssistantMessageId: String?
  ) -> String? {
    if isBusy {
      let live = streamedAnswer.trimmingCharacters(in: .whitespacesAndNewlines)
      return live.isEmpty ? nil : live
    }
    guard let latest = latestAssistantMessage,
      latest.id != baselineAssistantMessageId
    else { return nil }
    let finalized = latest.text.trimmingCharacters(in: .whitespacesAndNewlines)
    return finalized.isEmpty ? nil : finalized
  }

  private var displayedReply: String? {
    Self.resolveDisplayedReply(
      isBusy: isBusy,
      streamedAnswer: streamState.streamedAnswer,
      latestAssistantMessage: latestAssistantMessage,
      baselineAssistantMessageId: baselineAssistantMessageId
    )
  }

  private var liveStatusText: String {
    BotLiveFeedbackProjection.liveStatusLine(
      busy: true,
      liveActivity: streamState.liveActivity,
      admissionReceipt: nil,
      hasPendingDecision: false,
      hasStreamedAnswer: displayedReply != nil
    ) ?? L10n.t("subsystem.botDock.thinkingWithData")
  }

  var body: some View {
    VStack(alignment: .trailing, spacing: 8) {
      if expanded || onDismiss != nil {
        VStack(alignment: .leading, spacing: 10) {
          headerRow

          if let sentQuestion {
            conversationCard(sentQuestion: sentQuestion)
          }

          composerRow
        }
        .padding(12)
        .frame(width: 368)
        .forgeElevatedSurface(
          cornerRadius: 14,
          surfaceColor: theme.surfaces.canvasOpaque.color
        )
        .transition(.move(edge: .bottom).combined(with: .opacity))
      } else {
        collapsedPill
      }
    }
    .padding(.trailing, 18)
    .padding(.bottom, 18)
    .onChange(of: subsystemId) { _ in
      sentQuestion = nil
      baselineAssistantMessageId = nil
      promptText = ""
    }
  }

  private var headerRow: some View {
    HStack(spacing: 8) {
      ForgeBotMascotView(
        state: isBusy ? (displayedReply == nil ? .thinking : .streaming) : .idle,
        overrideStyle: mascotStyle,
        scale: 0.22
      )
      .frame(width: 22, height: 22)

      VStack(alignment: .leading, spacing: 1) {
        Text(L10n.t("subsystem.botDock.titleFormat", "\(botName)"))
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        Text(L10n.t("subsystem.botDock.askOrFeedbackForSubsystem", "\(subsystemTitle)"))
          .font(.system(size: 10.5))
          .foregroundStyle(theme.ink.secondary.color)
          .lineLimit(1)
      }

      Spacer(minLength: 4)

      Button {
        onReturnToChat()
      } label: {
        ForgeIcon(systemName: "arrow.up.left.and.arrow.down.right", size: 10.5)
          .foregroundStyle(theme.ink.secondary.color)
          .frame(width: 24, height: 24)
          .forgeHoverFill(cornerRadius: 6)
      }
      .buttonStyle(.plain)
      .help(L10n.t("subsystem.botDock.returnToOriginPage"))
      .accessibilityLabel(L10n.t("subsystem.botDock.returnToOriginPage"))

      Button {
        if let onDismiss {
          onDismiss()
        } else {
          withAnimation(.easeInOut(duration: 0.16)) {
            expanded = false
          }
        }
      } label: {
        ForgeIcon(.chevronDown, size: 10.5)
          .foregroundStyle(theme.ink.secondary.color)
          .frame(width: 24, height: 24)
          .forgeHoverFill(cornerRadius: 6)
      }
      .buttonStyle(.plain)
      .help(L10n.t("subsystem.botDock.collapseFloatingAssistant"))
      .accessibilityLabel(L10n.t("subsystem.botDock.collapseFloatingAssistant"))
    }
  }

  private func conversationCard(sentQuestion: String) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      Text(L10n.t("subsystem.botDock.userMessagePrefix", "\(sentQuestion)"))
        .font(.system(size: 11, weight: .medium))
        .foregroundStyle(theme.ink.secondary.color)
        .lineLimit(2)

      if isBusy {
        HStack(spacing: 6) {
          ProgressView().controlSize(.mini)
          Text(liveStatusText)
            .font(.system(size: 11))
            .foregroundStyle(theme.ink.tertiary.color)
            .lineLimit(1)
        }
      }

      if let reply = displayedReply {
        let bubbles = BotMarkdownReaderSheet.splitIntoBubbles(reply)
        ScrollViewReader { proxy in
          ForgeScrollView {
            LazyVStack(alignment: .leading, spacing: 6) {
              ForEach(Array(bubbles.enumerated()), id: \.offset) { _, bubbleText in
                ForgeContentRenderView(
                  text: bubbleText,
                  style: .from(theme),
                  componentResolver: { extensionHost.resolveActiveComponent(id: $0) },
                  onReplySelection: { selected in
                    promptText = selected
                    onReplySelection(selected)
                  },
                  onComponentAction: onComponentAction,
                  onComponentInvoke: onComponentInvoke
                )
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                  theme.surfaces.card.color,
                  in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                )
              }
              Color.clear
                .frame(height: 1)
                .id("dock-reply-tail")
            }
          }
          .frame(maxHeight: 220)
          .onChange(of: reply.count) { _ in
            guard isBusy else { return }
            DispatchQueue.main.async {
              proxy.scrollTo("dock-reply-tail", anchor: .bottom)
            }
          }
        }
      }
    }
    .padding(9)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(
      theme.surfaces.canvasRecessed.color,
      in: RoundedRectangle(cornerRadius: 9, style: .continuous)
    )
  }

  private var composerRow: some View {
    let canSend = !promptText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    return HStack(spacing: 6) {
      TextField(L10n.t("subsystem.botDock.inputPlaceholder"), text: $promptText)
        .textFieldStyle(.plain)
        .font(.system(size: 12))
        .onSubmit { submitQuestion() }

      if isBusy {
        Button {
          onCancel()
        } label: {
          ForgeIcon(systemName: "stop.fill", size: 9.5)
            .foregroundStyle(theme.semantic.failed.color)
            .frame(width: 26, height: 26)
            .background(
              theme.semantic.failed.color.opacity(0.14),
              in: RoundedRectangle(cornerRadius: 7, style: .continuous)
            )
        }
        .buttonStyle(.plain)
        .help(L10n.t("botComposer.stopGenerating"))
        .accessibilityLabel(L10n.t("botComposer.stop"))
        .accessibilityIdentifier("subsystem.botDock.stop")
      }

      if !isBusy || canSend {
        Button {
          submitQuestion()
        } label: {
          ForgeIcon(systemName: "paperplane.fill", size: 11.5)
            .foregroundStyle(theme.semantic.primaryButtonForeground.color)
            .frame(width: 26, height: 26)
            .background(
              canSend ? theme.semantic.accent.color : theme.ink.tertiary.color.opacity(0.4),
              in: RoundedRectangle(cornerRadius: 7, style: .continuous)
            )
        }
        .buttonStyle(.plain)
        .disabled(!canSend)
        .help(L10n.t("botSpotlight.sendEnter"))
        .accessibilityLabel(L10n.t("botSpotlight.sendEnter"))
      }
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 6)
    .background(
      theme.surfaces.canvasRecessed.color,
      in: RoundedRectangle(cornerRadius: 9, style: .continuous)
    )
  }

  private var collapsedPill: some View {
    Button {
      withAnimation(.easeInOut(duration: 0.16)) {
        expanded = true
      }
    } label: {
      HStack(spacing: 7) {
        ForgeBotMascotView(
          isTyping: isBusy,
          overrideStyle: mascotStyle,
          scale: 0.21
        )
        .frame(width: 20, height: 20)
        Text(L10n.t("subsystem.botDock.askOrFeedbackButton", "\(botName)"))
          .font(.system(size: 12, weight: .medium))
          .foregroundStyle(theme.ink.primary.color)
      }
      .padding(.horizontal, 12)
      .padding(.vertical, 8)
      .background(theme.surfaces.canvasOpaque.color, in: Capsule())
      .overlay(
        Capsule().stroke(theme.strokes.hairline.color.opacity(0.9), lineWidth: 1)
      )
      .shadow(
        color: theme.elevatedShadow.key.color.color,
        radius: theme.elevatedShadow.key.radius,
        x: 0,
        y: theme.elevatedShadow.key.y
      )
    }
    .buttonStyle(.plain)
  }

  private func submitQuestion() {
    let trimmed = promptText.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    baselineAssistantMessageId = latestAssistantMessage?.id
    sentQuestion = trimmed
    promptText = ""
    onSubmitQuestion(trimmed)
  }
}
