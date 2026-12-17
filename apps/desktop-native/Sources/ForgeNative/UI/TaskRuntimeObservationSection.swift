import SwiftUI

/// Embedded execution topology & live runtime observation section inside `TaskDetailPaneView`,
/// consolidating the observability and Autopilot controls formerly split into a standalone Activity page.
struct TaskRuntimeObservationSection: View {
  let item: DetaillessActivityItem
  let topologySnapshot: ActivityTopologySnapshot
  let autopilotStatus: AutopilotStatusDetail?
  let autopilotOutcomeUnknown: Bool
  let isBusy: Bool
  let loadObservation: () async throws -> GlobalTaskRuntimeObservation
  let onControlAutopilot: (String) async -> Void
  let onSelectBranch: (String) -> Void

  @State private var expanded = false
  @State private var observation: GlobalTaskRuntimeObservation?
  @State private var observationError: String?
  @State private var loading = false
  @State private var refreshRevision = 0
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 8) {
        Button {
          withAnimation(.easeOut(duration: 0.14)) { expanded.toggle() }
        } label: {
          HStack(spacing: 6) {
            ForgeIcon(expanded ? .chevronDown : .chevronRight, size: 12)
              .foregroundStyle(theme.ink.tertiary.color)
            Text("实时执行观测与拓扑")
              .font(.system(size: 12.5, weight: .semibold))
              .foregroundStyle(theme.ink.secondary.color)
            if item.actuallyRunning {
              ForgeStatusDot(status: .running, size: 6)
            }
          }
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)

        Spacer(minLength: 6)

        if !autopilotOutcomeUnknown,
          let ap = observation?.status ?? autopilotStatus,
          ap.runStatus == "paused" || ap.runStatus == "running"
        {
          let op = ap.runStatus == "running" ? "pause" : "resume"
          Button(ap.runStatus == "running" ? "暂停 Autopilot" : "恢复 Autopilot") {
            Task { await onControlAutopilot(op) }
          }
          .buttonStyle(.forgeSecondary(size: .sm))
          .disabled(isBusy)
        }

        Button(loading ? "核对中…" : "核对状态") {
          expanded = true
          refreshRevision += 1
        }
        .buttonStyle(.forgeSecondary(size: .sm))
        .disabled(loading)
      }

      if expanded {
        VStack(alignment: .leading, spacing: 12) {
          if !topologySnapshot.branches.isEmpty {
            ActivityExecutionTopologyView(
              snapshot: topologySnapshot,
              selectedBranchId: item.id,
              availableWidth: 360,
              onSelectBranch: onSelectBranch
            )
          }

          if loading {
            HStack(spacing: 8) {
              ProgressView().controlSize(.small)
              Text("正在核对原任务的 Runtime 状态…")
                .font(.system(size: 12))
                .foregroundStyle(theme.ink.secondary.color)
            }
          } else if let observation, observation.requirementId == item.requirementId {
            Text(observation.summary)
              .font(.system(size: 12.5))
              .foregroundStyle(theme.ink.primary.color)
            Text("核对时间：\(observation.observedAt.formatted(date: .omitted, time: .standard))")
              .font(.system(size: 10.5, design: .monospaced))
              .foregroundStyle(theme.ink.tertiary.color)
          } else if let observationError {
            Text("执行状态未确认：\(observationError)")
              .font(.system(size: 12))
              .foregroundStyle(theme.ink.secondary.color)
          } else {
            Text("点击「核对状态」拉取实时 Runtime 观测。")
              .font(.system(size: 12))
              .foregroundStyle(theme.ink.tertiary.color)
          }

          ForgeDisclosureRow(showDivider: false) {
            HStack(spacing: 6) {
              Text("执行与证据详情")
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(theme.ink.secondary.color)
              Spacer()
              if item.evidenceCount > 0 {
                ForgeMetaBadge(text: "\(item.evidenceCount) 条证据", tone: .neutral)
              }
            }
          } detail: {
            let activeObservation =
              observation?.requirementId == item.requirementId ? observation : nil
            let autopilot = activeObservation?.status ?? autopilotStatus
            let updatedText =
              (autopilot?.updatedAt ?? item.updatedAt).flatMap { $0.isEmpty ? nil : $0 }
              ?? "未知 (Stale)"
            VStack(alignment: .leading, spacing: 5) {
              detailLine(
                "来源",
                autopilot != nil
                  ? "Forge Autopilot"
                  : (activeObservation != nil ? "Forge 原生任务与 Runtime 回读" : "任务快照")
              )
              detailLine("更新", updatedText)
              if let repo = activeObservation?.repoId { detailLine("仓库", repo) }
              if let checkout = activeObservation?.checkoutId { detailLine("Checkout", checkout) }
              if let runId = autopilot?.runId { detailLine("Run", runId) }
              if let planId = autopilot?.currentPlanId { detailLine("计划", planId) }
              if let opId = autopilot?.pendingProcessId ?? autopilot?.pendingCommandRequestId
                ?? item.runId
              {
                detailLine("待核对", opId)
              }
              if let modelName = autopilot?.model { detailLine("模型", modelName) }
              if let status = autopilot?.runStatus { detailLine("记录", status) }
              if let reason = autopilot?.stopReason, !reason.isEmpty {
                detailLine("原因", reason)
              }
              if let summary = autopilot?.lastSummary, !summary.isEmpty {
                Text(summary).font(.system(size: 11.5))
              }
              if let autopilot, !autopilot.evidenceRefs.isEmpty {
                detailLine("证据", "\(autopilot.evidenceRefs.count) 条")
                ForEach(autopilot.evidenceRefs, id: \.self) { ref in
                  Text(ref)
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(theme.ink.tertiary.color)
                    .textSelection(.enabled)
                }
              }
            }
          }
        }
        .padding(.top, 4)
      }
    }
    .padding(14)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(
      theme.surfaces.controlSecondary.color.opacity(0.28),
      in: RoundedRectangle(cornerRadius: theme.radii.card, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: theme.radii.card, style: .continuous)
        .strokeBorder(theme.strokes.hairline.color, lineWidth: 1)
    )
    .task(id: "\(item.requirementId):\(refreshRevision)") {
      guard expanded || refreshRevision > 0 else { return }
      loading = true
      observationError = nil
      defer { loading = false }
      do {
        let fetched = try await loadObservation()
        guard !Task.isCancelled else { return }
        observation = fetched
      } catch {
        guard !Task.isCancelled else { return }
        observationError = error.localizedDescription
      }
    }
  }

  private func detailLine(_ label: String, _ value: String) -> some View {
    HStack(alignment: .firstTextBaseline, spacing: 8) {
      Text(label)
        .font(.system(size: 11, weight: .medium))
        .foregroundStyle(theme.ink.tertiary.color)
        .frame(width: 48, alignment: .leading)
      Text(value)
        .font(.system(size: 11.5))
        .foregroundStyle(theme.ink.secondary.color)
        .textSelection(.enabled)
    }
  }
}
