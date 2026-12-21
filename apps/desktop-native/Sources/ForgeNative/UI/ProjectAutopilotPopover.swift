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
  @State private var dispatching = false
  @State private var feedbackText: String?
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

  var body: some View {
    let isEnabled = activePolicy?.enabled == true
    Button {
      loadDraft()
      isPresented.toggle()
    } label: {
      HStack(spacing: 5) {
        Circle()
          .fill(isEnabled ? theme.semantic.delivered.color : theme.ink.tertiary.color.opacity(0.6))
          .frame(width: 6, height: 6)
        Text(isEnabled ? L10n.t("projectAutopilot.buttonEnabled") : L10n.t("projectAutopilot.buttonLabel"))
          .font(.system(size: 11.5, weight: .medium))
      }
      .foregroundStyle(isEnabled ? theme.ink.primary.color : theme.ink.secondary.color)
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

      Text(L10n.t("projectAutopilot.description"))
        .font(.system(size: 11))
        .foregroundStyle(theme.ink.tertiary.color)
        .fixedSize(horizontal: false, vertical: true)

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
          compactNumberField(label: L10n.t("task.runtime.policyTurns"), text: $draftTurns, width: 48)
          compactNumberField(label: L10n.t("task.runtime.policyToolCalls"), text: $draftToolCalls, width: 48)
          compactNumberField(label: "Tokens", text: $draftTokens, width: 72)
        }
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
        if let fallback = defaultRequirementPriority?.trimmingCharacters(in: .whitespacesAndNewlines),
          !fallback.isEmpty
        {
          ForgeMetaBadge(text: fallback, tone: .neutral, showDot: false)
        }
      }

      if let feedbackText, !feedbackText.isEmpty {
        Text(feedbackText)
          .font(.system(size: 11))
          .foregroundStyle(theme.ink.secondary.color)
          .fixedSize(horizontal: false, vertical: true)
      }

      HStack(spacing: 8) {
        Button(L10n.t("projectAutopilot.saveButton")) {
          let policy = buildPolicy()
          policyStore.save(policy, for: policyKey)
          feedbackText = L10n.t("projectAutopilot.savedNotice")
        }
        .buttonStyle(.forgeSecondary(size: .sm))

        Spacer()

        Button(
          dispatching
            ? L10n.t("projectAutopilot.dispatching")
            : L10n.t("projectAutopilot.advanceNowButton")
        ) {
          let policy = buildPolicy()
          policyStore.save(policy, for: policyKey)
          Task { await advanceProjectRequirements(using: policy) }
        }
        .buttonStyle(.forgePrimary(size: .sm))
        .disabled(dispatching || openRequirementItems.isEmpty || repoId == nil)
      }
    }
    .padding(14)
    .frame(width: 340)
  }

  private func compactNumberField(label: String, text: Binding<String>, width: CGFloat) -> some View {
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
  }

  private func buildPolicy() -> ProjectAutopilotPolicy {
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

  private func advanceProjectRequirements(using policy: ProjectAutopilotPolicy) async {
    dispatching = true
    defer { dispatching = false }
    let override = policy.toPolicyOverride()
    var started = 0
    var skipped = 0
    for item in openRequirementItems {
      let reqId = item.record.recordId
      let status = autopilotStatuses[reqId]
      let effectivePriority = item.record.priority ?? defaultRequirementPriority
      if status?.runtimeActive == true || !policy.matchesPriority(effectivePriority) {
        skipped += 1
        continue
      }
      if let status, !status.providerReady {
        skipped += 1
        continue
      }
      let ok = await onAdvanceRequirement(reqId, override)
      if ok { started += 1 } else { skipped += 1 }
    }
    feedbackText = L10n.t("projectAutopilot.advanceSummary", started, skipped)
  }
}
