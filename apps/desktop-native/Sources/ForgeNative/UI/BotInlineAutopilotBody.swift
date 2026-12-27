import ForgeExtensionHost
import SwiftUI

struct BotInlineExpandToggle: View {
  let isExpanded: Bool
  let totalCount: Int
  let action: () -> Void
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    Button(action: action) {
      HStack(spacing: 4) {
        Text(
          isExpanded
            ? L10n.t("botInspectorCapabilities.showLess")
            : L10n.t("botInspectorCapabilities.showAll", "\(totalCount)")
        )
        .font(.system(size: 11, weight: .medium))
        ForgeIcon(systemName: isExpanded ? "chevron.up" : "chevron.down", size: 9.5)
        Spacer(minLength: 4)
      }
      .foregroundStyle(theme.semantic.accent.color)
      .padding(.horizontal, 8)
      .padding(.vertical, 4)
      .forgeHoverFill(cornerRadius: 6)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
  }
}

struct BotInlineAutopilotBody: View {
  let context: BotInlineCardContext

  @State private var busyRequirementId: String?
  @State private var isRefreshing = false
  @State private var longRunMode = false
  @State private var showAllTasks = false
  @State private var notice: String?
  @Environment(\.forgeTheme) private var theme

  private static let collapsedTaskLimit = 5

  private static let terminalStates: Set<String> = [
    "completed", "done", "closed", "cancelled", "canceled", "archived", "accepted", "verified", "released",
  ]

  static func buildTaskRows(
    records: [ForgeRecord],
    statuses: [String: AutopilotStatusDetail]
  ) -> [BotAutopilotTaskRow] {
    let requirements = records.filter { $0.kind == .requirement }
    let openRequirements = requirements.filter { record in
      if let archivedAt = record.archivedAt, !archivedAt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        return false
      }
      let normalizedTask = (record.taskStatus ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      let normalizedState = record.state.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      return !terminalStates.contains(normalizedTask) && !terminalStates.contains(normalizedState)
    }
    let candidates = openRequirements.isEmpty ? requirements : openRequirements
    return candidates.enumerated().sorted { lhs, rhs in
      let lhsRank = sortRank(record: lhs.element, status: statuses[lhs.element.recordId])
      let rhsRank = sortRank(record: rhs.element, status: statuses[rhs.element.recordId])
      if lhsRank != rhsRank { return lhsRank < rhsRank }
      return lhs.offset < rhs.offset
    }.map { _, record in
      BotAutopilotTaskRow(
        requirementId: record.recordId,
        title: record.title.isEmpty ? record.recordId : record.title,
        taskStatus: record.taskStatus ?? record.state,
        autopilot: statuses[record.recordId]
      )
    }
  }

  private static func sortRank(record: ForgeRecord, status: AutopilotStatusDetail?) -> Int {
    if status?.runtimeActive == true { return 0 }
    if status?.checkpointPlanId != nil { return 1 }
    if status?.runStatus == "paused" || status?.requiresReapproval == true { return 2 }
    let state = (record.taskStatus ?? record.state).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if ["in_progress", "active", "running", "executing"].contains(state) { return 3 }
    if ["planned", "open", "ready", "todo"].contains(state) { return 4 }
    return 5
  }

  private var liveSummary: (running: Int, paused: Int, blocked: Int) {
    var running = 0
    var paused = 0
    var blocked = 0
    for row in context.autopilotTasks {
      guard let status = row.autopilot else { continue }
      if status.runtimeActive {
        running += 1
      } else if status.runStatus == "paused" || status.requiresReapproval || status.checkpointPlanId != nil {
        paused += 1
      } else if !status.providerReady {
        blocked += 1
      }
    }
    return (running, paused, blocked)
  }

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
          let summary = liveSummary
          if summary.running > 0 || summary.paused > 0 || summary.blocked > 0 {
            HStack(spacing: 6) {
              if summary.running > 0 {
                ForgeMetaBadge(text: L10n.t("projectAutopilot.statusRunning", summary.running), tone: .positive, showDot: true)
              }
              if summary.paused > 0 {
                ForgeMetaBadge(text: L10n.t("projectAutopilot.statusPaused", summary.paused), tone: .caution, showDot: true)
              }
              if summary.blocked > 0 {
                ForgeMetaBadge(text: L10n.t("projectAutopilot.statusBlocked", summary.blocked), tone: .caution, showDot: true)
              }
              Spacer(minLength: 4)
            }
          }
          let visibleTasks =
            showAllTasks
            ? context.autopilotTasks
            : Array(context.autopilotTasks.prefix(Self.collapsedTaskLimit))
          VStack(spacing: 6) {
            ForEach(visibleTasks) { row in
              autopilotTaskRow(row)
            }
          }
          if context.autopilotTasks.count > Self.collapsedTaskLimit {
            BotInlineExpandToggle(
              isExpanded: showAllTasks,
              totalCount: context.autopilotTasks.count
            ) {
              showAllTasks.toggle()
            }
          }
        }
      }

      if let notice, !notice.isEmpty {
        inlineMessageRow(notice, isError: false)
      } else if let err = context.autopilotError, !err.isEmpty {
        inlineMessageRow(err, isError: true)
      }

      HStack(spacing: 8) {
        Button {
          guard !isRefreshing else { return }
          isRefreshing = true
          Task {
            await context.onRefreshAutopilot()
            isRefreshing = false
          }
        } label: {
          HStack(spacing: 5) {
            if isRefreshing || context.autopilotLoading {
              ProgressView().controlSize(.mini)
            }
            Text(L10n.t("common.refresh"))
          }
        }
        .buttonStyle(.forgeSecondary)
        .disabled(isRefreshing || context.autopilotLoading || !context.hasActiveCheckout)

        if context.hasActiveCheckout {
          Toggle(L10n.t("botInlineCard.autopilot.longRunToggle"), isOn: $longRunMode)
            .toggleStyle(.switch)
            .controlSize(.mini)
            .font(.system(size: 11))
            .foregroundStyle(theme.ink.secondary.color)
        }

        Spacer(minLength: 4)

        Button(L10n.t("botInlineCard.autopilot.openTasksPage")) {
          context.onOpenTasksPage()
        }
        .buttonStyle(.forgeGhost)
      }
    }
    .task {
      if context.hasActiveCheckout {
        isRefreshing = true
        await context.onRefreshAutopilot()
        isRefreshing = false
      }
    }
    .task(id: hasActiveAutopilotRun) {
      guard hasActiveAutopilotRun, context.hasActiveCheckout else { return }
      while !Task.isCancelled {
        try? await Task.sleep(nanoseconds: 4_000_000_000)
        guard !Task.isCancelled else { break }
        await context.onRefreshAutopilot()
      }
    }
  }


  @ViewBuilder
  private func inlineMessageRow(_ message: String, isError: Bool) -> some View {
    HStack(alignment: .center, spacing: 8) {
      Text(message)
        .font(.system(size: 11))
        .foregroundStyle(isError ? theme.semantic.decision.color : theme.ink.secondary.color)
        .fixedSize(horizontal: false, vertical: true)
      if ModelStabilityRouter.isBillingOrAuthError(message) {
        Spacer(minLength: 4)
        Button(L10n.t("task.runtime.openModelSettings")) {
          ForgeWindowRouter.shared.openSettings(SettingsTab.models)
        }
        .buttonStyle(.forgeGhost)
      }
    }
  }

  private func autopilotTaskRow(_ row: BotAutopilotTaskRow) -> some View {
    let status = row.autopilot
    let badge = statusBadge(for: status)
    let nextOp = status?.nextExecutionOperation()
    let actionMeta = nextActionLabel(for: nextOp, status: status)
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

  private var hasActiveAutopilotRun: Bool {
    context.autopilotTasks.contains { $0.autopilot?.runtimeActive == true }
  }

  private func statusDetailLine(for status: AutopilotStatusDetail?, fallbackId: String) -> String? {
    guard let status else { return fallbackId }
    var segments: [String] = []
    if let model = status.model, !model.isEmpty {
      segments.append(model)
    }
    if let progress = status.budgetProgressText {
      segments.append(progress)
    }
    if let tool = status.latestToolName {
      segments.append(tool)
    }
    if !segments.isEmpty {
      return segments.joined(separator: " · ")
    }
    if let summary = status.lastSummary, !summary.isEmpty {
      return summary
    }
    return fallbackId
  }

  private func nextActionLabel(
    for op: String?,
    status: AutopilotStatusDetail?
  ) -> (label: String, dispatchOp: String)? {
    switch op {
    case "authorize":
      if status?.needsBudgetRenewal == true {
        return (L10n.t("task.runtime.renewAndResume"), "renew_budget")
      }
      if longRunMode {
        return (L10n.t("task.runtime.longRunAutopilot"), "authorize_and_start_long")
      }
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
