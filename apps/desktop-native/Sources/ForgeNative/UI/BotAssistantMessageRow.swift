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
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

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

        ForgeContentRenderView(
          text: message.text,
          style: .from(theme),
          componentResolver: { extensionHost.resolveActiveComponent(id: $0) },
          onReplySelection: { model.draft = $0 },
          onComponentAction: { model.handleExtensionAction(action: $0, payload: $1) },
          onComponentInvoke: {
            try await model.invokeExtensionHostBridge(actionName: $0, params: $1)
          },
          onComponentRepair: { componentId, payloadJSON in
            model.draft =
              L10n.t("botAssistantRow.componentFallbackPrompt", "\(componentId)", "\(String(payloadJSON.prefix(500)))")
            Task { await model.sendOrAppendInBot() }
          }
        )

        if message.incomplete != true {
          BotComponentSuggestionSection(
            model: model, threadID: threadID, message: message, extensionHost: extensionHost
          )
          BotUpdatedComponentsStrip(
            entries: updatedComponentEntries,
            onPreview: onPreviewComponent,
            onRollback: { entry in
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
          )
        }

        let messageActivityId = BotLiveFeedbackProjection.attributedActivityId(for: message)
        let completedSummary = BotLiveFeedbackProjection.completedSummaryLine(for: message)
        let failoverNote = BotLiveFeedbackProjection.failoverBadgeLine(for: message)
        if let messageActivityId {
          BotCompactTaskCapsule(summary: completedSummary, activityId: messageActivityId) {
            ForgeWindowRouter.shared.send(
              .openActivityPanel(
                ForgeActivityOpenRequest(
                  itemId: messageActivityId, sourceMessageId: message.id)))
          }
        } else if let completedSummary {
          Text(completedSummary)
            .font(.system(size: 11))
            .foregroundStyle(theme.ink.tertiary.color)
        }

        HStack(spacing: 8) {
          if let failoverNote { BotFailoverRouteNotice(note: failoverNote) }
          if message.incomplete == true {
            Button(message.effectOutcomeUnknown == true ? L10n.t("agentMessageRow.verifyExecution") : L10n.t("botAssistantRow.continueVerify")) {
              _ = model.prepareInterruptedTurnReview(message)
            }
            .buttonStyle(.forgeSecondary)
            .disabled(isBusy || !isLastMessageInThread)
            if message.effectOutcomeUnknown != true {
              Button(L10n.t("bot.intent.switchModel.title")) {
                model.openInlineModelSwitcher(
                  afterMessageId: message.id,
                  retryPrompt: NativeWorkspace.incompleteTurnContinuationPrompt
                )
              }
              .buttonStyle(.forgeSecondary).disabled(isBusy)
            }
          }

          Button {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(message.text, forType: .string)
            copied = true
            Task {
              try? await Task.sleep(for: .seconds(1.5))
              copied = false
            }
          } label: {
            HStack(alignment: .center, spacing: 4) {
              ForgeIcon(copied ? .check : .copy, size: 12.5)
              Text(copied ? L10n.t("botAssistantRow.copied") : L10n.t("agentMessageRow.copy"))
                .font(.system(size: 11.5, weight: .medium))
            }
            .foregroundStyle(copied ? theme.semantic.delivered.color : theme.ink.tertiary.color)
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .forgeHoverFill(cornerRadius: 6)
          }
          .buttonStyle(.plain)
          .opacity(hovering || copied ? 1 : 0)
          .allowsHitTesting(hovering || copied)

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
}
