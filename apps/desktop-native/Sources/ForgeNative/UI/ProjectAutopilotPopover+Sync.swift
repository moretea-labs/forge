import Foundation

enum RuntimeDelegationEnvelopeSyncError: LocalizedError, Equatable, Sendable {
  case invalidPayload(action: String)

  var errorDescription: String? {
    switch self {
    case .invalidPayload(let action):
      return "Runtime returned an unexpected payload for bot.control(\(action))."
    }
  }
}

struct GovernanceSyncErrorBannerState {
  let message: String
  let diagnosticDetail: String?
  let retry: () -> Void
}

struct RuntimeBatchPolicyFetchResult: Equatable, Sendable {
  let snapshots: [String: BotStagePolicySnapshot]
  let failures: [String: String]

  var hasFailures: Bool { !failures.isEmpty }

  func diagnosticSummary(projectNamesByRepoId: [String: String] = [:]) -> String? {
    guard !failures.isEmpty else { return nil }
    return failures
      .sorted { lhs, rhs in
        let leftName = projectNamesByRepoId[lhs.key] ?? lhs.key
        let rightName = projectNamesByRepoId[rhs.key] ?? rhs.key
        if leftName != rightName { return leftName < rightName }
        return lhs.key < rhs.key
      }
      .map { repoId, detail in
        let label = projectNamesByRepoId[repoId] ?? repoId
        return "\(label): \(detail)"
      }
      .joined(separator: "\n")
  }
}

/// Pure Runtime RPC helper for syncing Delegation Envelope & repo stage policies
/// so `ProjectAutopilotPopover` and `SettingsProjectGovernanceSection` share one
/// throwing transport owner with structured error diagnostics and concurrent batch loading.
enum RuntimeDelegationEnvelopeSync {
  static func fetchRepoPolicy(
    repoId: String,
    transport: @escaping RuntimeBotControlStore.Transport = RuntimeBotControlStore.defaultTransport
  ) async throws -> BotStagePolicySnapshot {
    let res = try await transport("get_repo_policy", ["repo_id": repoId])
    guard let parsed = BotStagePolicySnapshot.parse(res) else {
      throw RuntimeDelegationEnvelopeSyncError.invalidPayload(action: "get_repo_policy")
    }
    return parsed
  }

  static func fetchRepoPolicies(
    repoIds: [String],
    transport: @escaping RuntimeBotControlStore.Transport = RuntimeBotControlStore.defaultTransport
  ) async -> RuntimeBatchPolicyFetchResult {
    var uniqueRepoIds: [String] = []
    var seen = Set<String>()
    for raw in repoIds {
      let id = raw.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !id.isEmpty, seen.insert(id).inserted else { continue }
      uniqueRepoIds.append(id)
    }
    guard !uniqueRepoIds.isEmpty else {
      return RuntimeBatchPolicyFetchResult(snapshots: [:], failures: [:])
    }

    return await withTaskGroup(
      of: (String, Result<BotStagePolicySnapshot, Error>).self,
      returning: RuntimeBatchPolicyFetchResult.self
    ) { group in
      for repoId in uniqueRepoIds {
        group.addTask {
          do {
            let snapshot = try await fetchRepoPolicy(repoId: repoId, transport: transport)
            return (repoId, .success(snapshot))
          } catch {
            return (repoId, .failure(error))
          }
        }
      }
      var snapshots: [String: BotStagePolicySnapshot] = [:]
      var failures: [String: String] = [:]
      for await (repoId, outcome) in group {
        switch outcome {
        case .success(let snapshot):
          snapshots[repoId] = snapshot
        case .failure(let error):
          failures[repoId] = error.localizedDescription
        }
      }
      return RuntimeBatchPolicyFetchResult(snapshots: snapshots, failures: failures)
    }
  }

  static func saveEnvelope(
    repoId: String,
    policy: ProjectAutopilotPolicy,
    autonomyMode: String,
    maxEffectClass: String,
    maxParallelUnits: Int,
    allowExternalGrowthPublish: Bool,
    transport: @escaping RuntimeBotControlStore.Transport = RuntimeBotControlStore.defaultTransport
  ) async throws -> BotStagePolicySnapshot {
    var autopilotPayload: [String: Any] = [
      "enabled": policy.enabled,
      "maxTurns": policy.maxTurns,
      "maxToolCalls": policy.maxToolCalls,
      "maxTotalTokens": policy.maxTotalTokens,
      "minPriority": policy.minPriority,
    ]
    if let model = policy.defaultModel {
      autopilotPayload["defaultModel"] = model
    }
    let envelopePayload: [String: Any] = [
      "mode": autonomyMode,
      "maxEffectClass": maxEffectClass,
      "allowParallelUnits": maxParallelUnits > 1,
      "maxParallelUnits": maxParallelUnits,
      "growthPolicy": [
        "allowExternalPublish": maxEffectClass == "remote_write" && allowExternalGrowthPublish
      ],
      "autopilotPolicy": autopilotPayload,
    ]
    let res = try await transport(
      "set_delegation_envelope",
      ["repo_id": repoId, "delegation_envelope": envelopePayload]
    )
    guard let parsed = BotStagePolicySnapshot.parse(res) else {
      throw RuntimeDelegationEnvelopeSyncError.invalidPayload(action: "set_delegation_envelope")
    }
    return parsed
  }

  static func updateRepoStage(
    repoId: String,
    enforcement: String,
    option: BotProjectStageOption?,
    transport: @escaping RuntimeBotControlStore.Transport = RuntimeBotControlStore.defaultTransport
  ) async throws -> BotStagePolicySnapshot {
    let stageArg: Any = option?.rawValue ?? NSNull()
    let res = try await transport(
      "set_repo_policy",
      ["repo_id": repoId, "enforcement_mode": enforcement, "stage": stageArg]
    )
    guard let parsed = BotStagePolicySnapshot.parse(res) else {
      throw RuntimeDelegationEnvelopeSyncError.invalidPayload(action: "set_repo_policy")
    }
    return parsed
  }

  static func reconcileRepoStage(
    repoId: String,
    transport: @escaping RuntimeBotControlStore.Transport = RuntimeBotControlStore.defaultTransport
  ) async throws -> BotStagePolicySnapshot {
    let res = try await transport("reconcile_stage", ["repo_id": repoId])
    guard let parsed = BotStagePolicySnapshot.parse(res) else {
      throw RuntimeDelegationEnvelopeSyncError.invalidPayload(action: "reconcile_stage")
    }
    return parsed
  }

  static func formatAdvanceSummary(
    started: Int,
    runningSkipped: Int,
    prioritySkipped: Int,
    blockedSkipped: Int,
    failed: Int
  ) -> String {
    let totalSkipped = runningSkipped + prioritySkipped + blockedSkipped + failed
    var parts = [L10n.t("projectAutopilot.advanceSummary", started, totalSkipped)]
    if runningSkipped > 0 { parts.append(L10n.t("projectAutopilot.reasonRunning", runningSkipped)) }
    if prioritySkipped > 0 {
      parts.append(L10n.t("projectAutopilot.reasonPriority", prioritySkipped))
    }
    if blockedSkipped > 0 { parts.append(L10n.t("projectAutopilot.reasonBlocked", blockedSkipped)) }
    if failed > 0 { parts.append(L10n.t("projectAutopilot.reasonFailed", failed)) }
    return parts.joined(separator: " · ")
  }

  static func policySummaryLine(
    draftModel: String,
    budgetPresetRaw: String,
    minPriority: String
  ) -> String {
    let modelLabel = draftModel.isEmpty ? L10n.t("task.runtime.policyDefaultModel") : draftModel
    let budgetLabel: String = {
      switch budgetPresetRaw {
      case "longRun": return L10n.t("task.runtime.policyPresetLongRun")
      case "custom": return L10n.t("task.runtime.policyPresetCustom")
      default: return L10n.t("task.runtime.policyPresetStandard")
      }
    }()
    let priorityLabel: String = {
      switch minPriority {
      case "high": return L10n.t("projectAutopilot.priorityHigh")
      case "urgent": return L10n.t("projectAutopilot.priorityUrgent")
      default: return L10n.t("projectAutopilot.priorityAll")
      }
    }()
    return "\(modelLabel) · \(budgetLabel) · \(priorityLabel)"
  }
}
