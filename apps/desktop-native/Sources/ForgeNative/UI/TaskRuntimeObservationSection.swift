import SwiftUI

/// Embedded execution topology & live runtime observation section inside `TaskDetailPaneView`,
/// consolidating the observability and Autopilot controls formerly split into a standalone Activity page.
struct TaskRuntimeObservationSection: View {
  let item: DetaillessActivityItem
  let topologySnapshot: ActivityTopologySnapshot
  let autopilotStatus: AutopilotStatusDetail?
  let autopilotOutcomeUnknown: Bool
  var availableModels: [String] = []
  let isBusy: Bool
  let loadObservation: () async throws -> GlobalTaskRuntimeObservation
  let onControlAutopilot: (String, NativeWorkspace.AutopilotPolicyOverride?) async -> Void
  let onSelectBranch: (String) -> Void

  private enum BudgetPreset: String, CaseIterable {
    case standard
    case longRun
    case custom
  }

  @State private var expanded = false
  @State private var showPolicyEditor = false
  @State private var draftModel = ""
  @State private var budgetPreset: BudgetPreset = .standard
  @State private var draftMaxTurns = "12"
  @State private var draftMaxToolCalls = "32"
  @State private var draftMaxTotalTokens = "50000"
  @State private var draftCheckpoints = ""
  @State private var policyInitializedForReqId: String?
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
          if let ap = observation?.status ?? autopilotStatus {
            if !ap.providerReady {
              HStack(alignment: .center, spacing: 8) {
                ForgeIcon(systemName: "exclamationmark.triangle.fill", size: 12)
                  .foregroundStyle(theme.semantic.decision.color)
                Text(providerBlockerText(ap.providerBlocker))
                  .font(.system(size: 11.5))
                  .foregroundStyle(theme.ink.primary.color)
                  .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 4)
                Button(L10n.t("task.runtime.openModelSettings")) {
                  ForgeWindowRouter.shared.openSettings(SettingsTab.models)
                }
                .buttonStyle(.forgeSecondary(size: .sm))
              }
              .padding(.horizontal, 10)
              .padding(.vertical, 8)
              .background(
                theme.semantic.decision.color.opacity(0.10),
                in: RoundedRectangle(cornerRadius: 8, style: .continuous)
              )
            }

            autopilotPolicyEditorSection(for: ap)
          }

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
            Text(L10n.t("task.runtime.unconfirmedStatusFormat", "\(ForgeBridgeErrorLocalizer.presentableNotice(observationError).message)"))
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
        observationError = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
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
              await onControlAutopilot("renew_budget", nil)
              refreshRevision += 1
            }
          }
          .buttonStyle(.forgePrimary(size: .sm))
          .disabled(isBusy || loading)
        } else {
          Button(L10n.t("task.runtime.authorizeAndStart")) {
            Task {
              await onControlAutopilot("authorize_and_start", showPolicyEditor ? currentPolicyOverride() : nil)
              refreshRevision += 1
            }
          }
          .buttonStyle(.forgePrimary(size: .sm))
          .disabled(isBusy || loading)
          Button(L10n.t("task.runtime.longRunAutopilot")) {
            Task {
              await onControlAutopilot("authorize_and_start_long", nil)
              refreshRevision += 1
            }
          }
          .buttonStyle(.forgeSecondary(size: .sm))
          .disabled(isBusy || loading)
        }
      case "start":
        Button(L10n.t("task.runtime.startAutopilot")) {
          Task {
            await onControlAutopilot("start", nil)
            refreshRevision += 1
          }
        }
        .buttonStyle(.forgePrimary(size: .sm))
        .disabled(isBusy || loading)
      case "pause":
        Button(L10n.t("task.runtime.pauseAutopilot")) {
          Task {
            await onControlAutopilot("pause", nil)
            refreshRevision += 1
          }
        }
        .buttonStyle(.forgeSecondary(size: .sm))
        .disabled(isBusy || loading)
        Button(L10n.t("task.runtime.stopAutopilot")) {
          Task {
            await onControlAutopilot("revoke", nil)
            refreshRevision += 1
          }
        }
        .buttonStyle(.forgeGhost)
        .disabled(isBusy || loading)
      case "resume":
        Button(L10n.t("task.runtime.resumeAutopilot")) {
          Task {
            await onControlAutopilot("resume", nil)
            refreshRevision += 1
          }
        }
        .buttonStyle(.forgePrimary(size: .sm))
        .disabled(isBusy || loading)
        Button(L10n.t("task.runtime.stopAutopilot")) {
          Task {
            await onControlAutopilot("revoke", nil)
            refreshRevision += 1
          }
        }
        .buttonStyle(.forgeGhost)
        .disabled(isBusy || loading)
      case "accept_checkpoint":
        Button(L10n.t("task.runtime.acceptCheckpoint")) {
          Task {
            await onControlAutopilot("accept_checkpoint", nil)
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

  private func providerBlockerText(_ blocker: String?) -> String {
    switch blocker {
    case "codex_transport_unsupported":
      return L10n.t("botInlineCard.autopilot.codexBlockerNotice")
    case "managed_credential_transport_unsupported":
      return L10n.t("botInlineCard.autopilot.managedCredBlockerNotice")
    default:
      return L10n.t("runtime.observation.modelServiceNotReady")
    }
  }

  private func syncPolicyDraft(from ap: AutopilotStatusDetail) {
    guard policyInitializedForReqId != item.requirementId else { return }
    policyInitializedForReqId = item.requirementId
    draftModel = ap.model ?? ""
    if let turns = ap.maxTurns, let tokens = ap.maxTotalTokens {
      if turns == AutopilotStatusDetail.LongRunPreset.maxTurns
        && tokens == AutopilotStatusDetail.LongRunPreset.maxTotalTokens
      {
        budgetPreset = .longRun
      } else if turns == 12 && tokens == 50_000 {
        budgetPreset = .standard
      } else {
        budgetPreset = .custom
      }
      draftMaxTurns = "\(turns)"
      draftMaxTotalTokens = "\(tokens)"
    } else {
      budgetPreset = .standard
      draftMaxTurns = "12"
      draftMaxTotalTokens = "50000"
    }
    draftMaxToolCalls = "\(ap.maxToolCalls ?? 32)"
    draftCheckpoints = ap.checkpointPlanIds.joined(separator: ", ")
  }

  private func currentPolicyOverride() -> NativeWorkspace.AutopilotPolicyOverride {
    let trimmedModel = draftModel.trimmingCharacters(in: .whitespacesAndNewlines)
    let checkpoints = draftCheckpoints
      .split(separator: ",")
      .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { !$0.isEmpty }
    let (turns, toolCalls, tokens): (Int?, Int?, Int?) = {
      switch budgetPreset {
      case .standard:
        return (12, 32, 50_000)
      case .longRun:
        return (
          AutopilotStatusDetail.LongRunPreset.maxTurns,
          AutopilotStatusDetail.LongRunPreset.maxToolCalls,
          AutopilotStatusDetail.LongRunPreset.maxTotalTokens
        )
      case .custom:
        let t = Int(draftMaxTurns.trimmingCharacters(in: .whitespacesAndNewlines)).map { min(120, max(1, $0)) }
        let c = Int(draftMaxToolCalls.trimmingCharacters(in: .whitespacesAndNewlines)).map { min(320, max(1, $0)) }
        let k = Int(draftMaxTotalTokens.trimmingCharacters(in: .whitespacesAndNewlines)).map { min(2_000_000, max(1_000, $0)) }
        return (t, c, k)
      }
    }()
    return NativeWorkspace.AutopilotPolicyOverride(
      model: trimmedModel.isEmpty ? nil : trimmedModel,
      maxTotalTokens: tokens,
      maxTurns: turns,
      maxToolCalls: toolCalls,
      checkpointPlanIds: checkpoints
    )
  }

  @ViewBuilder
  private func autopilotPolicyEditorSection(for ap: AutopilotStatusDetail) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      Button {
        syncPolicyDraft(from: ap)
        withAnimation(.easeOut(duration: 0.14)) { showPolicyEditor.toggle() }
      } label: {
        HStack(spacing: 6) {
          ForgeIcon(showPolicyEditor ? .chevronDown : .chevronRight, size: 11)
            .foregroundStyle(theme.ink.tertiary.color)
          Text(L10n.t("task.runtime.policyConfigTitle"))
            .font(.system(size: 11.5, weight: .medium))
            .foregroundStyle(theme.ink.secondary.color)
          if let projPolicy = ProjectAutopilotPolicyStore.shared.policy(for: item.projectId),
            projPolicy.enabled
          {
            ForgeMetaBadge(text: L10n.t("projectAutopilot.inheritedBadge"), tone: .accent)
          }
          Spacer()
          if let model = ap.model, !model.isEmpty {
            Text(model)
              .font(.system(size: 10.5, design: .monospaced))
              .foregroundStyle(theme.ink.tertiary.color)
              .lineLimit(1)
          }
        }
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)

      if showPolicyEditor {
        VStack(alignment: .leading, spacing: 8) {
          HStack(spacing: 8) {
            Text(L10n.t("analytics.dimension.model"))
              .font(.system(size: 11))
              .foregroundStyle(theme.ink.tertiary.color)
              .frame(width: 54, alignment: .leading)
            if availableModels.isEmpty {
              TextField(L10n.t("task.runtime.policyDefaultModel"), text: $draftModel)
                .textFieldStyle(.plain)
                .padding(.horizontal, 7)
                .padding(.vertical, 4)
                .background(
                  theme.surfaces.controlSecondary.color.opacity(0.45),
                  in: RoundedRectangle(cornerRadius: 6, style: .continuous)
                )
                .font(.system(size: 11, design: .monospaced))
            } else {
              ForgeFlatMenuTrigger(
                systemName: "cpu",
                helpText: L10n.t("analytics.dimension.model"),
                title: draftModel.isEmpty ? L10n.t("task.runtime.policyDefaultModel") : draftModel
              ) {
                Button(L10n.t("task.runtime.policyDefaultModel")) { draftModel = "" }
                Divider()
                ForEach(availableModels, id: \.self) { modelId in
                  Button(modelId) { draftModel = modelId }
                }
              }
            }
          }

          HStack(spacing: 8) {
            Text(L10n.t("task.runtime.policyBudget"))
              .font(.system(size: 11))
              .foregroundStyle(theme.ink.tertiary.color)
              .frame(width: 54, alignment: .leading)
            ForgeSegmentedControl(
              options: BudgetPreset.allCases,
              selection: $budgetPreset,
              title: { preset in
                switch preset {
                case .standard: return L10n.t("task.runtime.policyPresetStandard")
                case .longRun: return L10n.t("task.runtime.policyPresetLongRun")
                case .custom: return L10n.t("task.runtime.policyPresetCustom")
                }
              }
            )
          }

          if budgetPreset == .custom {
            HStack(spacing: 8) {
              Text(L10n.t("task.runtime.policyTurns"))
                .font(.system(size: 10.5))
                .foregroundStyle(theme.ink.tertiary.color)
              TextField("12", text: $draftMaxTurns)
                .textFieldStyle(.plain)
                .padding(.horizontal, 7)
                .padding(.vertical, 4)
                .background(
                  theme.surfaces.controlSecondary.color.opacity(0.45),
                  in: RoundedRectangle(cornerRadius: 6, style: .continuous)
                )
                .font(.system(size: 11, design: .monospaced))
                .frame(width: 52)
              Text(L10n.t("task.runtime.policyToolCalls"))
                .font(.system(size: 10.5))
                .foregroundStyle(theme.ink.tertiary.color)
              TextField("32", text: $draftMaxToolCalls)
                .textFieldStyle(.plain)
                .padding(.horizontal, 7)
                .padding(.vertical, 4)
                .background(
                  theme.surfaces.controlSecondary.color.opacity(0.45),
                  in: RoundedRectangle(cornerRadius: 6, style: .continuous)
                )
                .font(.system(size: 11, design: .monospaced))
                .frame(width: 52)
              Text("Tokens")
                .font(.system(size: 10.5))
                .foregroundStyle(theme.ink.tertiary.color)
              TextField("50000", text: $draftMaxTotalTokens)
                .textFieldStyle(.plain)
                .padding(.horizontal, 7)
                .padding(.vertical, 4)
                .background(
                  theme.surfaces.controlSecondary.color.opacity(0.45),
                  in: RoundedRectangle(cornerRadius: 6, style: .continuous)
                )
                .font(.system(size: 11, design: .monospaced))
                .frame(width: 78)
            }
          }

          HStack(spacing: 8) {
            Text(L10n.t("task.runtime.policyCheckpoints"))
              .font(.system(size: 11))
              .foregroundStyle(theme.ink.tertiary.color)
              .frame(width: 54, alignment: .leading)
            TextField(L10n.t("task.runtime.policyCheckpointsPlaceholder"), text: $draftCheckpoints)
              .textFieldStyle(.plain)
                .padding(.horizontal, 7)
                .padding(.vertical, 4)
                .background(
                  theme.surfaces.controlSecondary.color.opacity(0.45),
                  in: RoundedRectangle(cornerRadius: 6, style: .continuous)
                )
              .font(.system(size: 11, design: .monospaced))
          }

          HStack {
            Spacer()
            Button(
              ap.runtimeActive || ap.runStatus == "paused"
                ? L10n.t("task.runtime.applyPolicyReauthorize")
                : L10n.t("task.runtime.applyPolicyAndStart")
            ) {
              let policy = currentPolicyOverride()
              let op = (ap.runtimeActive || ap.runStatus == "paused")
                ? "authorize_with_policy"
                : "authorize_and_start"
              Task {
                await onControlAutopilot(op, policy)
                refreshRevision += 1
              }
            }
            .buttonStyle(.forgePrimary(size: .sm))
            .disabled(isBusy || loading || !ap.providerReady)
          }
        }
        .padding(10)
        .background(
          theme.surfaces.canvasRecessed.color,
          in: RoundedRectangle(cornerRadius: 8, style: .continuous)
        )
      }
    }
    .onAppear { syncPolicyDraft(from: ap) }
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
