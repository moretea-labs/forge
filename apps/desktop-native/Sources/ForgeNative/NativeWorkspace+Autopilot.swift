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
      origin: value["origin"] as? String,
      triageStage: value["triageStage"] as? String,
      journeyTag: value["journeyTag"] as? String,
      verificationState: value["verificationState"] as? String,
      deferredUntil: value["deferredUntil"] as? String,
      deferReason: value["deferReason"] as? String,
      assignee: value["assignee"] as? String,
      dependencyRequirementIds: value["dependsOnRequirementIds"] as? [String]
        ?? dependencies.map(\.requirementId),
      dependencyRequirements: dependencies,
      blockingDependencyIds: value["blockingDependencyIds"] as? [String] ?? [],
      dependentRequirements: dependents,
      dependentRequirementsTruncated: data["dependentRequirementsTruncated"] as? Bool,
      dependentRequirementCount: data["dependentRequirementCount"] as? Int,
      archivedAt: value["archivedAt"] as? String,
      archivedReason: value["archivedReason"] as? String,
      specRevision: value["specRevision"] as? Int,
      reconcileRequired: value["reconcileRequired"] as? Bool ?? false,
      reconcileSourceRequirementId: value["reconcileSourceRequirementId"] as? String,
      reconcileSourceSpecRevision: value["reconcileSourceSpecRevision"] as? Int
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
      providerBlocker: data["providerBlocker"] as? String,
      recentToolNames: run?["recentToolNames"] as? [String] ?? []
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

  nonisolated static func prioritizedPlanningRequirementIds(records: [ForgeRecord]) -> [String] {
    let terminalStates: Set<String> = [
      "completed", "done", "closed", "cancelled", "canceled", "archived", "accepted", "verified", "released",
    ]
    var openIds = Set<String>()
    var terminalIds = Set<String>()
    for item in records {
      let reqId = item.kind == .requirement ? item.recordId : item.requirementId
      guard let rawId = reqId?.trimmingCharacters(in: .whitespacesAndNewlines), !rawId.isEmpty else {
        continue
      }
      let isArchived = !(item.archivedAt?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
      let taskState = (item.taskStatus ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      let state = item.state.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      if isArchived || terminalStates.contains(taskState) || terminalStates.contains(state) {
        terminalIds.insert(rawId)
      } else {
        openIds.insert(rawId)
      }
    }
    terminalIds.subtract(openIds)
    return openIds.sorted() + terminalIds.sorted()
  }

  var planningRequirementIds: [String] {
    Self.prioritizedPlanningRequirementIds(records: records)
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
    if let message = error, message.contains(L10n.t("workspace.autopilot.resultUnconfirmed")), message.contains(requirementId) {
      error = nil
    }
    if let message = planningAutopilotStatusError,
      message.contains(L10n.t("workspace.autopilot.resultUnconfirmed")), message.contains(requirementId)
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
      error = L10n.t("workspace.autopilot.selectProjectFirst")
      return false
    }
    guard let checkoutId else {
      error = L10n.t("workspace.autopilot.noCheckout")
      return false
    }
    guard !autopilotOutcomeUnknown(for: requirementId) else {
      error = L10n.t("workspace.autopilot.refreshBeforeResubmit", "\(requirementId)")
      return false
    }
    guard let readback = planningAutopilotStatuses[requirementId],
      let readbackRevision = readback.requirementRevision, readbackRevision > 0
    else {
      error = L10n.t("workspace.autopilot.readbackUnconfirmed", "\(requirementId)")
      return false
    }
    guard operation != "authorize" || readbackRevision == expectedRequirementRevision else {
      error = L10n.t("workspace.autopilot.revisionMismatch")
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
        self.error = L10n.t(
          "workspace.autopilot.resultUnconfirmedWithReason",
          "\(requirementId)",
          ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
        )
        return false
      }
      return true
    } catch {
      let resolved = Self.autopilotActionError(
        error.localizedDescription,
        requirementId: requirementId
      )
      if resolved.outcomeUnknown {
        markAutopilotOutcomeUnknown(
          projectId: projectId, repoId: repoId, checkoutId: checkoutId, requirementId: requirementId
        )
        planningAutopilotStatuses.removeValue(forKey: requirementId)
        if autopilotRequestIsCurrent(
          requestGeneration, repoId: repoId, checkoutId: checkoutId,
          contextGeneration: contextGeneration
        ) {
          self.error = resolved.message
        }
      } else {
        guard
          autopilotRequestIsCurrent(
            requestGeneration, repoId: repoId, checkoutId: checkoutId,
            contextGeneration: contextGeneration
          )
        else { return false }
        self.error = resolved.message
      }
      return false
    }
  }

  nonisolated static func autopilotActionError(
    _ raw: String,
    requirementId: String,
    language: ForgeAppLanguage = L10n.currentLanguage
  ) -> (message: String, outcomeUnknown: Bool) {
    if raw.contains("OUTCOME_UNKNOWN") || raw.contains("DELIVERY_UNKNOWN") {
      return (L10n.t("workspace.autopilot.submissionUncertain", language: language, "\(requirementId)"), true)
    }
    let notice = ForgeBridgeErrorLocalizer.contextualNotice(
      raw,
      fallbackKey: "bridge.error.generic",
      language: language
    )
    return (notice.message, false)
  }

  struct AutopilotPolicyOverride: Equatable {
    var model: String?
    var maxTotalTokens: Int?
    var maxTurns: Int?
    var maxToolCalls: Int?
    var checkpointPlanIds: [String] = []
  }

  /// Unified closed-loop Autopilot action dispatcher used by Tasks & Detail views.
  /// Automatically fetches status readback if absent, handles 1-click `authorize_and_start`,
  /// and passes checkpoint metadata when accepting checkpoints.
  func executeAutopilotAction(
    requirementId: String,
    operation: String,
    policyOverride: AutopilotPolicyOverride? = nil
  ) async -> Bool {
    guard let repoId, let checkoutId else {
      error = repoId == nil
        ? L10n.t("workspace.autopilot.selectProjectFirst")
        : L10n.t("workspace.autopilot.noCheckout")
      return false
    }
    if planningAutopilotStatuses[requirementId]?.requirementRevision == nil {
      if let raw = try? await ForgeBridge.request(
        "autopilot_control",
        [
          "repoId": repoId, "checkoutId": checkoutId,
          "requirementId": requirementId, "operation": "status",
        ]
      ),
        let parsed = Self.autopilotStatusReadbackDetail(
          raw, repoId: repoId, checkoutId: checkoutId, requirementId: requirementId
        )
      {
        planningAutopilotStatuses[requirementId] = parsed
      }
    }
    guard let current = planningAutopilotStatuses[requirementId] else {
      error = L10n.t("workspace.autopilot.readbackUnconfirmed", "\(requirementId)")
      return false
    }
    let effectiveOverride = policyOverride
      ?? ProjectAutopilotPolicyStore.shared.effectiveOverride(for: selectedProjectId ?? repoId)
    let resolvedModel: String? = {
      if let overrideModel = effectiveOverride?.model?.trimmingCharacters(in: .whitespacesAndNewlines),
        !overrideModel.isEmpty
      {
        return overrideModel
      }
      return current.model
    }()
    let resolvedCheckpoints = effectiveOverride?.checkpointPlanIds ?? current.checkpointPlanIds

    if operation == "authorize_with_policy" {
      return await controlAutopilot(
        requirementId: requirementId,
        operation: "authorize",
        confirmAuthorization: true,
        expectedRequirementRevision: current.requirementRevision,
        model: resolvedModel,
        maxTotalTokens: effectiveOverride?.maxTotalTokens,
        maxTurns: effectiveOverride?.maxTurns,
        maxToolCalls: effectiveOverride?.maxToolCalls,
        checkpointPlanIds: resolvedCheckpoints
      )
    }
    if operation == "authorize_and_start" || operation == "authorize_and_start_long" {
      let isLongRun = operation == "authorize_and_start_long"
      let authorized = await controlAutopilot(
        requirementId: requirementId,
        operation: "authorize",
        confirmAuthorization: true,
        expectedRequirementRevision: current.requirementRevision,
        model: resolvedModel,
        maxTotalTokens: effectiveOverride?.maxTotalTokens
          ?? (isLongRun ? AutopilotStatusDetail.LongRunPreset.maxTotalTokens : nil),
        maxTurns: effectiveOverride?.maxTurns
          ?? (isLongRun ? AutopilotStatusDetail.LongRunPreset.maxTurns : nil),
        maxToolCalls: effectiveOverride?.maxToolCalls
          ?? (isLongRun ? AutopilotStatusDetail.LongRunPreset.maxToolCalls : nil),
        checkpointPlanIds: resolvedCheckpoints
      )
      guard authorized else { return false }
      return await controlAutopilot(
        requirementId: requirementId,
        operation: "start",
        model: resolvedModel ?? planningAutopilotStatuses[requirementId]?.model
      )
    }
    if operation == "renew_budget" {
      let budget = current.renewedBudget
      let authorized = await controlAutopilot(
        requirementId: requirementId,
        operation: "authorize",
        confirmAuthorization: true,
        expectedRequirementRevision: current.requirementRevision,
        model: resolvedModel,
        maxTotalTokens: policyOverride?.maxTotalTokens ?? budget.maxTotalTokens,
        maxTurns: policyOverride?.maxTurns ?? budget.maxTurns,
        maxToolCalls: policyOverride?.maxToolCalls ?? budget.maxToolCalls,
        checkpointPlanIds: resolvedCheckpoints
      )
      guard authorized else { return false }
      return await controlAutopilot(
        requirementId: requirementId,
        operation: "resume",
        model: resolvedModel ?? planningAutopilotStatuses[requirementId]?.model
      )
    }
    if operation == "accept_checkpoint" {
      return await controlAutopilot(
        requirementId: requirementId,
        operation: "accept_checkpoint",
        approvedCheckpointRunId: current.runId,
        approvedCheckpointPlanId: current.checkpointPlanId
      )
    }
    return await controlAutopilot(
      requirementId: requirementId,
      operation: operation,
      confirmAuthorization: operation == "authorize",
      expectedRequirementRevision: operation == "authorize" ? current.requirementRevision : nil
    )
  }

}
