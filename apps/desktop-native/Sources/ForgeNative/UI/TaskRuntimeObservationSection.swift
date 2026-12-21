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
            Text(L10n.t("task.runtime.liveObservationAndTopology"))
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

        if let ap = observation?.status ?? autopilotStatus {
          autopilotStatusBadge(for: ap)
          autopilotControlButtons(for: ap)
        }

        Button(loading ? L10n.t("task.runtime.verifying") : L10n.t("task.runtime.verifyStatus")) {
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
              Text(L10n.t("task.runtime.verifyingRuntimeStatus"))
                .font(.system(size: 12))
                .foregroundStyle(theme.ink.secondary.color)
            }
          } else if let observation, observation.requirementId == item.requirementId {
            Text(observation.summary)
              .font(.system(size: 12.5))
              .foregroundStyle(theme.ink.primary.color)
            Text(L10n.t("task.runtime.verifiedAtFormat", "\(observation.observedAt.formatted(date: .omitted, time: .standard))"))
              .font(.system(size: 10.5, design: .monospaced))
              .foregroundStyle(theme.ink.tertiary.color)
          } else if let observationError {
            Text(L10n.t("task.runtime.unconfirmedStatusFormat", "\(observationError)"))
              .font(.system(size: 12))
              .foregroundStyle(theme.ink.secondary.color)
          } else {
            Text(L10n.t("task.runtime.clickVerifyPrompt"))
              .font(.system(size: 12))
              .foregroundStyle(theme.ink.tertiary.color)
          }

          ForgeDisclosureRow(showDivider: false) {
            HStack(spacing: 6) {
              Text(L10n.t("task.runtime.executionAndEvidenceDetails"))
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(theme.ink.secondary.color)
              Spacer()
              if item.evidenceCount > 0 {
                ForgeMetaBadge(text: L10n.t("task.runtime.evidenceCount", "\(item.evidenceCount)"), tone: .neutral)
              }
            }
          } detail: {
            let activeObservation =
              observation?.requirementId == item.requirementId ? observation : nil
            let autopilot = activeObservation?.status ?? autopilotStatus
            let updatedText =
              (autopilot?.updatedAt ?? item.updatedAt).flatMap { $0.isEmpty ? nil : $0 }
              ?? L10n.t("task.runtime.unknownStale")
            VStack(alignment: .leading, spacing: 5) {
              detailLine(
                L10n.t("task.runtime.source"),
                autopilot != nil
                  ? "Forge Autopilot"
                  : (activeObservation != nil ? L10n.t("task.runtime.nativeTaskReadbackTitle") : L10n.t("task.runtime.taskSnapshot"))
              )
              detailLine(L10n.t("library.update"), updatedText)
              if let repo = activeObservation?.repoId { detailLine(L10n.t("task.runtime.repository"), repo) }
              if let checkout = activeObservation?.checkoutId { detailLine("Checkout", checkout) }
              if let runId = autopilot?.runId { detailLine("Run", runId) }
              if let planId = autopilot?.currentPlanId { detailLine(L10n.t("workspace.semanticRecord.plan"), planId) }
              if let opId = autopilot?.pendingProcessId ?? autopilot?.pendingCommandRequestId
                ?? item.runId
              {
                detailLine(L10n.t("task.runtime.pendingVerification"), opId)
              }
              if let modelName = autopilot?.model { detailLine(L10n.t("analytics.dimension.model"), modelName) }
              if let progress = autopilot?.budgetProgressText { detailLine(L10n.t("task.runtime.budgetUsage"), progress) }
              if let tools = autopilot?.recentToolNames, !tools.isEmpty {
                detailLine(L10n.t("task.runtime.recentTools"), tools.suffix(5).joined(separator: " → "))
              }
              if let status = autopilot?.runStatus { detailLine(L10n.t("task.runtime.records"), status) }
              if let reason = autopilot?.stopReason, !reason.isEmpty {
                detailLine(L10n.t("task.runtime.reason"), reason)
              }
              if let summary = autopilot?.lastSummary, !summary.isEmpty {
                Text(summary).font(.system(size: 11.5))
              }
              if let autopilot, !autopilot.evidenceRefs.isEmpty {
                detailLine(L10n.t("task.runtime.evidence"), L10n.t("extension.sdui.itemCount", "\(autopilot.evidenceRefs.count)"))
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
    .task(id: livePollingActive) {
      guard livePollingActive else { return }
      while !Task.isCancelled {
        try? await Task.sleep(nanoseconds: 4_000_000_000)
        guard !Task.isCancelled else { break }
        if let fetched = try? await loadObservation(), !Task.isCancelled {
          observation = fetched
        }
      }
    }
  }

  @ViewBuilder
  private func autopilotStatusBadge(for ap: AutopilotStatusDetail) -> some View {
    if ap.runtimeActive {
      ForgeMetaBadge(text: L10n.t("task.runtime.autopilotRunning"), tone: .positive, showDot: true)
    } else if ap.runStatus == "paused" {
      ForgeMetaBadge(text: L10n.t("task.runtime.autopilotPaused"), tone: .caution, showDot: true)
    } else if !ap.providerReady {
      ForgeMetaBadge(text: L10n.t("task.runtime.autopilotNotReady"), tone: .caution)
    } else {
      ForgeMetaBadge(text: L10n.t("task.runtime.autopilotInactive"), tone: .neutral)
    }
  }

  @ViewBuilder
  private func autopilotControlButtons(for ap: AutopilotStatusDetail) -> some View {
    if let nextOp = ap.nextExecutionOperation(outcomeUnknown: autopilotOutcomeUnknown) {
      switch nextOp {
      case "authorize":
        if ap.needsBudgetRenewal {
          Button(L10n.t("task.runtime.renewAndResume")) {
            Task {
              await onControlAutopilot("renew_budget")
              refreshRevision += 1
            }
          }
          .buttonStyle(.forgePrimary(size: .sm))
          .disabled(isBusy || loading)
        } else {
          Button(L10n.t("task.runtime.authorizeAndStart")) {
            Task {
              await onControlAutopilot("authorize_and_start")
              refreshRevision += 1
            }
          }
          .buttonStyle(.forgePrimary(size: .sm))
          .disabled(isBusy || loading)
          Button(L10n.t("task.runtime.longRunAutopilot")) {
            Task {
              await onControlAutopilot("authorize_and_start_long")
              refreshRevision += 1
            }
          }
          .buttonStyle(.forgeSecondary(size: .sm))
          .disabled(isBusy || loading)
        }
      case "start":
        Button(L10n.t("task.runtime.startAutopilot")) {
          Task {
            await onControlAutopilot("start")
            refreshRevision += 1
          }
        }
        .buttonStyle(.forgePrimary(size: .sm))
        .disabled(isBusy || loading)
      case "pause":
        Button(L10n.t("task.runtime.pauseAutopilot")) {
          Task {
            await onControlAutopilot("pause")
            refreshRevision += 1
          }
        }
        .buttonStyle(.forgeSecondary(size: .sm))
        .disabled(isBusy || loading)
        Button(L10n.t("task.runtime.stopAutopilot")) {
          Task {
            await onControlAutopilot("revoke")
            refreshRevision += 1
          }
        }
        .buttonStyle(.forgeGhost)
        .disabled(isBusy || loading)
      case "resume":
        Button(L10n.t("task.runtime.resumeAutopilot")) {
          Task {
            await onControlAutopilot("resume")
            refreshRevision += 1
          }
        }
        .buttonStyle(.forgePrimary(size: .sm))
        .disabled(isBusy || loading)
        Button(L10n.t("task.runtime.stopAutopilot")) {
          Task {
            await onControlAutopilot("revoke")
            refreshRevision += 1
          }
        }
        .buttonStyle(.forgeGhost)
        .disabled(isBusy || loading)
      case "accept_checkpoint":
        Button(L10n.t("task.runtime.acceptCheckpoint")) {
          Task {
            await onControlAutopilot("accept_checkpoint")
            refreshRevision += 1
          }
        }
        .buttonStyle(.forgePrimary(size: .sm))
        .disabled(isBusy || loading)
      default:
        EmptyView()
      }
    }
  }

  private var livePollingActive: Bool {
    (observation?.status ?? autopilotStatus)?.runtimeActive == true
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
