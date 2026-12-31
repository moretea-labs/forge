import Foundation

/// Resolved Delegation Envelope projected from Runtime `bot.control(get_repo_policy)`.
struct RuntimeDelegationEnvelopeModel: Equatable, Sendable {
  let mode: String
  let effectiveMaxEffectClass: String
  let effectiveMaxParallelUnits: Int
  let effectiveReleasePolicy: String
  let effectiveGrowthExternalPublish: Bool
  let expired: Bool
  let expiresAt: String?
  let autopilotEnabled: Bool?
  let autopilotModel: String?
  let autopilotMaxTurns: Int?
  let autopilotMaxToolCalls: Int?
  let autopilotMaxTotalTokens: Int?
  let autopilotMinPriority: String?

  var modeTitle: String {
    switch mode {
    case "supervised": return L10n.t("stageGovernance.envelope.supervised")
    case "full_delegation": return L10n.t("stageGovernance.envelope.fullDelegation")
    default: return L10n.t("stageGovernance.envelope.boundedAuto")
    }
  }

  var effectTitle: String {
    switch effectiveMaxEffectClass {
    case "readonly": return L10n.t("stageGovernance.envelope.effectReadonly")
    case "remote_write": return L10n.t("stageGovernance.envelope.effectRemote")
    default: return L10n.t("stageGovernance.envelope.effectWorkspace")
    }
  }

  static func parse(_ raw: Any?) -> RuntimeDelegationEnvelopeModel? {
    guard let dict = raw as? [String: Any] else { return nil }
    let mode = (dict["mode"] as? String) ?? "bounded_auto"
    let effect =
      (dict["effectiveMaxEffectClass"] as? String) ?? (dict["maxEffectClass"] as? String)
      ?? "workspace_write"
    let parallel =
      (dict["effectiveMaxParallelUnits"] as? Int) ?? (dict["maxParallelUnits"] as? Int) ?? 2
    let releasePolicy =
      (dict["effectiveReleasePolicy"] as? String) ?? (dict["releasePolicy"] as? String)
      ?? "manual_only"
    let growth = (dict["effectiveGrowthExternalPublish"] as? Bool) ?? false
    let expired = (dict["expired"] as? Bool) ?? false
    let expiresAt = dict["expiresAt"] as? String
    let ap = dict["autopilotPolicy"] as? [String: Any]
    return RuntimeDelegationEnvelopeModel(
      mode: mode,
      effectiveMaxEffectClass: effect,
      effectiveMaxParallelUnits: parallel,
      effectiveReleasePolicy: releasePolicy,
      effectiveGrowthExternalPublish: growth,
      expired: expired,
      expiresAt: expiresAt,
      autopilotEnabled: ap?["enabled"] as? Bool,
      autopilotModel: ap?["defaultModel"] as? String,
      autopilotMaxTurns: ap?["maxTurns"] as? Int,
      autopilotMaxToolCalls: ap?["maxToolCalls"] as? Int,
      autopilotMaxTotalTokens: ap?["maxTotalTokens"] as? Int,
      autopilotMinPriority: ap?["minPriority"] as? String
    )
  }
}

struct RuntimeConductorDecisionModel: Equatable, Sendable {
  let decisionId: String
  let summary: String
  let reviewOutcome: String?
  let admittedPlaybooks: [String]
  let escalationCount: Int
  let outcomeVerdict: String?
  let userVisibleValue: Bool?

  var outcomeTitle: String? {
    switch outcomeVerdict {
    case "delivered": return L10n.t("stageGovernance.conductor.verdict.delivered")
    case "progressed": return L10n.t("stageGovernance.conductor.verdict.progressed")
    case "no_effect": return L10n.t("stageGovernance.conductor.verdict.noEffect")
    case "regressed": return L10n.t("stageGovernance.conductor.verdict.regressed")
    case "blocked": return L10n.t("stageGovernance.conductor.verdict.blocked")
    default: return nil
    }
  }

  static func parseFirst(_ raw: Any?) -> RuntimeConductorDecisionModel? {
    guard let list = raw as? [[String: Any]], let first = list.first,
      let decisionId = first["decisionId"] as? String,
      let summary = first["summary"] as? String
    else { return nil }
    let units = (first["admittedUnits"] as? [[String: Any]] ?? []).compactMap {
      $0["playbookId"] as? String
    }
    let outcome = first["outcome"] as? [String: Any]
    return RuntimeConductorDecisionModel(
      decisionId: decisionId,
      summary: summary,
      reviewOutcome: first["reviewOutcome"] as? String,
      admittedPlaybooks: units,
      escalationCount: (first["escalationCount"] as? Int) ?? 0,
      outcomeVerdict: outcome?["verdict"] as? String,
      userVisibleValue: outcome?["userVisibleValue"] as? Bool
    )
  }
}

struct RuntimeConductorOutcomeMetricsModel: Equatable, Sendable {
  let totalDecisions: Int
  let deliveredCount: Int
  let userVisibleValueCount: Int

  static func parse(_ raw: Any?) -> RuntimeConductorOutcomeMetricsModel? {
    guard let dict = raw as? [String: Any] else { return nil }
    let total = (dict["totalDecisions"] as? Int) ?? 0
    guard total > 0 else { return nil }
    return RuntimeConductorOutcomeMetricsModel(
      totalDecisions: total,
      deliveredCount: (dict["deliveredCount"] as? Int) ?? 0,
      userVisibleValueCount: (dict["userVisibleValueCount"] as? Int) ?? 0
    )
  }
}
