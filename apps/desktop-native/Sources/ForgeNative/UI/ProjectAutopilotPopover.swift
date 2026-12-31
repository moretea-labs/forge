import SwiftUI

struct ProjectAutopilotPopover: View {
  let projectId: String
  let repoId: String?
  let projectLabel: String
  var defaultRequirementPriority: String? = nil
  let availableModels: [String]
  let openRequirementItems: [RequirementDisplayItem]
  let autopilotStatuses: [String: AutopilotStatusDetail]
  let onAdvanceRequirement: (String, NativeWorkspace.AutopilotPolicyOverride) async -> Bool

  @ObservedObject private var policyStore = ProjectAutopilotPolicyStore.shared
  @State private var isPresented = false
  @State private var enabled = false
  @State private var draftModel = ""
  @State private var budgetPreset: BudgetPreset = .standard
  @State private var draftTurns = "12"
  @State private var draftToolCalls = "32"
  @State private var draftTokens = "50000"
  @State private var minPriority = "all"
  @State private var showAdvanced = false
  @State private var dispatching = false
  @State private var savingPolicy = false
  @State private var feedbackText: String?
  @State private var syncError: GovernanceSyncErrorBannerState?
  @State private var stagePolicySnapshot: BotStagePolicySnapshot?
  @State private var loadingStagePolicy = false
  @State private var updatingStagePolicy = false
  @State private var autonomyMode = "bounded_auto"
  @State private var maxEffectClass = "workspace_write"
  @State private var maxParallelUnits = 2
  @State private var allowExternalGrowthPublish = false
  @Environment(\.forgeTheme) private var theme

  private enum BudgetPreset: String, CaseIterable {
    case standard
    case longRun
    case custom
  }

  private var policyKey: String {
    !projectId.isEmpty ? projectId : (repoId ?? "")
  }

  private var activePolicy: ProjectAutopilotPolicy? {
    policyStore.policy(for: policyKey)
  }

  private var liveSummary: (running: Int, paused: Int, blocked: Int, codexBlocked: Bool) {
    var running = 0
    var paused = 0
    var blocked = 0
    var codexBlocked = false
    for item in openRequirementItems {
      guard let status = autopilotStatuses[item.record.recordId] else { continue }
      if status.runtimeActive {
        running += 1
      } else if status.runStatus == "paused" || status.requiresReapproval
        || status.checkpointPlanId != nil
      {
        paused += 1
      } else if !status.providerReady {
        blocked += 1
        if status.providerBlocker == "codex_transport_unsupported" {
          codexBlocked = true
        }
      }
    }
    return (running, paused, blocked, codexBlocked)
  }

  var body: some View {
    let isEnabled = activePolicy?.enabled == true
    let summary = liveSummary
    let dotColor: Color = {
      if summary.running > 0 { return theme.semantic.delivered.color }
      if summary.blocked > 0 && isEnabled { return theme.semantic.decision.color }
      if isEnabled { return theme.semantic.accent.color }
      return theme.ink.tertiary.color.opacity(0.6)
    }()
    let triggerText: String = {
      if summary.running > 0 {
        return L10n.t("projectAutopilot.buttonRunning", summary.running)
      }
      return isEnabled
        ? L10n.t("projectAutopilot.buttonEnabled") : L10n.t("projectAutopilot.buttonLabel")
    }()
    Button {
      loadDraft()
      isPresented.toggle()
    } label: {
      HStack(spacing: 5) {
        Circle()
          .fill(dotColor)
          .frame(width: 6, height: 6)
        Text(triggerText)
          .font(.system(size: 11.5, weight: .medium))
      }
      .foregroundStyle(
        (isEnabled || summary.running > 0) ? theme.ink.primary.color : theme.ink.secondary.color
      )
      .padding(.horizontal, 9)
      .frame(height: 24)
      .background(
        theme.surfaces.controlSecondary.color.opacity(isEnabled ? 0.72 : 0.42),
        in: Capsule()
      )
      .contentShape(Capsule())
    }
    .buttonStyle(.plain)
    .help(L10n.t("projectAutopilot.tooltip", projectLabel))
    .popover(isPresented: $isPresented, arrowEdge: .bottom) {
      popoverContent
    }
    .onAppear { loadDraft() }
    .onChange(of: policyKey) { _ in loadDraft() }
  }

  private var popoverContent: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 8) {
        Text(L10n.t("projectAutopilot.title", projectLabel))
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
          .lineLimit(1)
        Spacer()
        Toggle("", isOn: $enabled)
          .labelsHidden()
          .toggleStyle(.switch)
          .controlSize(.small)
      }

      let summary = liveSummary
      if summary.running > 0 || summary.paused > 0 || summary.blocked > 0 {
        HStack(spacing: 6) {
          if summary.running > 0 {
            ForgeMetaBadge(
              text: L10n.t("projectAutopilot.statusRunning", summary.running), tone: .positive,
              showDot: true)
          }
          if summary.paused > 0 {
            ForgeMetaBadge(
              text: L10n.t("projectAutopilot.statusPaused", summary.paused), tone: .caution,
              showDot: true)
          }
          if summary.blocked > 0 {
            ForgeMetaBadge(
              text: L10n.t("projectAutopilot.statusBlocked", summary.blocked), tone: .caution,
              showDot: true)
          }
          Spacer()
        }
      }

      if summary.blocked > 0 {
        HStack(alignment: .center, spacing: 8) {
          ForgeIcon(systemName: "exclamationmark.triangle", size: 11.5)
            .foregroundStyle(theme.semantic.decision.color)
          Text(
            summary.codexBlocked
              ? L10n.t("projectAutopilot.codexBlocker")
              : L10n.t("runtime.observation.modelServiceNotReady")
          )
          .font(.system(size: 11))
          .foregroundStyle(theme.ink.primary.color)
          .fixedSize(horizontal: false, vertical: true)
          Spacer(minLength: 4)
          Button(L10n.t("task.runtime.openModelSettings")) {
            isPresented = false
            ForgeWindowRouter.shared.openSettings(SettingsTab.models)
          }
          .buttonStyle(.forgeGhost)
        }
        .padding(.horizontal, 9)
        .padding(.vertical, 7)
        .background(
          theme.semantic.decision.color.opacity(0.08),
          in: RoundedRectangle(cornerRadius: 8, style: .continuous)
        )
      }

      if let repoId, !repoId.isEmpty {
        ProjectStageGovernanceSection(
          snapshot: stagePolicySnapshot,
          loading: loadingStagePolicy,
          updating: updatingStagePolicy,
          onSelectStage: { option in
            handleUpdateRepoStage(option, repoId: repoId)
          },
          onReconcile: {
            handleReconcileRepoStage(repoId: repoId)
          }
        )
        .task(id: repoId) {
          await loadRepoPolicyAndHydrate(repoId: repoId)
        }
      }

      Text(L10n.t("projectAutopilot.description"))
        .font(.system(size: 11))
        .foregroundStyle(theme.ink.tertiary.color)
        .fixedSize(horizontal: false, vertical: true)

      DisclosureGroup(isExpanded: $showAdvanced) {
        VStack(alignment: .leading, spacing: 10) {
          HStack(spacing: 8) {
            Text(L10n.t("analytics.dimension.model"))
              .font(.system(size: 11.5))
              .foregroundStyle(theme.ink.secondary.color)
              .frame(width: 56, alignment: .leading)
            if availableModels.isEmpty {
              TextField(L10n.t("task.runtime.policyDefaultModel"), text: $draftModel)
                .textFieldStyle(.plain)
                .font(.system(size: 11, design: .monospaced))
                .padding(.horizontal, 8)
                .padding(.vertical, 5)
                .background(
                  theme.surfaces.controlSecondary.color.opacity(0.45),
                  in: RoundedRectangle(cornerRadius: 6, style: .continuous)
                )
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
              .font(.system(size: 11.5))
              .foregroundStyle(theme.ink.secondary.color)
              .frame(width: 56, alignment: .leading)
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
            HStack(spacing: 6) {
              compactNumberField(
                label: L10n.t("task.runtime.policyTurns"), text: $draftTurns, width: 48)
              compactNumberField(
                label: L10n.t("task.runtime.policyToolCalls"), text: $draftToolCalls, width: 48)
              compactNumberField(label: "Tokens", text: $draftTokens, width: 72)
            }
          }

          HStack(spacing: 8) {
            Text(L10n.t("delegationEnvelope.modeLabel"))
              .font(.system(size: 11.5))
              .foregroundStyle(theme.ink.secondary.color)
              .frame(width: 56, alignment: .leading)
            ForgeSegmentedControl(
              options: ["supervised", "bounded_auto", "full_delegation"],
              selection: $autonomyMode,
              title: { mode in
                switch mode {
                case "supervised": return L10n.t("stageGovernance.envelope.supervised")
                case "full_delegation": return L10n.t("stageGovernance.envelope.fullDelegation")
                default: return L10n.t("stageGovernance.envelope.boundedAuto")
                }
              }
            )
          }

          HStack(spacing: 8) {
            Text(L10n.t("delegationEnvelope.effectCeilingLabel"))
              .font(.system(size: 11.5))
              .foregroundStyle(theme.ink.secondary.color)
              .frame(width: 56, alignment: .leading)
            ForgeSegmentedControl(
              options: ["readonly", "workspace_write", "remote_write"],
              selection: $maxEffectClass,
              title: { ceiling in
                switch ceiling {
                case "readonly": return L10n.t("stageGovernance.envelope.effectReadonly")
                case "remote_write": return L10n.t("stageGovernance.envelope.effectRemote")
                default: return L10n.t("stageGovernance.envelope.effectWorkspace")
                }
              }
            )
          }

          HStack(spacing: 8) {
            Text(L10n.t("delegationEnvelope.parallelLimitLabel"))
              .font(.system(size: 11.5))
              .foregroundStyle(theme.ink.secondary.color)
              .frame(width: 56, alignment: .leading)
            ForgeSegmentedControl(
              options: [1, 2, 4],
              selection: $maxParallelUnits,
              title: { "\($0)" }
            )
          }

          if maxEffectClass == "remote_write" {
            Toggle(
              L10n.t("delegationEnvelope.growthExternalToggle"), isOn: $allowExternalGrowthPublish
            )
            .font(.system(size: 11))
            .toggleStyle(.switch)
            .controlSize(.mini)
          }

          HStack(spacing: 8) {
            Text(L10n.t("projectAutopilot.minPriority"))
              .font(.system(size: 11.5))
              .foregroundStyle(theme.ink.secondary.color)
              .frame(width: 56, alignment: .leading)
            ForgeSegmentedControl(
              options: ["all", "high", "urgent"],
              selection: $minPriority,
              title: { key in
                switch key {
                case "high": return L10n.t("projectAutopilot.priorityHigh")
                case "urgent": return L10n.t("projectAutopilot.priorityUrgent")
                default: return L10n.t("projectAutopilot.priorityAll")
                }
              }
            )
            if let fallback = defaultRequirementPriority?.trimmingCharacters(
              in: .whitespacesAndNewlines),
              !fallback.isEmpty
            {
              ForgeMetaBadge(text: fallback, tone: .neutral, showDot: false)
            }
          }
        }
        .padding(.top, 8)
      } label: {
        HStack(spacing: 6) {
          Text(L10n.t("projectAutopilot.advancedSettings"))
            .font(.system(size: 11.5, weight: .medium))
            .foregroundStyle(theme.ink.secondary.color)
          Spacer(minLength: 4)
          Text(policySummaryLine)
            .font(.system(size: 10.5))
            .foregroundStyle(theme.ink.tertiary.color)
            .lineLimit(1)
        }
      }
      .tint(theme.ink.tertiary.color)

      if let syncError {
        ForgeRecoverableErrorBanner(
          message: syncError.message,
          diagnosticDetail: syncError.diagnosticDetail,
          isLoading: loadingStagePolicy || updatingStagePolicy || savingPolicy || dispatching,
          onRetry: syncError.retry,
          copyAccessibilityId: "projectAutopilot.syncError.copyDiagnostics"
        )
        .accessibilityIdentifier("projectAutopilot.syncErrorBanner")
      }

      if let feedbackText, !feedbackText.isEmpty {
        Text(feedbackText)
          .font(.system(size: 11))
          .foregroundStyle(theme.ink.secondary.color)
          .fixedSize(horizontal: false, vertical: true)
      }

      HStack(spacing: 8) {
        Button(L10n.t("projectAutopilot.saveButton")) {
          handleSavePolicy()
        }
        .buttonStyle(.forgeSecondary(size: .sm))
        .disabled(savingPolicy || dispatching)

        Spacer()

        Button(
          dispatching
            ? L10n.t("projectAutopilot.dispatching")
            : L10n.t("projectAutopilot.advanceNowButton")
        ) {
          handleSaveAndAdvance()
        }
        .buttonStyle(.forgePrimary(size: .sm))
        .disabled(dispatching || openRequirementItems.isEmpty || repoId == nil)
      }
    }
    .padding(14)
    .frame(width: 340)
  }

  private var policySummaryLine: String {
    RuntimeDelegationEnvelopeSync.policySummaryLine(
      draftModel: draftModel,
      budgetPresetRaw: budgetPreset.rawValue,
      minPriority: minPriority
    )
  }

  private func compactNumberField(label: String, text: Binding<String>, width: CGFloat) -> some View
  {
    HStack(spacing: 4) {
      Text(label)
        .font(.system(size: 10.5))
        .foregroundStyle(theme.ink.tertiary.color)
      TextField("", text: text)
        .textFieldStyle(.plain)
        .font(.system(size: 11, design: .monospaced))
        .padding(.horizontal, 6)
        .padding(.vertical, 4)
        .frame(width: width)
        .background(
          theme.surfaces.controlSecondary.color.opacity(0.45),
          in: RoundedRectangle(cornerRadius: 6, style: .continuous)
        )
    }
  }

  private func loadDraft() {
    let current = policyStore.policy(for: policyKey) ?? ProjectAutopilotPolicy()
    enabled = current.enabled
    draftModel = current.defaultModel ?? ""
    minPriority = current.minPriority
    draftTurns = "\(current.maxTurns)"
    draftToolCalls = "\(current.maxToolCalls)"
    draftTokens = "\(current.maxTotalTokens)"
    if current.maxTurns == AutopilotStatusDetail.LongRunPreset.maxTurns
      && current.maxTotalTokens == AutopilotStatusDetail.LongRunPreset.maxTotalTokens
    {
      budgetPreset = .longRun
    } else if current.maxTurns == 12 && current.maxTotalTokens == 50_000 {
      budgetPreset = .standard
    } else {
      budgetPreset = .custom
    }
    feedbackText = nil
    syncError = nil
  }

  func buildPolicy() -> ProjectAutopilotPolicy {
    let (turns, calls, tokens): (Int, Int, Int) = {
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
        return (
          Int(draftTurns.trimmingCharacters(in: .whitespacesAndNewlines)) ?? 12,
          Int(draftToolCalls.trimmingCharacters(in: .whitespacesAndNewlines)) ?? 32,
          Int(draftTokens.trimmingCharacters(in: .whitespacesAndNewlines)) ?? 50_000
        )
      }
    }()
    let trimmed = draftModel.trimmingCharacters(in: .whitespacesAndNewlines)
    return ProjectAutopilotPolicy(
      enabled: enabled,
      defaultModel: trimmed.isEmpty ? nil : trimmed,
      maxTurns: turns,
      maxToolCalls: calls,
      maxTotalTokens: tokens,
      minPriority: minPriority
    ).clamped
  }

  func advanceProjectRequirements(using policy: ProjectAutopilotPolicy) async {
    dispatching = true
    defer { dispatching = false }
    let override = policy.toPolicyOverride()
    var started = 0
    var runningSkipped = 0
    var prioritySkipped = 0
    var blockedSkipped = 0
    var failed = 0
    for item in openRequirementItems {
      let reqId = item.record.recordId
      let status = autopilotStatuses[reqId]
      let effectivePriority = item.record.priority ?? defaultRequirementPriority
      if status?.runtimeActive == true {
        runningSkipped += 1
        continue
      }
      if !policy.matchesPriority(effectivePriority) {
        prioritySkipped += 1
        continue
      }
      if let status, !status.providerReady {
        blockedSkipped += 1
        continue
      }
      let ok = await onAdvanceRequirement(reqId, override)
      if ok { started += 1 } else { failed += 1 }
    }
    feedbackText = RuntimeDelegationEnvelopeSync.formatAdvanceSummary(
      started: started,
      runningSkipped: runningSkipped,
      prioritySkipped: prioritySkipped,
      blockedSkipped: blockedSkipped,
      failed: failed
    )
  }

  private func setSyncError(_ message: String, detail: String, retry: @escaping () -> Void) {
    feedbackText = nil
    syncError = GovernanceSyncErrorBannerState(message: message, diagnosticDetail: detail, retry: retry)
  }

  private func loadRepoPolicyAndHydrate(repoId: String) async {
    loadingStagePolicy = true
    defer { loadingStagePolicy = false }
    do {
      let parsed = try await RuntimeDelegationEnvelopeSync.fetchRepoPolicy(repoId: repoId)
      stagePolicySnapshot = parsed
      syncError = nil
      guard let env = parsed.delegationEnvelope else { return }
      autonomyMode = env.mode
      maxEffectClass = env.effectiveMaxEffectClass
      maxParallelUnits =
        [1, 2, 4].contains(env.effectiveMaxParallelUnits) ? env.effectiveMaxParallelUnits : 2
      allowExternalGrowthPublish = env.effectiveGrowthExternalPublish
      if let v = env.autopilotEnabled { enabled = v }
      if let v = env.autopilotModel { draftModel = v }
      if let v = env.autopilotMinPriority { minPriority = v }
      if let v = env.autopilotMaxTurns { draftTurns = "\(v)" }
      if let v = env.autopilotMaxToolCalls { draftToolCalls = "\(v)" }
      if let v = env.autopilotMaxTotalTokens { draftTokens = "\(v)" }
    } catch {
      syncError = GovernanceSyncErrorBannerState(
        message: L10n.t("stageGovernance.loadFailed", projectLabel),
        diagnosticDetail: error.localizedDescription,
        retry: { Task { await loadRepoPolicyAndHydrate(repoId: repoId) } }
      )
    }
  }

  private func handleSavePolicy() {
    guard !savingPolicy else { return }
    let policy = buildPolicy()
    policyStore.save(policy, for: policyKey)
    guard let repoId, !repoId.isEmpty else {
      syncError = nil
      feedbackText = L10n.t("projectAutopilot.savedNotice")
      return
    }
    Task {
      savingPolicy = true
      defer { savingPolicy = false }
      do {
        stagePolicySnapshot = try await RuntimeDelegationEnvelopeSync.saveEnvelope(
          repoId: repoId, policy: policy, autonomyMode: autonomyMode,
          maxEffectClass: maxEffectClass, maxParallelUnits: maxParallelUnits,
          allowExternalGrowthPublish: allowExternalGrowthPublish
        )
        syncError = nil
        feedbackText = L10n.t("delegationEnvelope.syncedNotice")
      } catch {
        setSyncError(L10n.t("delegationEnvelope.syncFailedNotice"), detail: error.localizedDescription) {
          handleSavePolicy()
        }
      }
    }
  }

  private func handleSaveAndAdvance() {
    guard !dispatching && !savingPolicy else { return }
    let policy = buildPolicy()
    policyStore.save(policy, for: policyKey)
    Task {
      if let repoId, !repoId.isEmpty {
        savingPolicy = true
        do {
          stagePolicySnapshot = try await RuntimeDelegationEnvelopeSync.saveEnvelope(
            repoId: repoId, policy: policy, autonomyMode: autonomyMode,
            maxEffectClass: maxEffectClass, maxParallelUnits: maxParallelUnits,
            allowExternalGrowthPublish: allowExternalGrowthPublish
          )
          syncError = nil
        } catch {
          syncError = GovernanceSyncErrorBannerState(
            message: L10n.t("delegationEnvelope.syncFailedNotice"),
            diagnosticDetail: error.localizedDescription,
            retry: { handleSavePolicy() }
          )
        }
        savingPolicy = false
      }
      await advanceProjectRequirements(using: policy)
    }
  }

  private func handleUpdateRepoStage(_ option: BotProjectStageOption?, repoId: String) {
    Task {
      updatingStagePolicy = true
      defer { updatingStagePolicy = false }
      let enforcement = stagePolicySnapshot?.enforcementMode ?? "advisory"
      let displayTitle = option?.title ?? L10n.t("stageGovernance.mode.modelAuto")
      do {
        stagePolicySnapshot = try await RuntimeDelegationEnvelopeSync.updateRepoStage(
          repoId: repoId, enforcement: enforcement, option: option
        )
        syncError = nil
        feedbackText = L10n.t("stageGovernance.stageUpdated", projectLabel, displayTitle)
      } catch {
        setSyncError(L10n.t("stageGovernance.stageUpdateFailed", projectLabel), detail: error.localizedDescription) {
          handleUpdateRepoStage(option, repoId: repoId)
        }
      }
    }
  }

  private func handleReconcileRepoStage(repoId: String) {
    Task {
      updatingStagePolicy = true
      defer { updatingStagePolicy = false }
      do {
        stagePolicySnapshot = try await RuntimeDelegationEnvelopeSync.reconcileRepoStage(repoId: repoId)
        syncError = nil
        feedbackText = L10n.t("stageGovernance.reconciled", projectLabel)
      } catch {
        setSyncError(L10n.t("stageGovernance.reconcileFailed", projectLabel), detail: error.localizedDescription) {
          handleReconcileRepoStage(repoId: repoId)
        }
      }
    }
  }
}
