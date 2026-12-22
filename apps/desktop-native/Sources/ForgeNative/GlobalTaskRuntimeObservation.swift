import Foundation

/// An on-demand observation, not an execution owner or an authorization.
struct GlobalTaskRuntimeObservation {
  let requirementId: String
  let revision: Int
  let detail: RequirementRecordDetail
  let repoId: String?
  let checkoutId: String?
  let status: AutopilotStatusDetail?
  let observedAt: Date

  var summary: String {
    guard let status else { return L10n.t("runtime.observation.noRepoBoundAutopilot") }
    if status.runtimeActive { return L10n.t("runtime.observation.confirmedRunning") }
    if status.hasPendingProcessRecovery { return L10n.t("runtime.observation.originalResultPendingReview") }
    if status.requiresReapproval { return L10n.t("runtime.observation.reauthRequired") }
    if !status.providerReady {
      switch status.providerBlocker {
      case "codex_transport_unsupported": return L10n.t("runtime.observation.codexNotConnected")
      case "managed_credential_transport_unsupported": return L10n.t("runtime.observation.credentialsNotConnected")
      case "endpoint_credential_missing": return L10n.t("runtime.observation.originalCredentialsNotReady")
      case "endpoint_credential_access_blocked": return L10n.t("runtime.observation.credentialsAccessBlocked")
      default: return L10n.t("runtime.observation.modelServiceNotReady")
      }
    }
    if !status.authorized { return L10n.t("runtime.observation.noActiveAuthNotRunning") }
    if status.runStatus == "running" { return L10n.t("runtime.observation.historyNotConfirmedRunning") }
    return L10n.t("runtime.observation.notRunning")
  }
}

@MainActor
extension NativeWorkspace {
  nonisolated static func globalTaskRuntimeObservation(
    _ response: [String: Any], requirementId: String
  ) -> GlobalTaskRuntimeObservation? {
    guard response["requirementId"] as? String == requirementId,
      let revision = response["requirementRevision"] as? Int, revision > 0,
      let rawDetail = response["requirementDetail"] as? [String: Any],
      let detail = requirementDetail(rawDetail), detail.requirementId == requirementId,
      detail.revision == revision,
      let rawRequirement = rawDetail["requirement"] as? [String: Any]
    else { return nil }
    if response["scope"] as? String == "standalone" {
      guard rawRequirement["repoId"] == nil, response["repoId"] == nil,
        response["checkoutId"] == nil, response["status"] == nil
      else { return nil }
      return GlobalTaskRuntimeObservation(
        requirementId: requirementId, revision: revision, detail: detail,
        repoId: nil, checkoutId: nil, status: nil, observedAt: Date()
      )
    }
    guard response["scope"] as? String == "repository",
      let repoId = response["repoId"] as? String, !repoId.isEmpty,
      rawRequirement["repoId"] as? String == repoId,
      let checkoutId = response["checkoutId"] as? String, !checkoutId.isEmpty,
      let raw = response["status"] as? [String: Any],
      raw["runtimeActive"] is Bool, raw["providerReady"] is Bool,
      let status = autopilotStatusReadbackDetail(
        raw, repoId: repoId, checkoutId: checkoutId, requirementId: requirementId
      ), status.requirementRevision == revision
    else { return nil }
    // Active runtime requires a matching durable Run identity.
    if status.runtimeActive && (status.runId?.isEmpty != false || status.requiresReapproval) {
      return nil
    }
    return GlobalTaskRuntimeObservation(
      requirementId: requirementId, revision: revision, detail: detail,
      repoId: repoId, checkoutId: checkoutId, status: status, observedAt: Date()
    )
  }

  func readGlobalTaskRuntimeObservation(_ requirementId: String) async throws
    -> GlobalTaskRuntimeObservation
  {
    let response = try await ForgeBridge.request(
      "read_global_task_execution", ["requirementId": requirementId]
    )
    guard let result = Self.globalTaskRuntimeObservation(response, requirementId: requirementId)
    else { throw ForgeBridgeError.invalidResponse }
    return result
  }
}
