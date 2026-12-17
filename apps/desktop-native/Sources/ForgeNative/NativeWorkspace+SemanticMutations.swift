import Foundation

extension NativeWorkspace {
  func createPlan(
    objective: String, requirementId: String?, parentPlanId: String?,
    expectedRequirementRevision: Int? = nil
  ) async -> String? {
    guard let projectId = requireWritableSemanticProjectId() else { return nil }
    let targetRepoId = projectRepositoryId
    let targetPage = page
    let targetCheckoutId = checkoutId
    let targetRecordId = selectedRecord
    let targetContextGeneration = projectContextGeneration
    let targetPlanningPageRequestGeneration = planningPageRequestGeneration
    let cleanObjective = objective.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanObjective.isEmpty else {
      error = "Plan 目标不能为空。"
      return nil
    }
    if let expectedRequirementRevision,
      expectedRequirementRevision < 1 || requirementId?.isEmpty != false
    {
      error = "创建 Plan 前必须绑定有效的父 Requirement 版本。"
      return nil
    }
    let id = Self.semanticRecordId(prefix: "PLAN")
    var arguments: [String: Any] = [
      "projectId": projectId, "planId": id, "objective": cleanObjective,
    ]
    if let targetRepoId { arguments["repoId"] = targetRepoId }
    if let requirementId, !requirementId.isEmpty { arguments["requirementId"] = requirementId }
    if let parentPlanId, !parentPlanId.isEmpty { arguments["parentPlanId"] = parentPlanId }
    if let expectedRequirementRevision {
      arguments["expectedRequirementRevision"] = expectedRequirementRevision
    }
    do {
      _ = try await ForgeBridge.request("create_plan", arguments)
      guard self.selectedProjectId == projectId, self.projectRepositoryId == targetRepoId,
        self.checkoutId == targetCheckoutId,
        Self.semanticRecordCreationNavigationIsCurrent(
          targetPage: targetPage, currentPage: page,
          targetRecordId: targetRecordId, currentRecordId: selectedRecord,
          targetContextGeneration: targetContextGeneration,
          currentContextGeneration: projectContextGeneration,
          targetPlanningPageRequestGeneration: targetPlanningPageRequestGeneration,
          currentPlanningPageRequestGeneration: planningPageRequestGeneration
        )
      else { return id }
      page = .requirement
      await loadPage()
      guard self.selectedProjectId == projectId, self.projectRepositoryId == targetRepoId,
        self.checkoutId == targetCheckoutId, self.page == .requirement,
        self.projectContextGeneration == targetContextGeneration
      else { return id }
      guard let record = records.first(where: { $0.kind == .plan && $0.recordId == id }) else {
        self.error = "Plan 已创建并收到确认，但项目计划列表尚未回读该记录。请刷新核对，不要重复创建。"
        return id
      }
      await openRecord(record.id)
      return id
    } catch {
      self.error = error.localizedDescription
      return nil
    }
  }

  func reviseRequirement(
    id: String, expectedRevision: Int,
    title: String, outcome: String, acceptanceCriteria: [String],
    taskStatus: String? = nil, priority: String? = nil, assignee: String? = nil,
    dependencyRequirementIds: [String]? = nil, remainingWork: [String]? = nil
  ) async -> Bool {
    guard let projectId = requireWritableSemanticProjectId() else { return false }
    guard expectedRevision > 0 else {
      error = "无法确认当前 Requirement 的版本，请刷新后重试。"
      return false
    }
    let targetRepoId = projectRepositoryId
    let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanOutcome = outcome.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanTitle.isEmpty, !cleanOutcome.isEmpty else {
      error = "Requirement 名称和目标不能为空。"
      return false
    }
    do {
      var arguments: [String: Any] = [
        "projectId": projectId, "requirementId": id, "expectedRevision": expectedRevision,
        "title": cleanTitle, "outcome": cleanOutcome,
        "acceptanceCriteria": acceptanceCriteria.map {
          $0.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        .filter { !$0.isEmpty },
      ]
      if let targetRepoId { arguments["repoId"] = targetRepoId }
      if let taskStatus { arguments["taskStatus"] = taskStatus }
      if let priority { arguments["priority"] = priority }
      if let assignee { arguments["assignee"] = assignee }
      if let dependencyRequirementIds {
        arguments["dependencyRequirementIds"] = dependencyRequirementIds
      }
      if let remainingWork { arguments["remainingWork"] = remainingWork }
      let receipt = try await ForgeBridge.request("revise_requirement", arguments)
      guard let changed = receipt["requirement"] as? [String: Any],
        changed["requirementId"] as? String == id,
        changed["revision"] as? Int == expectedRevision + 1
      else {
        throw ForgeBridgeError.invalidResponse
      }
      guard self.selectedProjectId == projectId, self.projectRepositoryId == targetRepoId else {
        return false
      }
      return await refreshSemanticRecordAfterMutation(
        kind: .requirement, recordId: id, projectId: projectId, repoId: targetRepoId,
        expectedRevision: expectedRevision + 1
      )
    } catch {
      self.error = "修改未确认：\(error.localizedDescription)。请刷新修订版本后核对。"
      return false
    }
  }

  func transitionRequirement(
    id: String, expectedRevision: Int, title: String, outcome: String,
    acceptanceCriteria: [String], state: String, acceptedEvidenceRefs: [String]?,
    remainingWork: [String]? = nil
  ) async -> Bool {
    guard let projectId = requireWritableSemanticProjectId() else { return false }
    guard expectedRevision > 0 else {
      error = "无法确认 Requirement 当前修订版本。"
      return false
    }
    let targetRepoId = projectRepositoryId
    guard state == "open" || state == "completed" || state == "cancelled" else {
      error = "不支持的 Requirement 状态。"
      return false
    }
    let references = acceptedEvidenceRefs?.map {
      $0.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    .filter { !$0.isEmpty }
    if state == "completed" && (references?.isEmpty != false) {
      error = "完成 Requirement 前必须提供可核查的验收证据。"
      return false
    }
    let cleanRemainingWork = remainingWork?.map {
      $0.trimmingCharacters(in: .whitespacesAndNewlines)
    }.filter { !$0.isEmpty }
    if state == "completed" && cleanRemainingWork?.isEmpty != true {
      error = "完成 Requirement 前必须先清空剩余工作。"
      return false
    }
    var args: [String: Any] = [
      "projectId": projectId, "requirementId": id,
      "expectedRevision": expectedRevision, "title": title,
      "outcome": outcome, "acceptanceCriteria": acceptanceCriteria, "state": state,
    ]
    if let targetRepoId { args["repoId"] = targetRepoId }
    if let references { args["acceptedEvidenceRefs"] = references }
    if let cleanRemainingWork { args["remainingWork"] = cleanRemainingWork }
    do {
      let receipt = try await ForgeBridge.request("revise_requirement", args)
      guard let changed = receipt["requirement"] as? [String: Any],
        changed["requirementId"] as? String == id,
        changed["revision"] as? Int == expectedRevision + 1,
        changed["state"] as? String == state
      else {
        throw ForgeBridgeError.invalidResponse
      }
      guard self.selectedProjectId == projectId, self.projectRepositoryId == targetRepoId else {
        return false
      }
      return await refreshSemanticRecordAfterMutation(
        kind: .requirement, recordId: id, projectId: projectId, repoId: targetRepoId,
        expectedRevision: expectedRevision + 1, expectedState: state
      )
    } catch {
      self.error = "状态更新未确认：\(error.localizedDescription)。请刷新后核对证据与版本。"
      return false
    }
  }

  func revisePlan(id: String, expectedRevision: Int, objective: String) async -> Bool {
    guard let projectId = requireWritableSemanticProjectId() else { return false }
    guard expectedRevision > 0 else {
      error = "无法确认当前 Plan 的版本，请刷新后重试。"
      return false
    }
    let targetRepoId = projectRepositoryId
    let goal = objective.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !goal.isEmpty else {
      error = "Plan 目标不能为空。"
      return false
    }
    do {
      var arguments: [String: Any] = [
        "projectId": projectId, "planId": id,
        "expectedRevision": expectedRevision, "objective": goal,
      ]
      if let targetRepoId { arguments["repoId"] = targetRepoId }
      let receipt = try await ForgeBridge.request("revise_plan", arguments)
      guard let changed = receipt["plan"] as? [String: Any],
        changed["planId"] as? String == id,
        changed["revision"] as? Int == expectedRevision + 1
      else {
        throw ForgeBridgeError.invalidResponse
      }
      guard self.selectedProjectId == projectId, self.projectRepositoryId == targetRepoId else {
        return false
      }
      return await refreshSemanticRecordAfterMutation(
        kind: .plan, recordId: id, projectId: projectId, repoId: targetRepoId,
        expectedRevision: expectedRevision + 1
      )
    } catch {
      self.error = "修改未确认：\(error.localizedDescription)。请刷新修订版本后核对。"
      return false
    }
  }
}
