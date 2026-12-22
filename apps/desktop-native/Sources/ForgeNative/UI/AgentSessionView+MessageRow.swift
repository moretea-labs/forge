import AppKit
import ForgeExtensionHost
import SwiftUI

extension AgentSessionView {
  // MARK: - Message Rows (Full Engineering Detail)

  @ViewBuilder
  func messageRow(
    _ message: ChatMessage, activityItems: [DetaillessActivityItem],
    activityByKey: [String: DetaillessActivityItem],
    copiedMessageId: Binding<String?>
  ) -> some View {
    if message.role == "user" {
      BotUserMessageRow(
        message: message,
        showAvatar: false,
        onReedit: { model.reeditMessage(message) }
      )
    } else {
      VStack(alignment: .leading, spacing: 8) {
        HStack(alignment: .center, spacing: 5) {
          ForgeIcon(.sparkles, size: 13)
            .foregroundStyle(theme.ink.tertiary.color)
          Text("Forge Agent")
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(theme.ink.secondary.color)
        }

        ForgeContentRenderView(
          text: message.text,
          style: .from(theme),
          componentResolver: { componentId in
            extensionHost.resolveActiveComponent(id: componentId)
          },
          onReplySelection: { reply in
            model.draft = reply
          },
          onComponentAction: { action, payload in
            model.handleExtensionAction(action: action, payload: payload)
          },
          onComponentInvoke: { action, payload in
            try await model.invokeExtensionHostBridge(actionName: action, params: payload)
          },
          onComponentRepair: { componentId, payloadJSON in
            model.draft =
              L10n.t("agentMessageRow.componentFallbackPrompt", "\(componentId)", "\(String(payloadJSON.prefix(600)))")
            Task { await model.send() }
          }
        )

        if message.incomplete != true {
          BotComponentSuggestionSection(
            model: model,
            threadID: model.thread?.id,
            message: message,
            extensionHost: extensionHost
          )
        }

        let messageActivityId = BotLiveFeedbackProjection.attributedActivityId(for: message)
        let matchedActivityItem = messageActivityId.flatMap { activityByKey[$0] }

        if let item = matchedActivityItem {
          BotMessageActivityLinkView(
            item: item,
            allItems: activityItems,
            messageId: message.id
          )
        } else if let events = message.activityEvents, !events.isEmpty {
          let toolEvents = events.filter { $0.phase == "tool" }
          if !toolEvents.isEmpty {
            ForgeDisclosureRow(showDivider: false) {
              HStack(spacing: 6) {
                Text(L10n.t("agentMessageRow.toolCallsExecuted", "\(message.toolActivityCount ?? toolEvents.count)"))
                  .font(.system(size: 11.5))
                  .foregroundStyle(theme.ink.secondary.color)
                Spacer()
                Button(L10n.t("agentMessageRow.sessionInspector")) {
                  inspectorVisible = true
                }
                .buttonStyle(.forgeGhost)
              }
            } detail: {
              ForEach(toolEvents.prefix(15)) { ev in
                HStack(spacing: 8) {
                  Text(ev.label)
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(theme.ink.primary.color)
                  Spacer()
                  Text(ev.status)
                    .font(.system(size: 10.5))
                    .foregroundStyle(
                      ev.status == "completed"
                        ? theme.ink.tertiary.color : theme.semantic.decision.color)
                }
              }
            }
          }
        } else if let count = message.toolActivityCount, count > 0 {
          Button {
            ForgeWindowRouter.shared.send(
              .openActivityPanel(
                ForgeActivityOpenRequest(
                  itemId: messageActivityId,
                  sourceMessageId: message.id
                )))
          } label: {
            Text(L10n.t("agentMessageRow.toolCallsViewActivity", "\(count)"))
              .font(.system(size: 11))
              .foregroundStyle(theme.ink.tertiary.color)
          }
          .buttonStyle(.plain)
        } else if let summary = BotLiveFeedbackProjection.completedSummaryLine(for: message) {
          HStack(spacing: 6) {
            Text(summary)
              .font(.system(size: 11))
              .foregroundStyle(theme.ink.tertiary.color)
            if let messageActivityId {
              Button(L10n.t("task.action.viewProgress")) {
                ForgeWindowRouter.shared.send(
                  .openActivityPanel(
                    ForgeActivityOpenRequest(
                      itemId: messageActivityId,
                      sourceMessageId: message.id
                    )))
              }
              .buttonStyle(.plain)
              .font(.system(size: 11, weight: .medium))
              .foregroundStyle(theme.ink.secondary.color)
            }
          }
        }

        HStack(spacing: 8) {
          Button(copiedMessageId.wrappedValue == message.id ? L10n.t("extension.renderer.copiedCheckmark") : L10n.t("agentMessageRow.copy")) {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(message.text, forType: .string)
            copiedMessageId.wrappedValue = message.id
            Task {
              try? await Task.sleep(for: .seconds(1.5))
              if copiedMessageId.wrappedValue == message.id { copiedMessageId.wrappedValue = nil }
            }
          }
          .buttonStyle(.forgeGhost)

          if message.incomplete == true {
            Button(message.effectOutcomeUnknown == true ? L10n.t("agentMessageRow.verifyExecution") : L10n.t("agentMessageRow.insertVerifyPrompt")) {
              _ = model.prepareInterruptedTurnReview(message)
            }
            .buttonStyle(.forgeSecondary)
            .disabled(isCurrentThreadRunning || model.thread?.messages.last?.id != message.id)
          }

          let metaParts: [String] = [
            message.modelUsed?.isEmpty == false ? message.modelUsed : nil,
            message.providerTiming?.compactLabel,
            message.usage.map { "\(UsageAnalyticsEngine.formatCompact($0.totalTokens)) tokens" },
          ].compactMap { $0 }
          if !metaParts.isEmpty {
            Text(metaParts.joined(separator: " · "))
              .font(.system(size: 10.5, design: .monospaced))
              .foregroundStyle(theme.ink.tertiary.color)
              .lineLimit(1)
          }
          Spacer()
        }
      }
    }
  }
}
