import SwiftUI

struct ProjectScheduleInspectorSheet: View {
  let schedule: ProjectScheduleDetail
  let isBusy: Bool
  let onToggle: () -> Void
  let onTrigger: () -> Void

  @Environment(\.dismiss) private var dismiss
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      headerRow
      metadataCard
      occurrencesSection
      Spacer(minLength: 0)
      footerRow
    }
    .padding(18)
    .frame(minWidth: 640, idealWidth: 700, minHeight: 460, idealHeight: 540)
    .background(theme.surfaces.canvasOpaque.color)
  }

  private var headerRow: some View {
    HStack(alignment: .center, spacing: 10) {
      VStack(alignment: .leading, spacing: 4) {
        Text(schedule.name)
          .font(.system(size: 14, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
          .lineLimit(1)

        HStack(spacing: 6) {
          ForgeMetaBadge(
            text: schedule.enabled
              ? L10n.t("enum.workflowFilterTab.active")
              : L10n.t("designSystem.status.paused"),
            tone: schedule.enabled ? .positive : .neutral,
            showDot: true
          )
          ForgeMetaBadge(text: schedule.trigger, tone: .neutral)
          if schedule.consecutiveFailures > 0 {
            ForgeMetaBadge(
              text: L10n.t("activitySchedules.consecutiveFailures", "\(schedule.consecutiveFailures)"),
              tone: .caution
            )
          }
          if let rev = schedule.revision {
            ForgeMetaBadge(text: "rev \(rev)", tone: .neutral)
          }
        }
      }

      Spacer(minLength: 8)

      if let wfId = schedule.workflowId, !wfId.isEmpty {
        Button(L10n.t("activitySchedules.inspector.openWorkflow")) {
          dismiss()
          ForgeWindowRouter.shared.openWorkflowCanvas(workflowId: wfId)
        }
        .buttonStyle(.forgeGhost)
      }

      Button(schedule.enabled ? L10n.t("task.action.pause") : L10n.t("activitySchedules.enable")) {
        onToggle()
      }
      .buttonStyle(.forgeSecondary(size: .sm))
      .disabled(isBusy)

      Button(L10n.t("activitySchedules.triggerNow")) {
        onTrigger()
      }
      .buttonStyle(.forgePrimary(size: .sm))
      .disabled(isBusy || !schedule.enabled)

      Button(L10n.t("common.close")) { dismiss() }
        .buttonStyle(.forgeSecondary(size: .sm))
    }
  }

  private var metadataCard: some View {
    let rows = metadataRows
    return ForgeListContainer {
      ForEach(Array(rows.enumerated()), id: \.offset) { idx, row in
        ForgeListRow(showDivider: idx < rows.count - 1, verticalPadding: 7) {
          HStack(spacing: 8) {
            Text(row.label)
              .font(.system(size: 11, weight: .medium))
              .foregroundStyle(theme.ink.tertiary.color)
              .frame(width: 96, alignment: .leading)
            Text(row.value)
              .font(.system(size: 11, design: row.monospaced ? .monospaced : .default))
              .foregroundStyle(row.isCaution ? theme.semantic.decision.color : theme.ink.secondary.color)
              .lineLimit(2)
              .truncationMode(.middle)
              .textSelection(.enabled)
            Spacer(minLength: 0)
          }
        }
      }
    }
  }

  private var metadataRows: [(label: String, value: String, monospaced: Bool, isCaution: Bool)] {
    var items: [(String, String, Bool, Bool)] = [
      (L10n.t("activitySchedules.inspector.scheduleId"), schedule.scheduleId, true, false),
      (L10n.t("activitySchedules.inspector.operation"), schedule.operation, true, false),
    ]
    if let lastOcc = schedule.lastOccurrenceId, !lastOcc.isEmpty {
      items.append((L10n.t("activitySchedules.inspector.lastOccurrence"), lastOcc, true, false))
    }
    if let next = schedule.nextEligibleAt, !next.isEmpty, schedule.enabled {
      items.append((L10n.t("activitySchedules.inspector.nextEligible"), next, true, false))
    }
    if let last = schedule.lastTriggeredAt, !last.isEmpty {
      items.append((L10n.t("activitySchedules.inspector.lastTriggered"), last, true, false))
    }
    if let obs = schedule.lastObservationStatus, !obs.isEmpty {
      items.append((L10n.t("activitySchedules.inspector.observation"), obs, true, false))
    }
    if let reason = schedule.pausedReason?.trimmingCharacters(in: .whitespacesAndNewlines), !reason.isEmpty {
      items.append((L10n.t("activitySchedules.inspector.blocker"), reason, false, true))
    }
    return items
  }

  private var occurrencesSection: some View {
    VStack(alignment: .leading, spacing: 8) {
      ForgeSectionHeader(
        L10n.t("activitySchedules.inspector.recentRuns"),
        count: schedule.recentOccurrences.count
      )

      if schedule.recentOccurrences.isEmpty {
        ForgeInlineEmptyNotice(L10n.t("activitySchedules.inspector.noRuns"))
      } else {
        ForgeScrollView {
          ForgeListContainer {
            ForEach(Array(schedule.recentOccurrences.enumerated()), id: \.element.id) { idx, occ in
              ForgeListRow(showDivider: idx < schedule.recentOccurrences.count - 1, verticalPadding: 8) {
                occurrenceRow(occ)
              }
            }
          }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
      }
    }
  }

  private func occurrenceRow(_ occ: ProjectScheduleOccurrence) -> some View {
    VStack(alignment: .leading, spacing: 4) {
      HStack(spacing: 8) {
        ForgeMetaBadge(
          text: occ.status,
          tone: statusTone(for: occ.status),
          showDot: true
        )
        ForgeMetaBadge(text: occ.decision, tone: .neutral)
        Text(occ.occurrenceId)
          .font(.system(size: 11, design: .monospaced))
          .foregroundStyle(theme.ink.secondary.color)
          .lineLimit(1)
          .truncationMode(.middle)
          .textSelection(.enabled)
        Spacer(minLength: 6)
        Text(compactTimestamp(occ.updatedAt.isEmpty ? occ.createdAt : occ.updatedAt))
          .font(.system(size: 11, design: .monospaced))
          .foregroundStyle(theme.ink.tertiary.color)
      }

      if let refLine = referenceLine(for: occ) {
        Text(refLine)
          .font(.system(size: 11, design: .monospaced))
          .foregroundStyle(theme.ink.tertiary.color)
          .lineLimit(1)
          .truncationMode(.middle)
          .textSelection(.enabled)
      }

      if let reason = occ.reason, !reason.isEmpty {
        Text(reason)
          .font(.system(size: 11))
          .foregroundStyle(occ.status == "failed" ? theme.semantic.decision.color : theme.ink.secondary.color)
          .lineLimit(2)
          .textSelection(.enabled)
      }
    }
  }

  private var footerRow: some View {
    HStack {
      Text(L10n.t("activitySchedules.inspector.pauseGuarantee"))
        .font(.system(size: 11))
        .foregroundStyle(theme.ink.tertiary.color)
      Spacer()
    }
  }

  private func statusTone(for status: String) -> ForgeNeutralTone {
    switch status {
    case "succeeded": return .positive
    case "failed": return .caution
    case "running", "dispatched", "queued": return .accent
    default: return .neutral
    }
  }

  private func referenceLine(for occ: ProjectScheduleOccurrence) -> String? {
    var parts: [String] = []
    if let jobId = occ.jobId, !jobId.isEmpty { parts.append("job:\(jobId)") }
    if let handoffId = occ.handoffId, !handoffId.isEmpty { parts.append("handoff:\(handoffId)") }
    return parts.isEmpty ? nil : parts.joined(separator: " · ")
  }

  private func compactTimestamp(_ iso: String) -> String {
    if let tIdx = iso.firstIndex(of: "T") {
      let datePart = String(iso[..<tIdx])
      let timePart = String(iso[iso.index(after: tIdx)...].prefix(8))
      return "\(datePart) \(timePart)"
    }
    return iso
  }
}
