import SwiftUI

/// Compact Schedule reuse strip anchored inside `WorkflowCanvasFlowView`.
/// Surfaces schedules associated with the active workflow directly on the canvas
/// with live status, last-run mapping, enable/pause toggle, and one-click dry-run trigger.
struct WorkflowCanvasScheduleStrip: View {
  let workflow: WorkflowCatalogItem
  let schedules: [ProjectScheduleDetail]
  let schedulesLoading: Bool
  let onControlSchedule: (ProjectScheduleDetail, ProjectScheduleAction) async -> String?
  let onCreateScheduleForWorkflow: (WorkflowCatalogItem) -> Void
  let onOpenAllSchedules: () -> Void

  @State private var busyScheduleId: String?
  @State private var feedback: (text: String, isError: Bool)?
  @State private var showAllLinkedSchedules = false
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private static let collapsedLinkedScheduleLimit = 3

  static func linkedSchedules(
    for workflow: WorkflowCatalogItem,
    in schedules: [ProjectScheduleDetail]
  ) -> [ProjectScheduleDetail] {
    let idToken = workflow.workflowId.lowercased()
    let titleToken = workflow.displayTitle.lowercased()
    return schedules.filter { item in
      if let boundId = item.workflowId?.trimmingCharacters(in: .whitespacesAndNewlines), !boundId.isEmpty {
        return boundId.lowercased() == idToken
      }
      let op = item.operation.lowercased()
      let name = item.name.lowercased()
      return op.contains(idToken)
        || name.contains(idToken)
        || (!titleToken.isEmpty && (op.contains(titleToken) || name.contains(titleToken)))
    }
  }

  private var linked: [ProjectScheduleDetail] {
    Self.linkedSchedules(for: workflow, in: schedules)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 8) {
        ForgeIcon(.clock, size: 12)
          .foregroundStyle(linked.isEmpty ? theme.ink.tertiary.color : theme.semantic.accent.color)

        if linked.isEmpty {
          Text(L10n.t("workflow.schedule.noLinkedSchedules"))
            .font(.system(size: 11.5, weight: .medium))
            .foregroundStyle(theme.ink.secondary.color)
          Button(L10n.t("workflow.schedule.configureReuse")) {
            onCreateScheduleForWorkflow(workflow)
          }
          .buttonStyle(.forgeSecondary)
        } else {
          Text(L10n.t("workflow.schedule.scheduledReuse"))
            .font(.system(size: 11.5, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          ForgeMetaBadge(text: "\(linked.count)", tone: .accent)
          let visibleLinked =
            showAllLinkedSchedules
            ? linked
            : Array(linked.prefix(Self.collapsedLinkedScheduleLimit))
          ForgeScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
              ForEach(visibleLinked) { item in
                scheduleChip(item)
              }
            }
          }
          if linked.count > Self.collapsedLinkedScheduleLimit {
            Button {
              withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
                showAllLinkedSchedules.toggle()
              }
            } label: {
              HStack(spacing: 3) {
                Text(
                  showAllLinkedSchedules
                    ? L10n.t("botInspectorCapabilities.showLess")
                    : L10n.t("botInspectorCapabilities.showAll", "\(linked.count)")
                )
                .font(.system(size: 11, weight: .medium))
                ForgeIcon(
                  systemName: showAllLinkedSchedules ? "chevron.up" : "chevron.down",
                  size: 9
                )
              }
              .foregroundStyle(theme.semantic.accent.color)
            }
            .buttonStyle(.plain)
          }
        }

        Spacer(minLength: 4)

        if !linked.isEmpty {
          Button(L10n.t("workflow.schedule.addSchedule")) {
            onCreateScheduleForWorkflow(workflow)
          }
          .buttonStyle(.forgeGhost)
        }

        if !schedules.isEmpty {
          Button(L10n.t("workflow.schedule.allSchedulesCount", "\(schedules.count)")) {
            onOpenAllSchedules()
          }
          .buttonStyle(.forgeGhost)
        }
      }

      if let feedback {
        Text(feedback.text)
          .font(.system(size: 11))
          .foregroundStyle(
            feedback.isError ? theme.semantic.decision.color : theme.semantic.delivered.color
          )
          .lineLimit(1)
      }
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 8)
    .background(theme.surfaces.canvasOpaque.color.opacity(0.92))
    .onChange(of: workflow.workflowId) { _ in
      showAllLinkedSchedules = false
    }
  }

  private func scheduleChip(_ item: ProjectScheduleDetail) -> some View {
    let isBusy = busyScheduleId == item.scheduleId || schedulesLoading
    let lastRunHint =
      item.lastTriggeredAt.map { L10n.t("workflow.schedule.lastRunFormat", "\($0)") }
      ?? (item.nextEligibleAt.map { L10n.t("workflow.schedule.nextRunFormat", "\($0)") } ?? item.trigger)

    return HStack(spacing: 6) {
      Circle()
        .fill(
          item.enabled ? theme.semantic.delivered.color : theme.ink.tertiary.color.opacity(0.45)
        )
        .frame(width: 6, height: 6)
      Text(item.name)
        .font(.system(size: 11.5, weight: .medium))
        .foregroundStyle(theme.ink.primary.color)
        .lineLimit(1)
      Text(item.trigger)
        .font(.system(size: 10, design: .monospaced))
        .foregroundStyle(theme.ink.tertiary.color)
        .lineLimit(1)
      Button(item.enabled ? L10n.t("task.action.pause") : L10n.t("activitySchedules.enable")) {
        runAction(item, action: item.enabled ? .pause : .resume)
      }
      .buttonStyle(.forgeGhost)
      .disabled(isBusy)

      Button(L10n.t("workflow.schedule.dryRun")) {
        runAction(item, action: .trigger)
      }
      .buttonStyle(.forgeSecondary)
      .disabled(isBusy || !item.enabled)
    }
    .padding(.horizontal, 9)
    .padding(.vertical, 4)
    .background(theme.surfaces.canvasRecessed.color, in: Capsule())
    .overlay(Capsule().strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5))
    .help("\(item.name) · \(lastRunHint)")
  }

  private func runAction(_ item: ProjectScheduleDetail, action: ProjectScheduleAction) {
    busyScheduleId = item.scheduleId
    Task {
      let err = await onControlSchedule(item, action)
      busyScheduleId = nil
      if let err {
        feedback = (err, true)
      } else {
        let label =
          action == .trigger
          ? L10n.t("workflow.schedule.dryRunTriggeredToast", "\(item.name)") : (action == .pause ? L10n.t("workflow.schedule.pausedToast", "\(item.name)") : L10n.t("extensions.status.enabledNamed", "\(item.name)"))
        feedback = (label, false)
      }
    }
  }
}
