import ForgeExtensionHost
import SwiftUI

struct BotInlineAutopilotBody: View {
  let context: BotInlineCardContext

  @State private var busyRequirementId: String?
  @State private var notice: String?
  @Environment(\.forgeTheme) private var theme

  private var detectedBlocker: String? {
    for task in context.autopilotTasks {
      if let blocker = task.autopilot?.providerBlocker, !blocker.isEmpty {
        return blocker
      }
    }
    if context.autopilotTasks.contains(where: { $0.autopilot != nil && $0.autopilot?.providerReady == false }) {
      return "provider_not_ready"
    }
    return nil
  }

  private var blockerMessage: String? {
    guard let blocker = detectedBlocker else { return nil }
    switch blocker {
    case "codex_transport_unsupported":
      return L10n.t("botInlineCard.autopilot.codexBlockerNotice")
    case "managed_credential_transport_unsupported":
      return L10n.t("botInlineCard.autopilot.managedCredBlockerNotice")
    default:
      return L10n.t("runtime.observation.modelServiceNotReady")
    }
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      if !context.hasActiveCheckout {
        Text(L10n.t("botInlineCard.autopilot.noProject"))
          .font(.system(size: 12.5))
          .foregroundStyle(theme.ink.secondary.color)
      } else {
        if let blockerMessage {
          HStack(alignment: .center, spacing: 8) {
            ForgeIcon(systemName: "exclamationmark.triangle.fill", size: 12)
              .foregroundStyle(theme.semantic.decision.color)
            Text(blockerMessage)
              .font(.system(size: 11.5))
              .foregroundStyle(theme.ink.primary.color)
              .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 4)
            Button(L10n.t("botInlineCard.autopilot.switchModelAction")) {
              context.onOpenModelSwitcherInline()
            }
            .buttonStyle(.forgeSecondary)
            .accessibilityIdentifier("bot.autopilot.switchModel")
          }
          .padding(.horizontal, 10)
          .padding(.vertical, 8)
          .background(
            theme.semantic.decision.color.opacity(0.10),
            in: RoundedRectangle(cornerRadius: 10, style: .continuous)
          )
          .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
              .strokeBorder(theme.semantic.decision.color.opacity(0.28), lineWidth: 0.6)
          )
        }

        if context.autopilotLoading && context.autopilotTasks.isEmpty {
          HStack(spacing: 8) {
            ProgressView().controlSize(.small)
            Text(L10n.t("botInlineCard.autopilot.loading"))
              .font(.system(size: 12))
              .foregroundStyle(theme.ink.secondary.color)
          }
        } else if context.autopilotTasks.isEmpty {
          Text(L10n.t("botInlineCard.autopilot.noTasks"))
            .font(.system(size: 12.5))
            .foregroundStyle(theme.ink.secondary.color)
        } else {
          VStack(spacing: 6) {
            ForEach(context.autopilotTasks.prefix(5)) { row in
              autopilotTaskRow(row)
            }
          }
        }
      }

      if let notice, !notice.isEmpty {
        Text(notice)
          .font(.system(size: 11))
          .foregroundStyle(theme.ink.secondary.color)
      }

      HStack(spacing: 8) {
        Button(L10n.t("common.refresh")) {
          Task { await context.onRefreshAutopilot() }
        }
        .buttonStyle(.forgeSecondary)
        .disabled(context.autopilotLoading || !context.hasActiveCheckout)

        Button(L10n.t("botInlineCard.autopilot.openTasksPage")) {
          context.onOpenTasksPage()
        }
        .buttonStyle(.forgeGhost)
      }
    }
    .task {
      if context.hasActiveCheckout {
        await context.onRefreshAutopilot()
      }
    }
  }

  private func autopilotTaskRow(_ row: BotAutopilotTaskRow) -> some View {
    let status = row.autopilot
    let badge = statusBadge(for: status)
    let nextOp = status?.nextExecutionOperation()
    let actionMeta = nextActionLabel(for: nextOp)
    let isBusy = busyRequirementId == row.requirementId

    return HStack(spacing: 8) {
      VStack(alignment: .leading, spacing: 2) {
        HStack(spacing: 6) {
          Text(row.title)
            .font(.system(size: 12.5, weight: .medium))
            .foregroundStyle(theme.ink.primary.color)
            .lineLimit(1)
          ForgeMetaBadge(text: badge.label, tone: badge.tone, showDot: true)
        }
        if let detail = statusDetailLine(for: status, fallbackId: row.requirementId) {
          Text(detail)
            .font(.system(size: 10.5))
            .foregroundStyle(theme.ink.tertiary.color)
            .lineLimit(1)
        }
      }
      Spacer(minLength: 4)
      if let op = nextOp, let meta = actionMeta {
        Button(meta.label) {
          busyRequirementId = row.requirementId
          notice = nil
          Task {
            let err = await context.onControlAutopilot(row.requirementId, meta.dispatchOp)
            busyRequirementId = nil
            if let err {
              notice = err
            } else {
              context.onMarkResolved(
                L10n.t("botInlineCard.autopilot.actionSucceeded", row.title, meta.label)
              )
            }
          }
        }
        .buttonStyle(op == "pause" ? .forgeSecondary : .forgePrimary(size: .sm))
        .disabled(isBusy || busyRequirementId != nil || context.autopilotLoading)
      }
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 7)
    .background(
      theme.surfaces.canvasRecessed.color,
      in: RoundedRectangle(cornerRadius: 10, style: .continuous)
    )
  }

  private func statusBadge(for status: AutopilotStatusDetail?) -> (label: String, tone: ForgeNeutralTone) {
    guard let status else {
      return (L10n.t("task.runtime.unknownStale"), .neutral)
    }
    if status.runtimeActive {
      return (L10n.t("task.runtime.autopilotRunning"), .positive)
    }
    if status.checkpointPlanId != nil {
      return (L10n.t("task.runtime.acceptCheckpoint"), .caution)
    }
    if !status.providerReady {
      return (L10n.t("task.runtime.autopilotNotReady"), .caution)
    }
    if status.runStatus == "paused" {
      return (L10n.t("task.runtime.autopilotPaused"), .caution)
    }
    if status.requiresReapproval {
      return (L10n.t("runtime.observation.reauthRequired"), .caution)
    }
    return (L10n.t("task.runtime.autopilotInactive"), .neutral)
  }

  private func statusDetailLine(for status: AutopilotStatusDetail?, fallbackId: String) -> String? {
    guard let status else { return fallbackId }
    if status.turns > 0 || status.toolCalls > 0 {
      return L10n.t(
        "settings.usage.turnsAndToolCallsSummary",
        status.model ?? fallbackId,
        "\(status.turns)",
        "\(status.toolCalls)"
      )
    }
    if let summary = status.lastSummary, !summary.isEmpty {
      return summary
    }
    return fallbackId
  }

  private func nextActionLabel(for op: String?) -> (label: String, dispatchOp: String)? {
    switch op {
    case "authorize":
      return (L10n.t("task.runtime.authorizeAndStart"), "authorize_and_start")
    case "start":
      return (L10n.t("task.runtime.startAutopilot"), "start")
    case "pause":
      return (L10n.t("task.runtime.pauseAutopilot"), "pause")
    case "resume":
      return (L10n.t("task.runtime.resumeAutopilot"), "resume")
    case "accept_checkpoint":
      return (L10n.t("task.runtime.acceptCheckpoint"), "accept_checkpoint")
    default:
      return nil
    }
  }
}
