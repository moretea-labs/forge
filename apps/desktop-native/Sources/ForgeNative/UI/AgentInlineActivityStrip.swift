import SwiftUI

struct AgentInlineActivityStrip: View {
  let model: NativeWorkspace
  @ObservedObject private var streamState: AgentStreamState
  @ObservedObject private var executionRegistry: ExecutionSessionRegistry
  let activeAutopilotItems: [DetaillessActivityItem]
  @Binding var expanded: Bool
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  init(
    model: NativeWorkspace,
    activeAutopilotItems: [DetaillessActivityItem],
    expanded: Binding<Bool>
  ) {
    self.model = model
    self._streamState = ObservedObject(wrappedValue: model.streamState)
    self._executionRegistry = ObservedObject(wrappedValue: model.executionRegistry)
    self.activeAutopilotItems = activeAutopilotItems
    self._expanded = expanded
  }

  var body: some View {
    let activity = streamState.liveActivity
    let isBusy = executionRegistry.isRunning(threadId: model.selectedThreadId)
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 8) {
        if isBusy {
          ProgressView().controlSize(.small)
        } else {
          ForgeStatusDot(status: activeAutopilotItems.first?.status ?? .running)
        }
        let stripTitle: String = {
          if isBusy, activity != nil {
            return BotCompactLiveFeedback.statusText(
              liveActivity: activity,
              hasPendingDecision: false,
              hasStreamedAnswer: !streamState.streamedAnswer.trimmingCharacters(
                in: .whitespacesAndNewlines
              ).isEmpty,
              fallback: activeAutopilotItems.first?.title
                ?? L10n.t("agentActivityStrip.backgroundRunning")
            )
          }
          return activity?.lastActivity
            ?? activity?.phase
            ?? activeAutopilotItems.first?.title
            ?? L10n.t("agentActivityStrip.backgroundRunning")
        }()
        Text(stripTitle)
        .font(.system(size: 12, weight: .medium))
        .foregroundStyle(theme.ink.primary.color)
        .lineLimit(1)

        if let count = activity?.toolActivityCount, count > 0 {
          ForgeMetaBadge(text: L10n.t("agentActivityStrip.stepCount", "\(count)"), tone: .neutral)
        } else if let firstTask = activeAutopilotItems.first {
          let trimmedProject = firstTask.projectName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
          let badgeText = trimmedProject.isEmpty ? firstTask.status.label : trimmedProject
          ForgeMetaBadge(text: badgeText, tone: .neutral)
            .help(firstTask.taskRef)
          if activeAutopilotItems.count > 1 {
            ForgeMetaBadge(text: L10n.t("agentActivityStrip.totalItems", "\(activeAutopilotItems.count)"), tone: .positive)
          }
        }

        Spacer()

        if let firstTask = activeAutopilotItems.first {
          Button(L10n.t("agentActivityStrip.viewTasks")) {
            ForgeWindowRouter.shared.openTaskItem(firstTask.requirementId)
          }
          .buttonStyle(.forgeGhost)
        }

        if let events = activity?.events, !events.isEmpty {
          Button(expanded ? L10n.t("designSystem.action.collapse") : L10n.t("agentActivityStrip.expand")) {
            withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
              expanded.toggle()
            }
          }
          .buttonStyle(.forgeGhost)
        }

        Button(L10n.t("agentActivityStrip.viewActivity")) {
          ForgeWindowRouter.shared.openActivityPanel(itemId: activeAutopilotItems.first?.id)
        }
        .buttonStyle(.forgeGhost)
      }

      if expanded, let events = activity?.events, !events.isEmpty {
        AgentRecentEvents(events: events)
          .padding(.top, 2)
      }
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 9)
    .background(
      theme.surfaces.canvasRecessed.color,
      in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
        .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
    )
  }
}
