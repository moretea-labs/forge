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
    guard let status else { return "无仓库绑定；尚无可核对的仓库 Autopilot 执行" }
    if status.runtimeActive { return "Runtime 已确认正在执行" }
    if status.hasPendingProcessRecovery { return "原执行结果待核对" }
    if status.requiresReapproval { return "需要重新授权" }
    if !status.providerReady {
      switch status.providerBlocker {
      case "codex_transport_unsupported": return "Codex 尚未接入持久化 Runtime 执行"
      case "managed_credential_transport_unsupported": return "Runtime 尚未接入当前受管理凭据"
      case "endpoint_credential_missing": return "原执行模型凭据未就绪"
      default: return "模型服务未就绪 · 当前未运行"
      }
    }
    if !status.authorized { return "尚无有效执行授权 · 当前未运行" }
    if status.runStatus == "running" { return "历史运行记录未确认仍在执行" }
    return "当前未运行"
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
