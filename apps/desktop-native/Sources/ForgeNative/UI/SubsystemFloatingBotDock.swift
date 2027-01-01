import ForgeExtensionHost
import SwiftUI

private struct DockTailMaxYKey: PreferenceKey {
  static var defaultValue: CGFloat = 0
  static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
    value = nextValue()
  }
}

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
  var workspace: NativeWorkspace? = nil
  var botId: String? = nil
  var pendingDecisionCards: [DetaillessInboxDedupeItem] = []
  var waitingDecisionTasks: [DetaillessActivityItem] = []
  var pendingFollowUps: [ForgeBotFollowUpItem] = []
  var onEditQueuedFollowUp: ((UUID) -> String?)? = nil
  var onCancelQueuedFollowUp: ((UUID) -> Void)? = nil
  var onHandleWaitingTask: ((String) -> Void)? = nil
  var onOpenSettings: ((SettingsTab) -> Void)? = nil

  @State private var expanded = true
  @State private var promptText = ""
  @State private var sentQuestion: String?
  @State private var baselineAssistantMessageId: String?
  @State private var quotedDecision: BotQuotedDecision? = nil
  @State private var isNearBottom = true
  @State private var scrollViewportHeight: CGFloat = 220
  @StateObject private var voiceDictation = AgentVoiceDictation()
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  static func shouldOverwriteActiveTurnBaseline(isBusy: Bool) -> Bool {
    !isBusy
  }

  private var hasPendingDecision: Bool {
    !pendingDecisionCards.isEmpty || !waitingDecisionTasks.isEmpty
  }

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

  private var liveSteps: [BotLiveFeedbackProjection.LiveExecutionStep] {
    BotCompactLiveFeedback.recentSteps(from: streamState.liveActivity?.events)
  }

  private var liveStatusText: String {
    BotCompactLiveFeedback.statusText(
      liveActivity: streamState.liveActivity,
      hasPendingDecision: hasPendingDecision,
      hasStreamedAnswer: displayedReply != nil,
      fallback: L10n.t("subsystem.botDock.thinkingWithData")
    )
  }

  var body: some View {
    VStack(alignment: .trailing, spacing: 8) {
      if expanded || onDismiss != nil {
        VStack(alignment: .leading, spacing: 10) {
          headerRow

          if let workspace, hasPendingDecision {
            BotDecisionCardsSection(
              model: workspace,
              botId: botId ?? workspace.selectedBotId,
              botName: botName,
              botMascotStyle: mascotStyle,
              pendingDecisionCards: pendingDecisionCards,
              waitingDecisionTasks: waitingDecisionTasks,
              isBotMode: true,
              compactCollapsedByDefault: true,
              onQuoteDecision: { decision in
                quotedDecision = decision
              },
              onHandleWaitingTask: onHandleWaitingTask,
              onOpenSettings: onOpenSettings
            )
            .accessibilityIdentifier("subsystem.botDock.decisions")
          }

          if let sentQuestion {
            conversationCard(sentQuestion: sentQuestion)
          }

          if !pendingFollowUps.isEmpty {
            VStack(alignment: .trailing, spacing: 6) {
              ForEach(pendingFollowUps) { queued in
                BotQueuedFollowUpRow(
                  item: queued,
                  compact: true,
                  onEdit: {
                    if let removedText = onEditQueuedFollowUp?(queued.id) {
                      let existing = promptText.trimmingCharacters(in: .whitespacesAndNewlines)
                      promptText = existing.isEmpty ? removedText : "\(existing)\n\(removedText)"
                    }
                  },
                  onCancel: {
                    onCancelQueuedFollowUp?(queued.id)
                  }
                )
              }
            }
            .accessibilityIdentifier("subsystem.botDock.queuedFollowUps")
          }

          if let quote = quotedDecision {
            quotedDecisionStrip(quote)
          }

          VoiceDictationInlineAccessory(voiceDictation: voiceDictation) { transcript in
            promptText = AgentVoiceDictation.mergedDraft(promptText, transcript: transcript)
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
      voiceDictation.cancel()
      sentQuestion = nil
      baselineAssistantMessageId = nil
      quotedDecision = nil
      promptText = ""
      isNearBottom = true
    }
    .onDisappear {
      voiceDictation.cancel()
    }
    .onChange(of: isBusy) { nowBusy in
      if nowBusy {
        isNearBottom = true
      }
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
        if !liveSteps.isEmpty || displayedReply != nil {
          HStack(spacing: 6) {
            Circle().fill(theme.semantic.accent.color.opacity(0.9)).frame(width: 6, height: 6)
            Text(liveStatusText)
              .font(.system(size: 11, weight: .medium))
              .foregroundStyle(theme.ink.secondary.color)
              .lineLimit(1)
          }
          .padding(.horizontal, 8)
          .padding(.vertical, 3)
          .background(theme.surfaces.controlSecondary.color.opacity(0.55), in: Capsule())
        }

        BotCompactLiveStepsList(steps: liveSteps)

        if displayedReply == nil && liveSteps.isEmpty {
          HStack(spacing: 6) {
            ProgressView().controlSize(.mini)
            Text(liveStatusText)
              .font(.system(size: 11))
              .foregroundStyle(theme.ink.tertiary.color)
              .lineLimit(1)
          }
          .padding(.horizontal, 10)
          .padding(.vertical, 7)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(
            theme.surfaces.card.color,
            in: RoundedRectangle(cornerRadius: 10, style: .continuous)
          )
          .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
              .strokeBorder(theme.strokes.hairline.color.opacity(0.82), lineWidth: 0.5)
          )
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
                .overlay(
                  RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .strokeBorder(theme.strokes.hairline.color.opacity(0.82), lineWidth: 0.5)
                )
              }
              if !isBusy,
                let docBody = BotMarkdownReaderSheet.promotedMarkdownDocument(from: reply)
              {
                BotMarkdownDocumentCard(
                  title: BotMarkdownReaderSheet.suggestedTitle(from: docBody),
                  markdown: docBody,
                  onOpenWorkspace: {
                    ForgeWindowRouter.shared.send(
                      .openDocumentWorkspace(
                        ForgeDocumentWorkspaceRequest(
                          messageId: latestAssistantMessage?.id ?? "dock-\(subsystemId)",
                          title: BotMarkdownReaderSheet.suggestedTitle(from: docBody),
                          markdown: docBody,
                          botName: botName
                        )
                      )
                    )
                  }
                )
              }
              Color.clear
                .frame(height: 1)
                .background(
                  GeometryReader { tailGeo in
                    Color.clear.preference(
                      key: DockTailMaxYKey.self,
                      value: tailGeo.frame(in: .named("dock-reply-scroll")).maxY
                    )
                  }
                )
                .id("dock-reply-tail")
            }
          }
          .coordinateSpace(name: "dock-reply-scroll")
          .background(
            GeometryReader { vpGeo in
              Color.clear
                .onAppear { scrollViewportHeight = max(1, vpGeo.size.height) }
                .onChange(of: vpGeo.size.height) { scrollViewportHeight = max(1, $0) }
            }
          )
          .onPreferenceChange(DockTailMaxYKey.self) { tailMaxY in
            let near = tailMaxY <= scrollViewportHeight + 56
            if isNearBottom != near {
              isNearBottom = near
            }
          }
          .overlay(alignment: .bottom) {
            if !isNearBottom {
              BotJumpToLatestPill(
                isStreaming: isBusy,
                hiddenAfter: 0
              ) {
                isNearBottom = true
                withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
                  proxy.scrollTo("dock-reply-tail", anchor: .bottom)
                }
              }
              .padding(.bottom, 6)
              .transition(reduceMotion ? .opacity : .move(edge: .bottom).combined(with: .opacity))
            }
          }
          .frame(maxHeight: 220)
          .onReceive(
            streamState.$streamedAnswer
              .dropFirst()
              .throttle(for: .milliseconds(140), scheduler: RunLoop.main, latest: true)
          ) { answer in
            guard isBusy, isNearBottom, !answer.isEmpty else { return }
            proxy.scrollTo("dock-reply-tail", anchor: .bottom)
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
    let canSend = !voiceDictation.blocksSend
      && !promptText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    return HStack(spacing: 6) {
      TextField(L10n.t("subsystem.botDock.inputPlaceholder"), text: $promptText)
        .textFieldStyle(.plain)
        .font(.system(size: 12))
        .onSubmit { submitQuestion() }

      VoiceDictationTriggerButton(
        voiceDictation: voiceDictation,
        onInsertTranscript: { transcript in
          promptText = AgentVoiceDictation.mergedDraft(promptText, transcript: transcript)
        },
        targetSize: 26,
        iconSize: 11.5,
        cornerRadius: 7,
        accessibilityId: "subsystem.botDock.voiceDictation"
      )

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

  private func quotedDecisionStrip(_ quote: BotQuotedDecision) -> some View {
    HStack(spacing: 6) {
      ForgeIcon(systemName: "quote.opening", size: 9.5)
        .foregroundStyle(theme.semantic.accent.color)
      Text(quote.title)
        .font(.system(size: 11, weight: .medium))
        .foregroundStyle(theme.ink.secondary.color)
        .lineLimit(1)
      Spacer(minLength: 4)
      Button {
        quotedDecision = nil
      } label: {
        ForgeIcon(.x, size: 9.5)
          .foregroundStyle(theme.ink.tertiary.color)
          .frame(width: 18, height: 18)
          .forgeHoverFill(cornerRadius: 4)
      }
      .buttonStyle(.plain)
      .help(L10n.t("bot.composer.clearQuotedDecision"))
      .accessibilityLabel(L10n.t("bot.composer.clearQuotedDecision"))
      .accessibilityIdentifier("subsystem.botDock.clearQuotedDecision")
    }
    .padding(.horizontal, 8)
    .padding(.vertical, 5)
    .background(
      theme.surfaces.canvasRecessed.color,
      in: RoundedRectangle(cornerRadius: 7, style: .continuous)
    )
    .accessibilityIdentifier("subsystem.botDock.quotedDecisionStrip")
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
        if hasPendingDecision {
          ForgeStatusDot(status: .waitingDecision, size: 6.5)
            .accessibilityIdentifier("subsystem.botDock.pendingDecisionDot")
        }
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
    guard !voiceDictation.blocksSend else { return }
    let trimmed = promptText.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return }
    let outgoing = quotedDecision.map { $0.formattedPromptPrefix + trimmed } ?? trimmed
    if Self.shouldOverwriteActiveTurnBaseline(isBusy: isBusy) {
      baselineAssistantMessageId = latestAssistantMessage?.id
      sentQuestion = trimmed
      isNearBottom = true
    }
    quotedDecision = nil
    promptText = ""
    onSubmitQuestion(outgoing)
  }
}
