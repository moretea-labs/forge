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
  @Environment(\.forgeTheme) private var theme

  static func linkedSchedules(
    for workflow: WorkflowCatalogItem,
    in schedules: [ProjectScheduleDetail]
  ) -> [ProjectScheduleDetail] {
    let idToken = workflow.workflowId.lowercased()
    let titleToken = workflow.displayTitle.lowercased()
    return schedules.filter { item in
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
          Text("未关联定时任务")
            .font(.system(size: 11.5, weight: .medium))
            .foregroundStyle(theme.ink.secondary.color)
          Button("配置定时复用") {
            onCreateScheduleForWorkflow(workflow)
          }
          .buttonStyle(.forgeSecondary)
        } else {
          Text("定时复用")
            .font(.system(size: 11.5, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          ForgeMetaBadge(text: "\(linked.count)", tone: .accent)
          ForgeScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
              ForEach(linked.prefix(3)) { item in
                scheduleChip(item)
              }
            }
          }
        }

        Spacer(minLength: 4)

        if !linked.isEmpty {
          Button("新增定时") {
            onCreateScheduleForWorkflow(workflow)
          }
          .buttonStyle(.forgeGhost)
        }

        if !schedules.isEmpty {
          Button("全部定时 (\(schedules.count))") {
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
  }

  private func scheduleChip(_ item: ProjectScheduleDetail) -> some View {
    let isBusy = busyScheduleId == item.scheduleId || schedulesLoading
    let lastRunHint =
      item.lastTriggeredAt.map { "最近：\($0)" }
      ?? (item.nextEligibleAt.map { "下次：\($0)" } ?? item.trigger)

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
      Button(item.enabled ? "暂停" : "启用") {
        runAction(item, action: item.enabled ? .pause : .resume)
      }
      .buttonStyle(.forgeGhost)
      .disabled(isBusy)

      Button("试跑") {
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
          ? "已触发「\(item.name)」试跑" : (action == .pause ? "已暂停「\(item.name)」" : "已启用「\(item.name)」")
        feedback = (label, false)
      }
    }
  }
}
