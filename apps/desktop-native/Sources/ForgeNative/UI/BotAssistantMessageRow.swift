import AppKit
import ForgeExtensionHost
import SwiftUI

struct BotAssistantMessageRow: View {
  let model: NativeWorkspace
  @ObservedObject var extensionHost: ForgeExtensionHostCoordinator
  let message: ChatMessage
  let botName: String
  let mascotStyle: ForgeBotMascotStyle
  let threadID: String?
  var showAvatar: Bool = true
  var isLatestAssistant: Bool = false
  var isBusy: Bool = false
  var isLastMessageInThread: Bool = false
  var hasPendingDecision: Bool = false
  let onPreviewComponent: (ForgeExtensionRegistryEntry) -> Void

  @State private var hovering = false
  @State private var copied = false
  @State private var pinningComponentId: String?
  @State private var pinFeedbackBubbleIndex: Int?
  @State private var pinError: String?
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  static func shouldShowInlineDocumentAction(for text: String) -> Bool {
    if BotArtifactsCollector.extractFirstHTMLDesign(from: text) != nil {
      return true
    }
    return BotMarkdownReaderSheet.shouldPromoteToDocumentCard(text)
  }

  private var mascotState: ForgeBotMascotState {
    if hasPendingDecision { return .waitingDecision }
    if isLatestAssistant && message.incomplete != true { return .completed }
    return .idle
  }

  private var updatedComponentEntries: [ForgeExtensionRegistryEntry] {
    let ids = Set(BotLiveFeedbackProjection.updatedComponentIds(for: message))
    guard !ids.isEmpty else { return [] }
    return extensionHost.entries.filter { $0.kind == .component && ids.contains($0.id) }
  }

  var body: some View {
    HStack(alignment: .top, spacing: 12) {
      if showAvatar {
        ForgeBotMascotView(
          state: mascotState, overrideStyle: mascotStyle, scale: 0.35
        )
        .frame(width: 34, height: 34)
        .padding(.top, 2)
      } else {
        Color.clear.frame(width: 34, height: 1)
      }
      VStack(alignment: .leading, spacing: 10) {
        if showAvatar {
          Text(botName)
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(theme.ink.tertiary.color)
        }

        let bubbles = BotMarkdownReaderSheet.splitIntoBubbles(message.text)
        VStack(alignment: .leading, spacing: 6) {
          ForEach(Array(bubbles.enumerated()), id: \.offset) { index, bubbleText in
            let isLastBubble = index == bubbles.count - 1
            VStack(alignment: .leading, spacing: 10) {
              ForgeContentRenderView(
                text: bubbleText,
                style: .from(theme),
                componentResolver: { extensionHost.resolveActiveComponent(id: $0) },
                onReplySelection: { model.draft = $0 },
                onComponentAction: { model.handleExtensionAction(action: $0, payload: $1) },
                onComponentInvoke: {
                  try await model.invokeExtensionHostBridge(actionName: $0, params: $1)
                },
                onComponentRepair: repairComponent,
                onComponentPinAsMicroApp: { componentId, title in
                  guard pinningComponentId == nil else { return }
                  pinningComponentId = componentId
                  pinFeedbackBubbleIndex = index
                  pinError = nil
                  Task { @MainActor in
                    defer { pinningComponentId = nil }
                    do {
                      let raw = try await ForgeBridge.request(
                        "ext_mutate_def",
                        [
                          "action": "pin_component_as_subsystem",
                          "componentId": componentId,
                          "title": title,
                        ]
                      )
                      await model.refreshExtensionCatalog()
                      pinFeedbackBubbleIndex = nil
                      if let subId = (raw["entry"] as? [String: Any])?["id"] as? String,
                        !subId.isEmpty
                      {
                        ForgeWindowRouter.shared.openSubsystem(subId)
                      }
                    } catch {
                      pinError = ForgeBridgeErrorLocalizer.presentableNotice(
                        error.localizedDescription
                      ).message
                    }
                  }
                }
              )

              if (pinFeedbackBubbleIndex == index || (pinFeedbackBubbleIndex == nil && isLastBubble))
                && (pinningComponentId != nil || (pinError?.isEmpty == false))
              {
                HStack(spacing: 6) {
                  if pinningComponentId != nil {
                    ProgressView()
                      .controlSize(.small)
                    Text(L10n.t("componentPreview.pinningAsApp"))
                      .font(.system(size: 11))
                      .foregroundStyle(theme.ink.secondary.color)
                  } else if let pinError, !pinError.isEmpty {
                    ForgeIcon(.alertTriangle, size: 11)
                      .foregroundStyle(theme.semantic.decision.color)
                    Text(L10n.t("componentPreview.pinFailed", pinError))
                      .font(.system(size: 11))
                      .foregroundStyle(theme.semantic.decision.color)
                      .lineLimit(2)
                    Spacer(minLength: 4)
                    Button {
                      self.pinError = nil
                      self.pinFeedbackBubbleIndex = nil
                    } label: {
                      ForgeIcon(.x, size: 10)
                        .foregroundStyle(theme.ink.tertiary.color)
                    }
                    .buttonStyle(.plain)
                  }
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 5)
                .background(
                  theme.surfaces.canvasRecessed.color,
                  in: RoundedRectangle(cornerRadius: 8, style: .continuous)
                )
              }

              if isLastBubble && message.incomplete != true {
                let htmlDraft = BotArtifactsCollector.extractFirstHTMLDesign(from: message.text)
                if let htmlDraft {
                  BotHTMLDesignCard(
                    title: htmlDraft.title,
                    charCount: htmlDraft.html.count,
                    onOpenPreview: {
                      ForgeWindowRouter.shared.send(
                        .openDocumentWorkspace(
                          ForgeDocumentWorkspaceRequest(
                            messageId: message.id,
                            title: htmlDraft.title,
                            markdown: htmlDraft.html,
                            botName: botName,
                            kind: .htmlDesign
                          )
                        )
                      )
                    }
                  )
                }
                let extractedMarkdown = BotMarkdownReaderSheet.extractPrimaryMarkdownDocument(from: message.text)
                let showMarkdownCard = BotMarkdownReaderSheet.shouldPromoteToDocumentCard(message.text)
                  && (htmlDraft == nil || BotMarkdownReaderSheet.headingCount(in: extractedMarkdown ?? message.text) >= 2)
                if showMarkdownCard, let docBody = extractedMarkdown {
                  BotMarkdownDocumentCard(
                    title: BotMarkdownReaderSheet.suggestedTitle(from: docBody),
                    markdown: docBody,
                    onOpenWorkspace: { openMarkdownInDocumentWorkspace(docBody) }
                  )
                }
                BotComponentSuggestionSection(
                  model: model, threadID: threadID, message: message, extensionHost: extensionHost
                )
                BotUpdatedComponentsStrip(
                  entries: updatedComponentEntries,
                  onPreview: onPreviewComponent,
                  onRollback: rollbackUpdatedComponent
                )
              }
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
        .contextMenu {
          Button {
            quoteThisMessage()
          } label: {
            ForgeLabel(L10n.t("bot.decision.quoteReply"), icon: .cornerUpLeft)
          }
          Button(action: copyMessage) {
            ForgeLabel(L10n.t("agentMessageRow.copy"), icon: .copy)
          }
          if Self.shouldShowInlineDocumentAction(for: message.text) {
            Button(action: openInDocumentWorkspace) {
              ForgeLabel(L10n.t("docWorkspace.openInWorkspace"), icon: .fileText)
            }
          }
          Button {
            let actId = BotLiveFeedbackProjection.attributedActivityId(for: message)
            ForgeWindowRouter.shared.send(
              .openActivityPanel(
                ForgeActivityOpenRequest(itemId: actId, sourceMessageId: message.id)))
          } label: {
            ForgeLabel(L10n.t("activityCorner.viewInActivity"), icon: .clock)
          }
        }

        if BotTurnCheckpointTerminalCard.shouldDisplay(for: message) {
          BotTurnCheckpointTerminalCard(model: model, message: message, isBusy: isBusy)
        }

        let messageActivityId = BotLiveFeedbackProjection.attributedActivityId(for: message)
        let completedSummary = BotLiveFeedbackProjection.completedSummaryLine(for: message)
        let isSummaryWarning = BotLiveFeedbackProjection.completedSummaryIsWarning(for: message)
        let failoverNote = BotLiveFeedbackProjection.failoverBadgeLine(for: message)
        if let messageActivityId {
          BotCompactTaskCapsule(
            summary: completedSummary,
            activityId: messageActivityId,
            isWarning: isSummaryWarning
          ) {
            ForgeWindowRouter.shared.send(
              .openActivityPanel(
                ForgeActivityOpenRequest(
                  itemId: messageActivityId, sourceMessageId: message.id)))
          }
        } else if let completedSummary {
          Button {
            ForgeWindowRouter.shared.send(
              .openActivityPanel(
                ForgeActivityOpenRequest(itemId: nil, sourceMessageId: message.id)))
          } label: {
            Text(completedSummary)
              .font(.system(size: 11))
              .foregroundStyle(theme.ink.tertiary.color)
          }
          .buttonStyle(.plain)
        }

        let hasDetachedHandle = isLastMessageInThread
          && (message.text.contains("LOCAL_FORGE_PROCESS_NOT_MANAGED")
            || message.text.contains("LOCAL_FORGE_PROCESS_HANDLE_EXPIRED"))
        if hasDetachedHandle {
          Text(L10n.t("botAssistantRow.detachedProcessHint"))
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.tertiary.color)
            .fixedSize(horizontal: false, vertical: true)
        }
        let showRecoveryActions = message.incomplete == true || hasDetachedHandle
        if failoverNote != nil || showRecoveryActions {
          ForgeFlowLayout(alignment: .leading, spacing: 6) {
            if let failoverNote { BotFailoverRouteNotice(note: failoverNote) }
            if showRecoveryActions {
              if message.incomplete == true {
                Button(message.effectOutcomeUnknown == true ? L10n.t("agentMessageRow.verifyExecution") : L10n.t("botAssistantRow.continueVerify")) {
                  _ = model.prepareInterruptedTurnReview(message)
                }
                .buttonStyle(.forgeSecondary)
                .disabled(isBusy || !isLastMessageInThread)
              }
              if message.effectOutcomeUnknown == true || hasDetachedHandle {
                Button(L10n.t("botAssistantRow.acknowledgeAndContinue")) {
                  model.acknowledgeUnrecoverableProcess(in: message)
                }
                .buttonStyle(.forgeSecondary)
                .disabled(isBusy || !isLastMessageInThread)
              }
              if message.incomplete == true && message.effectOutcomeUnknown != true {
                Button(L10n.t("bot.intent.switchModel.title")) {
                  model.openInlineModelSwitcher(
                    afterMessageId: message.id,
                    retryPrompt: NativeWorkspace.incompleteTurnContinuationPrompt
                  )
                }
                .buttonStyle(.forgeSecondary)
                .disabled(isBusy)
              }
            }
          }
        }
        HStack(spacing: 8) {
          HStack(spacing: 2) {
            Button {
              quoteThisMessage()
            } label: {
              HStack(alignment: .center, spacing: 4) {
                ForgeIcon(.cornerUpLeft, size: 11.5)
                Text(L10n.t("bot.decision.quoteReply"))
                  .font(.system(size: 11.5, weight: .medium))
                  .lineLimit(1)
              }
              .fixedSize(horizontal: true, vertical: false)
              .foregroundStyle(theme.ink.tertiary.color)
              .padding(.horizontal, 7)
              .padding(.vertical, 3)
              .forgeHoverFill(cornerRadius: 6)
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("bot.assistantRow.quoteReply")

            Button(action: copyMessage) {
              HStack(alignment: .center, spacing: 4) {
                ForgeIcon(copied ? .check : .copy, size: 12.5)
                Text(copied ? L10n.t("botAssistantRow.copied") : L10n.t("agentMessageRow.copy"))
                  .font(.system(size: 11.5, weight: .medium))
                  .lineLimit(1)
              }
              .fixedSize(horizontal: true, vertical: false)
              .foregroundStyle(copied ? theme.semantic.delivered.color : theme.ink.tertiary.color)
              .padding(.horizontal, 7)
              .padding(.vertical, 3)
              .forgeHoverFill(cornerRadius: 6)
            }
            .buttonStyle(.plain)

            if Self.shouldShowInlineDocumentAction(for: message.text) {
              Button(action: openInDocumentWorkspace) {
                HStack(alignment: .center, spacing: 4) {
                  ForgeIcon(.fileText, size: 11.5)
                  Text(L10n.t("docWorkspace.openInWorkspace"))
                    .font(.system(size: 11.5, weight: .medium))
                    .lineLimit(1)
                }
                .fixedSize(horizontal: true, vertical: false)
                .foregroundStyle(theme.ink.tertiary.color)
                .padding(.horizontal, 7)
                .padding(.vertical, 3)
                .forgeHoverFill(cornerRadius: 6)
              }
              .buttonStyle(.plain)
            }

            Button {
              ForgeWindowRouter.shared.send(
                .openActivityPanel(
                  ForgeActivityOpenRequest(itemId: messageActivityId, sourceMessageId: message.id)))
            } label: {
              HStack(alignment: .center, spacing: 4) {
                ForgeIcon(.clock, size: 11.5)
                Text(L10n.t("activityCorner.viewInActivity"))
                  .font(.system(size: 11.5, weight: .medium))
                  .lineLimit(1)
              }
              .fixedSize(horizontal: true, vertical: false)
              .foregroundStyle(theme.ink.tertiary.color)
              .padding(.horizontal, 7)
              .padding(.vertical, 3)
              .forgeHoverFill(cornerRadius: 6)
            }
            .buttonStyle(.plain)
          }
          .opacity(hovering || copied || isLatestAssistant ? 1 : 0.18)

          Spacer()
        }
        .frame(minHeight: 22)
      }
      Spacer(minLength: 0)
    }
    .contentShape(Rectangle())
    .onHover { hovering = $0 }
    .animation(reduceMotion ? nil : ForgeTheme.interactiveSpring, value: hovering)
  }

  private func repairComponent(_ componentId: String, payloadJSON: String) {
    model.draft =
      L10n.t("botAssistantRow.componentFallbackPrompt", "\(componentId)", "\(String(payloadJSON.prefix(500)))")
    Task { await model.sendOrAppendInBot() }
  }

  private func rollbackUpdatedComponent(_ entry: ForgeExtensionRegistryEntry) {
    Task {
      _ = try? await ForgeBridge.request(
        "ext_mutate_def",
        [
          "action": "rollback_component", "id": entry.id,
          "targetVersion": entry.activeVersion - 1,
        ]
      )
      _ = await model.refreshExtensionCatalog()
    }
  }

  private func copyMessage() {
    NSPasteboard.general.clearContents()
    NSPasteboard.general.setString(message.text, forType: .string)
    copied = true
    Task { @MainActor in
      try? await Task.sleep(for: .seconds(1.5))
      copied = false
    }
  }

  private func quoteThisMessage() {
    let withoutWidgets = BotMarkdownReaderSheet.stripInlineWidgetFences(message.text)
    let cleaned = withoutWidgets
      .components(separatedBy: .newlines)
      .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { !$0.isEmpty && !$0.hasPrefix("```") && !$0.hasPrefix("~~~") }
      .joined(separator: " ")
    let fallback = message.text.trimmingCharacters(in: .whitespacesAndNewlines)
    let snippet = cleaned.isEmpty ? fallback : cleaned
    model.composerState.quoteDecision(
      BotQuotedDecision(
        id: "msg:\(message.id)",
        title: botName,
        projectName: nil,
        summary: snippet.count > 160 ? String(snippet.prefix(160)) + "…" : snippet,
        requirementId: message.requirementId,
        requestId: nil,
        isMessageReply: true
      )
    )
  }

  private func openInDocumentWorkspace() {
    if let htmlDraft = BotArtifactsCollector.extractFirstHTMLDesign(from: message.text) {
      let extractedMarkdown = BotMarkdownReaderSheet.extractPrimaryMarkdownDocument(from: message.text)
      if extractedMarkdown == nil || BotMarkdownReaderSheet.headingCount(in: extractedMarkdown ?? "") < 2 {
        ForgeWindowRouter.shared.send(
          .openDocumentWorkspace(
            ForgeDocumentWorkspaceRequest(
              messageId: message.id,
              title: htmlDraft.title,
              markdown: htmlDraft.html,
              botName: botName,
              kind: .htmlDesign
            )
          )
        )
        return
      }
    }
    let cleanMarkdown = BotMarkdownReaderSheet.extractPrimaryMarkdownDocument(from: message.text) ?? message.text
    openMarkdownInDocumentWorkspace(cleanMarkdown)
  }

  private func openMarkdownInDocumentWorkspace(_ markdown: String) {
    ForgeWindowRouter.shared.send(
      .openDocumentWorkspace(
        ForgeDocumentWorkspaceRequest(
          messageId: message.id,
          title: BotMarkdownReaderSheet.suggestedTitle(from: markdown),
          markdown: markdown,
          botName: botName
        )
      )
    )
  }
}
