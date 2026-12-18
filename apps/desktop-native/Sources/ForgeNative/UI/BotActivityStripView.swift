import ForgeExtensionHost
import SwiftUI

/// Single-line live activity bar anchored above the Bot composer (#649 C04/C08).
struct BotParallelActivityBarView: View {
  let activeItems: [DetaillessActivityItem]
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    let branches = activeItems.map(ActivityExecutionBranch.init(from:))
    let first = activeItems.first
    let snapshot = ActivityTopologySnapshot.build(
      goalTitle: first?.title ?? L10n.t("botActivityStrip.parallelActivity"),
      goalRef: first?.taskRef ?? "",
      primaryStatus: first?.status ?? .running,
      branches: branches
    )
    Button {
      ForgeWindowRouter.shared.openActivityPanel(itemId: first?.id)
    } label: {
      HStack(spacing: 8) {
        Circle()
          .fill(
            snapshot.attentionCount > 0
              ? theme.semantic.decision.color : theme.semantic.accent.color
          )
          .frame(width: 6, height: 6)
        Text(
          snapshot.isParallel
            ? snapshot.summaryLine
            : "\(first?.dimensions.primaryStatusLabel ?? L10n.t("menubar.status.running")) · \(first?.title ?? "")"
        )
        .font(.system(size: 11.5, weight: .medium))
        .foregroundStyle(theme.ink.primary.color)
        .monospacedDigit()
        .lineLimit(1)
        Spacer(minLength: 8)
        Text(L10n.t("botActivityStrip.openActivity"))
          .font(.system(size: 11, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
        ForgeIcon(systemName: "chevron.right", size: 9.5)
          .foregroundStyle(theme.ink.tertiary.color)
      }
      .padding(.horizontal, 11)
      .padding(.vertical, 6)
      .background(
        theme.surfaces.canvasRecessed.color,
        in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
      )
      .overlay(
        RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
          .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
      )
    }
    .buttonStyle(.plain)
  }
}

/// Single-line activity entry beneath a Bot assistant bubble (#649 C04/C08).
struct BotMessageActivityLinkView: View {
  let item: DetaillessActivityItem
  let allItems: [DetaillessActivityItem]
  let messageId: String
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    let snapshot = ActivityTopologySnapshot.build(primary: item, allItems: allItems)
    Button {
      ForgeWindowRouter.shared.send(
        .openActivityPanel(ForgeActivityOpenRequest(itemId: item.id, sourceMessageId: messageId)))
    } label: {
      HStack(spacing: 8) {
        Circle()
          .fill(dotColor(for: snapshot.overallStatus))
          .frame(width: 6, height: 6)
        Text(snapshot.isParallel ? snapshot.summaryLine : item.title)
          .font(.system(size: 12, weight: .medium))
          .foregroundStyle(theme.ink.primary.color)
          .monospacedDigit()
          .lineLimit(1)
        if !snapshot.isParallel {
          Text("·")
            .foregroundStyle(theme.ink.tertiary.color)
          Text(item.blocker ?? item.stageSummary)
            .font(.system(size: 11.5))
            .foregroundStyle(
              item.blocker != nil ? theme.semantic.decision.color : theme.ink.secondary.color
            )
            .lineLimit(1)
        }
        Spacer(minLength: 8)
        Text(L10n.t("task.action.viewProgress"))
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
        ForgeIcon(systemName: "chevron.right", size: 9.5)
          .foregroundStyle(theme.ink.tertiary.color)
      }
      .padding(.horizontal, 10)
      .padding(.vertical, 7)
      .background(
        theme.surfaces.canvasRecessed.color,
        in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
      )
      .overlay(
        RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
          .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
      )
    }
    .buttonStyle(.plain)
  }

  private func dotColor(for status: ForgeTaskStatus) -> Color {
    switch status {
    case .failed: return theme.semantic.failed.color
    case .waitingDecision, .blocked: return theme.semantic.decision.color
    case .delivered: return theme.semantic.delivered.color
    default: return theme.semantic.accent.color
    }
  }
}

struct AgentSessionStreamingRow: View {
  let requirementId: String?
  @ObservedObject var extensionHost: ForgeExtensionHostCoordinator
  @ObservedObject var streamState: AgentStreamState
  let onReplySelection: (String) -> Void
  let onComponentAction: (String, Any?) -> Void
  let onComponentInvoke: (String, Any?) async throws -> Any?
  let onComponentRepair: (String, String) -> Void
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 8) {
        ProgressView().controlSize(.small)
        Text(streamState.liveActivity?.lastActivity ?? streamState.liveActivity?.phase ?? L10n.t("botActivityStrip.processing"))
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
          .lineLimit(1)
        Button(L10n.t("agentActivityStrip.viewActivity")) {
          ForgeWindowRouter.shared.openActivityPanel(itemId: requirementId)
        }
        .buttonStyle(.forgeGhost)
      }

      if let events = streamState.liveActivity?.events, !events.isEmpty {
        VStack(alignment: .leading, spacing: 4) {
          ForEach(events.suffix(4)) { ev in
            HStack(spacing: 6) {
              Circle()
                .fill(
                  ev.status == "completed"
                    ? theme.semantic.delivered.color
                    : (ev.status == "failed"
                      ? theme.semantic.decision.color : theme.semantic.accent.color)
                )
                .frame(width: 5, height: 5)
              Text(ev.label)
                .font(.system(size: 11, design: .monospaced))
                .foregroundStyle(theme.ink.secondary.color)
                .lineLimit(1)
            }
          }
        }
        .padding(.leading, 2)
      }

      if !streamState.streamedReasoning.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        Text(streamState.streamedReasoning)
          .font(.system(size: 11.5))
          .foregroundStyle(theme.ink.tertiary.color)
          .fixedSize(horizontal: false, vertical: true)
          .padding(.horizontal, 10)
          .padding(.vertical, 8)
          .background(
            theme.surfaces.canvasRecessed.color,
            in: RoundedRectangle(cornerRadius: 8, style: .continuous)
          )
      }

      if !streamState.streamedAnswer.isEmpty {
        ForgeContentRenderView(
          text: streamState.streamedAnswer,
          style: .from(theme),
          componentResolver: { componentId in
            extensionHost.resolveActiveComponent(id: componentId)
          },
          onReplySelection: onReplySelection,
          onComponentAction: onComponentAction,
          onComponentInvoke: onComponentInvoke,
          onComponentRepair: onComponentRepair
        )
      }
    }
  }
}
