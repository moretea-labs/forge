import Combine
import ForgeExtensionHost
import Foundation
import SwiftUI

@MainActor
extension NativeWorkspace {
  nonisolated static func requirementDetail(_ result: [String: Any]) -> RequirementRecordDetail? {
    let data = result["data"] as? [String: Any] ?? result
    guard let value = data["requirement"] as? [String: Any],
      let id = value["requirementId"] as? String
    else { return nil }
    let dependencies = (data["dependencyRequirements"] as? [[String: Any]] ?? []).compactMap {
      row -> RequirementDependencyDetail? in
      guard let dependencyId = row["requirementId"] as? String else { return nil }
      return RequirementDependencyDetail(
        requirementId: dependencyId, title: row["title"] as? String ?? dependencyId,
        status: row["status"] as? String, revision: row["revision"] as? Int,
        repoId: row["repoId"] as? String, missing: row["missing"] as? Bool ?? false
      )
    }
    let dependents: [DependentRequirementDetail]? = {
      guard let rows = data["dependentRequirements"] as? [[String: Any]] else { return nil }
      let parsed = rows.compactMap { row -> DependentRequirementDetail? in
        guard let dependentId = row["requirementId"] as? String else { return nil }
        return DependentRequirementDetail(
          requirementId: dependentId, title: row["title"] as? String ?? dependentId,
          status: row["status"] as? String, revision: row["revision"] as? Int,
          repoId: row["repoId"] as? String, projectId: row["projectId"] as? String,
          priority: row["priority"] as? String, assignee: row["assignee"] as? String,
          blocksDependent: row["blocksDependent"] as? Bool
        )
      }
      return parsed.count == rows.count ? parsed : nil
    }()
    return RequirementRecordDetail(
      requirementId: id,
      revision: value["revision"] as? Int ?? 0,
      title: value["title"] as? String ?? id,
      outcomeStatement: value["outcomeStatement"] as? String ?? "",
      state: value["state"] as? String ?? "",
      acceptanceCriteria: value["acceptanceCriteria"] as? [String] ?? [],
      progressSummary: value["progressSummary"] as? String ?? "",
      remainingWork: value["remainingWork"] as? [String] ?? [],
      acceptedEvidenceRefs: value["acceptedEvidenceRefs"] as? [String] ?? [],
      taskStatus: value["status"] as? String,
      priority: value["priority"] as? String,
      assignee: value["assignee"] as? String,
      dependencyRequirementIds: value["dependsOnRequirementIds"] as? [String]
        ?? dependencies.map(\.requirementId),
      dependencyRequirements: dependencies,
      blockingDependencyIds: value["blockingDependencyIds"] as? [String] ?? [],
      dependentRequirements: dependents,
      dependentRequirementsTruncated: data["dependentRequirementsTruncated"] as? Bool,
      dependentRequirementCount: data["dependentRequirementCount"] as? Int,
      archivedAt: value["archivedAt"] as? String,
      archivedReason: value["archivedReason"] as? String
    )
  }

  nonisolated static func autopilotStatusDetail(
    _ result: [String: Any], scopeMismatch: Bool = false
  ) -> AutopilotStatusDetail? {
    let data = result["data"] as? [String: Any] ?? result
    if data["error"] != nil { return nil }
    let grant = data["grant"] as? [String: Any]
    let run = data["run"] as? [String: Any]
    let usage = run?["usage"] as? [String: Any] ?? [:]
    let policy =
      data["policy"] as? [String: Any] ?? run?["policy"] as? [String: Any] ?? grant?["constraints"]
      as? [String: Any] ?? [:]
    let requiresReapproval = scopeMismatch || (data["requiresReapproval"] as? Bool ?? false)
    let runtimeActive = scopeMismatch ? false : (data["runtimeActive"] as? Bool ?? false)
    return AutopilotStatusDetail(
      authorized: grant != nil && !scopeMismatch,
      providerReady: data["providerReady"] as? Bool ?? false,
      runtimeActive: runtimeActive,
      requiresReapproval: requiresReapproval,
      requirementRevision: data["requirementRevision"] as? Int,
      approvedRevision: data["approvedRevision"] as? Int,
      runStatus: run?["status"] as? String,
      runId: run?["runId"] as? String,
      pendingProcessId: run?["pendingProcessId"] as? String,
      pendingCommandRequestId: run?["pendingCommandRequestId"] as? String,
      stopReason: run?["stopReason"] as? String,
      currentPlanId: run?["currentPlanId"] as? String,
      lastSummary: run?["lastSummary"] as? String,
      evidenceRefs: run?["evidenceRefs"] as? [String] ?? [],
      updatedAt: run?["updatedAt"] as? String,
      model: (policy["model"] as? String),
      promptTokens: usage["promptTokens"] as? Int ?? 0,
      completionTokens: usage["completionTokens"] as? Int ?? 0,
      totalTokens: usage["totalTokens"] as? Int ?? 0,
      maxTotalTokens: policy["maxTotalTokens"] as? Int,
      turns: usage["turns"] as? Int ?? 0,
      maxTurns: policy["maxTurns"] as? Int,
      toolCalls: usage["toolCalls"] as? Int ?? 0,
      maxToolCalls: policy["maxToolCalls"] as? Int,
      checkpointPlanIds: policy["checkpointPlanIds"] as? [String] ?? [],
      providerBlocker: data["providerBlocker"] as? String
    )
  }

  nonisolated static func autopilotStatusReadbackDetail(
    _ result: [String: Any], repoId: String, checkoutId: String, requirementId: String
  ) -> AutopilotStatusDetail? {
    let data = result["data"] as? [String: Any] ?? result
    guard let revision = data["requirementRevision"] as? Int, revision > 0 else { return nil }
    if let returnedRepoId = data["repoId"] as? String, returnedRepoId != repoId { return nil }
    if let returnedRequirementId = data["requirementId"] as? String,
      returnedRequirementId != requirementId
    {
      return nil
    }

    // The canonical adapter deliberately retains a previous-checkout Run so
    // that the user can re-authorize its Requirement in the selected checkout.
    // Accept that projection only when the authority explicitly marks it stale;
    // never treat the old grant or runtime liveness as current-checkout authority.
    let requiresReapproval = data["requiresReapproval"] as? Bool ?? false
    var scopeMismatch = false
    if let returnedCheckoutId = data["checkoutId"] as? String,
      returnedCheckoutId != checkoutId
    {
      guard requiresReapproval else { return nil }
      scopeMismatch = true
    }
    if let run = data["run"] as? [String: Any] {
      guard run["repoId"] as? String == repoId,
        run["requirementId"] as? String == requirementId,
        let returnedCheckoutId = run["checkoutId"] as? String
      else { return nil }
      if returnedCheckoutId != checkoutId {
        guard requiresReapproval else { return nil }
        scopeMismatch = true
      }
    }
    if let grant = data["grant"] as? [String: Any] {
      guard let constraints = grant["constraints"] as? [String: Any],
        let returnedCheckoutId = constraints["checkoutId"] as? String
      else { return nil }
      if returnedCheckoutId != checkoutId {
        guard requiresReapproval else { return nil }
        scopeMismatch = true
      }
    }
    return autopilotStatusDetail(result, scopeMismatch: scopeMismatch)
  }

  nonisolated static func autopilotStatusMap(_ result: [String: Any]) -> [String:
    AutopilotStatusDetail]
  {
    let raw = result["statuses"] as? [String: Any] ?? [:]
    var parsed: [String: AutopilotStatusDetail] = [:]
    for (requirementId, value) in raw {
      guard let dictionary = value as? [String: Any],
        let status = autopilotStatusDetail(dictionary)
      else { continue }
      parsed[requirementId] = status
    }
    return parsed
  }

  var planningRequirementIds: [String] {
    Array(
      Set(
        records.compactMap { item in
          if item.kind == .requirement { return item.recordId }
          return item.requirementId
        })
    ).sorted()
  }

  func markAutopilotOutcomeUnknown(
    projectId: String?, repoId: String, checkoutId: String, requirementId: String
  ) {
    unresolvedAutopilotOutcomes.insert(
      AutopilotOutcomeContext(
        projectId: projectId, repoId: repoId, checkoutId: checkoutId, requirementId: requirementId
      ))
  }

  func resolveAutopilotOutcomeUnknown(
    projectId: String?, repoId: String, checkoutId: String, requirementId: String
  ) {
    unresolvedAutopilotOutcomes.remove(
      AutopilotOutcomeContext(
        projectId: projectId, repoId: repoId, checkoutId: checkoutId, requirementId: requirementId
      ))
  }

  func clearAutopilotOutcomeUnknownMessage(for requirementId: String) {
    if let message = error, message.contains("操作结果未确认"), message.contains(requirementId) {
      error = nil
    }
    if let message = planningAutopilotStatusError,
      message.contains("操作结果未确认"), message.contains(requirementId)
    {
      planningAutopilotStatusError = nil
    }
  }

  func autopilotOutcomeUnknown(for requirementId: String) -> Bool {
    guard let repoId, let checkoutId else { return false }
    return unresolvedAutopilotOutcomes.contains(
      AutopilotOutcomeContext(
        projectId: selectedProjectId, repoId: repoId, checkoutId: checkoutId,
        requirementId: requirementId
      ))
  }

  var unresolvedAutopilotRequirementIds: Set<String> {
    guard let repoId, let checkoutId else { return [] }
    return Set(
      unresolvedAutopilotOutcomes.compactMap { context in
        guard context.projectId == selectedProjectId,
          context.repoId == repoId, context.checkoutId == checkoutId
        else { return nil }
        return context.requirementId
      })
  }

  func refreshPlanningAutopilotStatuses() async {
    await loadPlanningAutopilotStatuses(planningRequirementIds)
  }

  func beginAutopilotRequest() -> Int {
    autopilotRequestGeneration &+= 1
    return autopilotRequestGeneration
  }

  func invalidateAutopilotRequests() {
    autopilotRequestGeneration &+= 1
    autopilotLoading = false
    autopilotControlPending = false
    autopilotStatus = nil
    planningAutopilotStatusError = nil
  }

  func beginAutopilotControlRequest() -> Int? {
    guard !autopilotLoading, !autopilotControlPending else { return nil }
    let generation = beginAutopilotRequest()
    autopilotLoading = true
    autopilotControlPending = true
    return generation
  }

  func finishAutopilotControlRequest(
    _ generation: Int, repoId targetRepoId: String, checkoutId targetCheckoutId: String,
    contextGeneration: Int
  ) {
    guard
      autopilotRequestIsCurrent(
        generation, repoId: targetRepoId, checkoutId: targetCheckoutId,
        contextGeneration: contextGeneration
      )
    else { return }
    autopilotControlPending = false
    autopilotLoading = false
  }

  func autopilotRequestIsCurrent(
    _ generation: Int, repoId targetRepoId: String, checkoutId targetCheckoutId: String,
    contextGeneration: Int
  ) -> Bool {
    Self.autopilotRequestIsCurrent(
      requestRepoId: targetRepoId, currentRepoId: repoId,
      requestCheckoutId: targetCheckoutId, currentCheckoutId: checkoutId,
      requestGeneration: generation, currentGeneration: autopilotRequestGeneration,
      requestContextGeneration: contextGeneration,
      currentContextGeneration: projectContextGeneration
    )
  }

  func loadPlanningAutopilotStatuses(_ requirementIds: [String]) async {
    guard let repoId = projectRepositoryId, let checkoutId else {
      invalidateAutopilotRequests()
      planningAutopilotStatuses = [:]
      planningAutopilotStatusError = nil
      return
    }
    let projectId = selectedProjectId
    guard !requirementIds.isEmpty else {
      invalidateAutopilotRequests()
      planningAutopilotStatuses = [:]
      planningAutopilotStatusError = nil
      return
    }
    guard !autopilotLoading, !autopilotControlPending else { return }
    let requestGeneration = beginAutopilotRequest()
    let contextGeneration = projectContextGeneration
    do {
      let value = try await ForgeBridge.request(
        "read_project_autopilot_statuses",
        [
          "repoId": repoId,
          "checkoutId": checkoutId,
          "requirementIds": requirementIds,
        ])
      guard
        autopilotRequestIsCurrent(
          requestGeneration, repoId: repoId, checkoutId: checkoutId,
          contextGeneration: contextGeneration
        )
      else { return }
      let raw = value["statuses"] as? [String: Any] ?? [:]
      var failed: [(String, String)] = []
      var next: [String: AutopilotStatusDetail] = [:]
      for requirementId in requirementIds {
        guard let dictionary = raw[requirementId] as? [String: Any] else {
          failed.append((requirementId, "未返回执行状态"))
          continue
        }
        let payload = dictionary["data"] as? [String: Any] ?? dictionary
        if let message = payload["error"] as? String, !message.isEmpty {
          failed.append((requirementId, message))
          continue
        }
        if let error = payload["error"] as? [String: Any] {
          let message = error["message"] as? String ?? error["code"] as? String ?? "执行状态读取失败"
          failed.append((requirementId, message))
          continue
        }
        guard
          let status = Self.autopilotStatusReadbackDetail(
            dictionary, repoId: repoId, checkoutId: checkoutId, requirementId: requirementId
          )
        else {
          failed.append((requirementId, "状态缺少有效 Requirement 修订或与当前工作区不匹配"))
          continue
        }
        next[requirementId] = status
        resolveAutopilotOutcomeUnknown(
          projectId: projectId, repoId: repoId, checkoutId: checkoutId, requirementId: requirementId
        )
        clearAutopilotOutcomeUnknownMessage(for: requirementId)
      }
      planningAutopilotStatuses = next
      if let selectedId = selectedRecord,
        let selected = records.first(where: { $0.id == selectedId })
      {
        let requirementId =
          selected.kind == .requirement ? selected.recordId : selected.requirementId
        autopilotStatus = requirementId.flatMap { next[$0] }
      }
      if let first = failed.first {
        let failure =
          failed.count == 1
          ? "\(first.0): \(first.1)"
          : "部分执行态刷新失败（\(failed.count)）· \(first.0): \(first.1)"
        planningAutopilotStatusError = failure
      } else {
        planningAutopilotStatusError = nil
      }
    } catch {
      guard
        autopilotRequestIsCurrent(
          requestGeneration, repoId: repoId, checkoutId: checkoutId,
          contextGeneration: contextGeneration
        )
      else { return }
      planningAutopilotStatuses = [:]
      autopilotStatus = nil
      planningAutopilotStatusError = error.localizedDescription
    }
  }

  func loadAutopilotStatus(_ requirementId: String) async -> Bool {
    guard let repoId, let checkoutId,
      let selectionId = selectedRecord,
      let selected = records.first(where: { $0.id == selectionId }),
      selected.kind == .requirement, selected.recordId == requirementId
    else {
      invalidateAutopilotRequests()
      return false
    }
    guard !autopilotLoading, !autopilotControlPending else { return false }
    let projectId = selectedProjectId
    let requestGeneration = beginAutopilotRequest()
    let contextGeneration = projectContextGeneration
    autopilotLoading = true
    defer {
      if autopilotRequestIsCurrent(
        requestGeneration, repoId: repoId, checkoutId: checkoutId,
        contextGeneration: contextGeneration
      ) {
        autopilotLoading = false
      }
    }
    do {
      let value = try await ForgeBridge.request(
        "autopilot_control",
        [
          "repoId": repoId, "checkoutId": checkoutId,
          "requirementId": requirementId, "operation": "status",
        ])
      guard
        let parsed = Self.autopilotStatusReadbackDetail(
          value, repoId: repoId, checkoutId: checkoutId, requirementId: requirementId
        )
      else { throw NativeWorkspaceReadbackError.invalidAutopilotStatusScope }
      resolveAutopilotOutcomeUnknown(
        projectId: projectId, repoId: repoId, checkoutId: checkoutId, requirementId: requirementId
      )
      clearAutopilotOutcomeUnknownMessage(for: requirementId)
      guard
        autopilotRequestIsCurrent(
          requestGeneration, repoId: repoId, checkoutId: checkoutId,
          contextGeneration: contextGeneration
        ), self.selectedRecord == selectionId
      else { return false }
      autopilotStatus = parsed
      planningAutopilotStatuses[requirementId] = parsed
      planningAutopilotStatusError = nil
      return true
    } catch {
      guard
        autopilotRequestIsCurrent(
          requestGeneration, repoId: repoId, checkoutId: checkoutId,
          contextGeneration: contextGeneration
        ), self.selectedRecord == selectionId
      else { return false }
      autopilotStatus = nil
      planningAutopilotStatuses.removeValue(forKey: requirementId)
      self.error =
        autopilotOutcomeUnknown(for: requirementId)
        ? "操作结果未确认（\(requirementId)）。状态读回仍失败：\(error.localizedDescription)。请勿重复提交。"
        : error.localizedDescription
      return false
    }
  }

  func controlAutopilot(
    requirementId: String,
    operation: String,
    confirmAuthorization: Bool = false,
    expectedRequirementRevision: Int? = nil,
    approvedCheckpointRunId: String? = nil,
    approvedCheckpointPlanId: String? = nil,
    model: String? = nil,
    maxTotalTokens: Int? = nil,
    maxTurns: Int? = nil,
    maxToolCalls: Int? = nil,
    checkpointPlanIds: [String] = []
  ) async -> Bool {
    guard let repoId else {
      error = "请先选择项目。"
      return false
    }
    guard let checkoutId else {
      error = "当前项目没有 checkout。"
      return false
    }
    guard !autopilotOutcomeUnknown(for: requirementId) else {
      error = "操作结果未确认（\(requirementId)）。请先刷新执行状态，不要重复提交。"
      return false
    }
    guard let readback = planningAutopilotStatuses[requirementId],
      let readbackRevision = readback.requirementRevision, readbackRevision > 0
    else {
      error = "执行状态尚未通过当前 Requirement 的有效读回确认（\(requirementId)）。请先刷新执行状态。"
      return false
    }
    guard operation != "authorize" || readbackRevision == expectedRequirementRevision else {
      error = "执行状态与当前 Requirement 修订不一致，请刷新后重新批准。"
      return false
    }
    let projectId = selectedProjectId
    let contextGeneration = projectContextGeneration
    guard let requestGeneration = beginAutopilotControlRequest() else { return false }
    defer {
      finishAutopilotControlRequest(
        requestGeneration, repoId: repoId, checkoutId: checkoutId,
        contextGeneration: contextGeneration
      )
    }
    var args: [String: Any] = [
      "repoId": repoId, "checkoutId": checkoutId,
      "requirementId": requirementId, "operation": operation,
      "confirmAuthorization": confirmAuthorization, "checkpointPlanIds": checkpointPlanIds,
    ]
    if let expectedRequirementRevision {
      args["expectedRequirementRevision"] = expectedRequirementRevision
    }
    if let approvedCheckpointRunId { args["approvedCheckpointRunId"] = approvedCheckpointRunId }
    if let approvedCheckpointPlanId { args["approvedCheckpointPlanId"] = approvedCheckpointPlanId }
    if let model, !model.isEmpty { args["model"] = model }
    if let maxTotalTokens { args["maxTotalTokens"] = maxTotalTokens }
    if let maxTurns { args["maxTurns"] = maxTurns }
    if let maxToolCalls { args["maxToolCalls"] = maxToolCalls }
    do {
      _ = try await ForgeBridge.request("autopilot_control", args)
      do {
        let status = try await ForgeBridge.request(
          "autopilot_control",
          [
            "repoId": repoId, "checkoutId": checkoutId,
            "requirementId": requirementId, "operation": "status",
          ])
        guard
          let parsed = Self.autopilotStatusReadbackDetail(
            status, repoId: repoId, checkoutId: checkoutId, requirementId: requirementId
          )
        else { throw ForgeBridgeError.invalidResponse }
        resolveAutopilotOutcomeUnknown(
          projectId: projectId, repoId: repoId, checkoutId: checkoutId, requirementId: requirementId
        )
        clearAutopilotOutcomeUnknownMessage(for: requirementId)
        guard
          autopilotRequestIsCurrent(
            requestGeneration, repoId: repoId, checkoutId: checkoutId,
            contextGeneration: contextGeneration
          )
        else { return true }
        planningAutopilotStatuses[requirementId] = parsed
        if let selectionId = selectedRecord,
          let selected = records.first(where: { $0.id == selectionId }),
          selected.kind == .requirement, selected.recordId == requirementId
        {
          autopilotStatus = parsed
        }
        planningAutopilotStatusError = nil
        error = nil
      } catch {
        markAutopilotOutcomeUnknown(
          projectId: projectId, repoId: repoId, checkoutId: checkoutId, requirementId: requirementId
        )
        planningAutopilotStatuses.removeValue(forKey: requirementId)
        guard
          autopilotRequestIsCurrent(
            requestGeneration, repoId: repoId, checkoutId: checkoutId,
            contextGeneration: contextGeneration
          )
        else { return false }
        self.error =
          "操作结果未确认（\(requirementId)）。操作可能已提交，但执行状态未能通过有效读回确认：\(error.localizedDescription)。请刷新执行状态，不要重复提交。"
        return false
      }
      return true
    } catch {
      let message = error.localizedDescription
      if message.contains("OUTCOME_UNKNOWN") || message.contains("DELIVERY_UNKNOWN") {
        markAutopilotOutcomeUnknown(
          projectId: projectId, repoId: repoId, checkoutId: checkoutId, requirementId: requirementId
        )
        planningAutopilotStatuses.removeValue(forKey: requirementId)
        if autopilotRequestIsCurrent(
          requestGeneration, repoId: repoId, checkoutId: checkoutId,
          contextGeneration: contextGeneration
        ) {
          self.error = "操作结果未确认（\(requirementId)）。操作提交结果不确定；请刷新执行状态，不要重复提交。"
        }
      } else {
        guard
          autopilotRequestIsCurrent(
            requestGeneration, repoId: repoId, checkoutId: checkoutId,
            contextGeneration: contextGeneration
          )
        else { return false }
        self.error = message
      }
      return false
    }
  }

}
