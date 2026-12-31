import Foundation

/// Pure Runtime RPC helper for syncing Delegation Envelope & repo stage policies
/// so `ProjectAutopilotPopover` keeps all `@State` properties strictly `private`.
enum RuntimeDelegationEnvelopeSync {
  static func fetchRepoPolicy(repoId: String) async -> BotStagePolicySnapshot? {
    guard
      let res = try? await RuntimeBotControlStore.defaultTransport(
        "get_repo_policy", ["repo_id": repoId]
      )
    else { return nil }
    return BotStagePolicySnapshot.parse(res)
  }

  static func saveEnvelope(
    repoId: String,
    policy: ProjectAutopilotPolicy,
    autonomyMode: String,
    maxEffectClass: String,
    maxParallelUnits: Int,
    allowExternalGrowthPublish: Bool
  ) async -> BotStagePolicySnapshot? {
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
    guard
      let res = try? await RuntimeBotControlStore.defaultTransport(
        "set_delegation_envelope",
        ["repo_id": repoId, "delegation_envelope": envelopePayload]
      )
    else { return nil }
    return BotStagePolicySnapshot.parse(res)
  }

  static func updateRepoStage(
    repoId: String,
    enforcement: String,
    option: BotProjectStageOption?
  ) async -> BotStagePolicySnapshot? {
    let stageArg: Any = option?.rawValue ?? NSNull()
    guard
      let res = try? await RuntimeBotControlStore.defaultTransport(
        "set_repo_policy",
        ["repo_id": repoId, "enforcement_mode": enforcement, "stage": stageArg]
      )
    else { return nil }
    return BotStagePolicySnapshot.parse(res)
  }

  static func reconcileRepoStage(repoId: String) async -> BotStagePolicySnapshot? {
    guard
      let res = try? await RuntimeBotControlStore.defaultTransport(
        "reconcile_stage",
        ["repo_id": repoId]
      )
    else { return nil }
    return BotStagePolicySnapshot.parse(res)
  }
}
