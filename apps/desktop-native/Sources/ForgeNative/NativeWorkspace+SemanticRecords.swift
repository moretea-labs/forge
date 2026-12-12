import Combine
import ForgeExtensionHost
import Foundation
import SwiftUI

@MainActor
extension NativeWorkspace {
  nonisolated static func planDetail(_ result: [String: Any]) -> PlanRecordDetail? {
    let data = result["data"] as? [String: Any] ?? result
    guard let value = data["plan"] as? [String: Any],
      let id = value["planId"] as? String
    else { return nil }
    let items = (value["items"] as? [[String: Any]] ?? []).compactMap { item -> PlanRecordItem? in
      guard let itemId = item["id"] as? String else { return nil }
      return PlanRecordItem(id: itemId, objective: item["objective"] as? String ?? itemId)
    }
    return PlanRecordDetail(
      planId: id,
      revision: value["revision"] as? Int ?? 0,
      requirementId: value["requirementId"] as? String,
      parentPlanId: value["parentPlanId"] as? String,
      requirementBasisRevision: value["requirementBasisRevision"] as? Int,
      sourceBasisRevision: value["sourceBasisRevision"] as? String,
      goal: value["goal"] as? String ?? id,
      items: items,
      resolvedDecisions: value["resolvedDecisions"] as? [String] ?? [],
      nonGoals: value["nonGoals"] as? [String] ?? []
    )
  }

  nonisolated static func semanticRecordReadbackConfirmed(
    record: ForgeRecord?, detail: SemanticRecordDetail?,
    kind: SemanticRecordKind, id: String, revision: Int, state: String? = nil
  ) -> Bool {
    guard let record, record.recordId == id, record.kind.rawValue == kind.rawValue else {
      return false
    }
    switch detail {
    case .some(.requirement(let value)) where kind.rawValue == "requirement":
      return value.requirementId == id && value.revision == revision
        && record.title == value.title && record.state == value.state
        && record.taskStatus == value.taskStatus && record.priority == value.priority
        && record.assignee == value.assignee && (state == nil || state == value.state)
    case .some(.plan(let value)) where kind.rawValue == "plan":
      return value.planId == id && value.revision == revision
        && record.title == value.goal && record.requirementId == value.requirementId
        && record.parentPlanId == value.parentPlanId && state == nil
    default: return false
    }
  }

  func openRecord(_ selectionId: String) async {
    guard let projectId = selectedProjectId,
      let record = records.first(where: { $0.id == selectionId })
    else { return }
    clearProjectDetailReturnContext()
    let targetRepoId = projectRepositoryId
    let targetCheckoutId = checkoutId
    invalidateAutopilotRequests()
    selectedRecord = selectionId
    recordDetail = nil
    do {
      switch record.kind {
      case .plan:
        var arguments: [String: Any] = ["projectId": projectId, "planId": record.recordId]
        if let targetRepoId { arguments["repoId"] = targetRepoId }
        let result = try await ForgeBridge.request("read_plan_detail", arguments)
        guard self.selectedProjectId == projectId, self.projectRepositoryId == targetRepoId,
          self.checkoutId == targetCheckoutId, self.selectedRecord == selectionId
        else { return }
        guard let parsed = Self.planDetail(result) else { throw ForgeBridgeError.invalidResponse }
        recordDetail = .plan(parsed)
      case .requirement:
        var arguments: [String: Any] = ["projectId": projectId, "requirementId": record.recordId]
        if let targetRepoId { arguments["repoId"] = targetRepoId }
        let result = try await ForgeBridge.request("read_requirement_detail", arguments)
        guard self.selectedProjectId == projectId, self.projectRepositoryId == targetRepoId,
          self.checkoutId == targetCheckoutId, self.selectedRecord == selectionId
        else { return }
        guard let parsed = Self.requirementDetail(result) else {
          throw ForgeBridgeError.invalidResponse
        }
        recordDetail = .requirement(parsed)
        if targetRepoId != nil, targetCheckoutId != nil {
          let statusLoaded = await loadAutopilotStatus(record.recordId)
          guard self.selectedProjectId == projectId, self.projectRepositoryId == targetRepoId,
            self.checkoutId == targetCheckoutId, self.selectedRecord == selectionId
          else { return }
          guard statusLoaded else { return }
        }
      }
      error = nil
    } catch {
      guard self.selectedProjectId == projectId, self.projectRepositoryId == targetRepoId,
        self.checkoutId == targetCheckoutId, self.selectedRecord == selectionId
      else { return }
      self.error = error.localizedDescription
    }
  }

  nonisolated static func semanticRecordRefreshPageIsCurrent(
    _ targetPage: NativePage, currentPage: NativePage
  ) -> Bool {
    (targetPage == .requirement || targetPage == .plan) && currentPage == targetPage
  }

  nonisolated static func semanticRecordMutationShouldCloseEditor(
    contextStillCurrent: Bool, readbackConfirmed: Bool
  ) -> Bool {
    !contextStillCurrent || readbackConfirmed
  }

  func refreshSemanticRecordAfterMutation(
    kind: SemanticRecordKind, recordId: String, projectId: String, repoId: String?,
    expectedRevision: Int, expectedState: String? = nil
  ) async -> Bool {
    let targetPage = page
    let targetCheckoutId = checkoutId
    guard Self.semanticRecordRefreshPageIsCurrent(targetPage, currentPage: page),
      selectedProjectId == projectId, projectRepositoryId == repoId
    else { return true }
    await loadPage()
    guard Self.semanticRecordRefreshPageIsCurrent(targetPage, currentPage: page),
      selectedProjectId == projectId, projectRepositoryId == repoId,
      checkoutId == targetCheckoutId
    else { return true }
    let label = kind.rawValue == "requirement" ? "任务" : "计划"
    guard
      let record = records.first(where: {
        $0.recordId == recordId && $0.kind.rawValue == kind.rawValue
      })
    else {
      error = "\(label)写入已确认，但项目\(label)列表尚未读回。请刷新核对，不要重复提交。"
      return false
    }
    await openRecord(record.id)
    let contextStillCurrent =
      Self.semanticRecordRefreshPageIsCurrent(targetPage, currentPage: page)
      && selectedProjectId == projectId && projectRepositoryId == repoId
      && checkoutId == targetCheckoutId && selectedRecord == record.id
    let readbackConfirmed =
      contextStillCurrent
      && Self.semanticRecordReadbackConfirmed(
        record: record, detail: recordDetail, kind: kind, id: recordId,
        revision: expectedRevision, state: expectedState
      )
    guard
      Self.semanticRecordMutationShouldCloseEditor(
        contextStillCurrent: contextStillCurrent, readbackConfirmed: readbackConfirmed
      )
    else {
      error = "\(label)写入已确认，但列表或详情尚未同步到新修订版本。请刷新核对，不要重复提交。"
      return false
    }
    return true
  }

  nonisolated static func projectNavigationContextChanged(
    currentProjectId: String?, currentRepoId: String?, targetProjectId: String,
    targetRepoId: String?
  ) -> Bool {
    currentProjectId != targetProjectId || currentRepoId != targetRepoId
  }

  nonisolated static func shouldPushNavigationOrigin(
    currentPage: NativePage, targetPage: NativePage, contextChanged: Bool,
    preserveSource: Bool = false
  ) -> Bool {
    preserveSource || currentPage != targetPage || contextChanged
  }

  func openProjectTasks(projectId: String, repositoryId: String? = nil) async {
    clearProjectDetailReturnContext()
    guard !busy else {
      error = "请先停止正在运行的会话，再切换项目。"
      return
    }
    guard let project = semanticProjects.first(where: { $0.projectId == projectId }),
      Self.projectDetailRequirementScopeIsValid(project: project, repositoryId: repositoryId)
    else {
      error = "项目或仓库范围已失效，请刷新项目详情后重试。"
      return
    }
    let contextChanged = Self.projectNavigationContextChanged(
      currentProjectId: selectedProjectId, currentRepoId: repoId,
      targetProjectId: projectId, targetRepoId: repositoryId
    )
    if zenRefinementActive && contextChanged {
      _ = rejectConversationMutationDuringZenRefinement()
      return
    }
    let alreadyInTargetScope = !contextChanged
    if Self.shouldPushNavigationOrigin(
      currentPage: page, targetPage: .requirement, contextChanged: contextChanged
    ) {
      pushNavigationOrigin()
    }
    if page != .requirement {
      page = .requirement
      error = nil
    }
    await selectSemanticProject(
      projectId, repositoryId: repositoryId, projectScope: repositoryId == nil
    )
    guard selectedProjectId == projectId, projectRepositoryId == repositoryId else { return }
    if alreadyInTargetScope && !busy { await loadPage() }
  }

  func openProjectRequirement(
    projectId: String, repositoryId: String?, requirementId: String, preserveSource: Bool = false
  ) async -> String? {
    let contextChanged = Self.projectNavigationContextChanged(
      currentProjectId: selectedProjectId, currentRepoId: repoId,
      targetProjectId: projectId, targetRepoId: repositoryId
    )
    if zenRefinementActive && contextChanged {
      _ = rejectConversationMutationDuringZenRefinement()
      return error ?? "自动精化进行中，请先按 Esc 停止后再切换项目。"
    }
    clearProjectDetailReturnContext()
    let sourceEntry = currentNavigationEntry
    guard let project = semanticProjects.first(where: { $0.projectId == projectId }),
      Self.projectDetailRequirementScopeIsValid(project: project, repositoryId: repositoryId)
    else {
      return "该任务不属于所选活动项目，或项目已归档。请刷新项目详情后重试。"
    }
    let pushedOrigin = Self.shouldPushNavigationOrigin(
      currentPage: page, targetPage: .requirement, contextChanged: contextChanged,
      preserveSource: preserveSource
    )
    if pushedOrigin {
      pushNavigationOrigin(force: preserveSource)
    }
    func fail(_ message: String) -> String {
      if pushedOrigin { goBack() }
      return message
    }
    if page != .requirement {
      page = .requirement
      error = nil
    }
    await selectSemanticProject(
      projectId, repositoryId: repositoryId, projectScope: repositoryId == nil)
    guard selectedProjectId == projectId, projectRepositoryId == repositoryId else {
      return fail("项目或仓库范围切换未完成，请刷新项目详情后重试。")
    }
    if !contextChanged
      && !records.contains(where: { $0.kind == .requirement && $0.recordId == requirementId })
    {
      await loadPage()
    }
    guard selectedProjectId == projectId, projectRepositoryId == repositoryId else {
      return fail("项目范围在读取期间发生变化，请刷新项目详情后重试。")
    }
    guard
      let record = records.first(where: { $0.kind == .requirement && $0.recordId == requirementId })
    else {
      return fail("当前项目范围内暂时找不到该任务。请刷新项目详情后重试。")
    }
    await openRecord(record.id)
    guard selectedProjectId == projectId, projectRepositoryId == repositoryId,
      selectedRecord == record.id,
      case .requirement(let detail) = recordDetail, detail.requirementId == requirementId
    else {
      return fail(error ?? "任务详情尚未成功读取。请保留项目详情并重试。")
    }
    if preserveSource {
      projectDetailReturnContext = NativeProjectDetailReturnContext(
        projectId: projectId, repositoryId: repositoryId,
        requirementId: requirementId, sourceEntry: sourceEntry
      )
    }
    return nil
  }

  func openRequirement(_ id: String) async {
    if page != .requirement {
      pushNavigationOrigin()
      page = .requirement
      error = nil
    }
    await loadPage()
    guard let record = records.first(where: { $0.kind == .requirement && $0.recordId == id }) else {
      return
    }
    await openRecord(record.id)
  }

  func openPlan(_ id: String) async {
    if page != .requirement {
      pushNavigationOrigin()
      page = .requirement
      error = nil
    }
    await loadPage()
    guard let record = records.first(where: { $0.kind == .plan && $0.recordId == id }) else {
      return
    }
    await openRecord(record.id)
  }

  nonisolated static func semanticRecordId(prefix: String, uuid: UUID = UUID()) -> String {
    let compact = uuid.uuidString.replacingOccurrences(of: "-", with: "").lowercased()
    return "\(prefix)-\(compact.prefix(12))"
  }

  nonisolated static func writableSemanticProjectId(
    selectedProjectId: String?, projects: [ForgeSemanticProject]
  ) -> String? {
    guard let selectedProjectId,
      projects.contains(where: { $0.projectId == selectedProjectId && $0.status == "active" })
    else {
      return nil
    }
    return selectedProjectId
  }

  func requireWritableSemanticProjectId() -> String? {
    if let projectId = Self.writableSemanticProjectId(
      selectedProjectId: selectedProjectId, projects: semanticProjects
    ) {
      return projectId
    }
    if selectedProjectId == nil {
      error = "请先选择项目。"
    } else if semanticProject == nil {
      error = "项目状态尚未确认，请刷新项目列表后重试。"
    } else {
      error = "当前项目已归档，不能修改任务。请先恢复项目或切换到活动项目。"
    }
    return nil
  }

  nonisolated static func semanticRecordCreationNavigationIsCurrent(
    targetPage: NativePage, currentPage: NativePage,
    targetRecordId: String?, currentRecordId: String?,
    targetContextGeneration: Int, currentContextGeneration: Int,
    targetPlanningPageRequestGeneration: Int, currentPlanningPageRequestGeneration: Int
  ) -> Bool {
    (targetPage == .requirement || targetPage == .plan)
      && targetPage == currentPage && targetRecordId == currentRecordId
      && targetContextGeneration == currentContextGeneration
      && targetPlanningPageRequestGeneration == currentPlanningPageRequestGeneration
  }

  nonisolated static func requirementCreationHierarchy(
    project: ForgeSemanticProject, parentRequirementId: String?, createProjectRoot: Bool?
  ) -> [String: Any]? {
    guard project.status == "active" else { return nil }
    let parent = parentRequirementId?.trimmingCharacters(in: .whitespacesAndNewlines)
    if let parent, parent.isEmpty || parent.utf16.count > 160 { return nil }
    if let root = project.rootRequirementId {
      guard !root.isEmpty, createProjectRoot != true else { return nil }
      return [
        "parentRequirementId": parent ?? root,
        "expectedRootRequirementId": root,
        "isProjectRoot": false,
      ]
    }
    guard createProjectRoot != false, parent == nil else { return nil }
    return ["isProjectRoot": true]
  }

  func createRequirement(
    title: String, outcome: String, acceptanceCriteria: [String],
    taskStatus: String? = nil, priority: String? = nil, assignee: String? = nil,
    dependencyRequirementIds: [String] = [], parentRequirementId: String? = nil,
    createProjectRoot: Bool? = nil
  ) async -> String? {
    guard let projectId = requireWritableSemanticProjectId() else { return nil }
    let targetRepoId = projectRepositoryId
    let targetPage = page
    let targetCheckoutId = checkoutId
    let targetRecordId = selectedRecord
    let targetContextGeneration = projectContextGeneration
    let targetPlanningPageRequestGeneration = planningPageRequestGeneration
    let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanOutcome = outcome.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanTitle.isEmpty, !cleanOutcome.isEmpty else {
      error = "Requirement 标题和目标不能为空。"
      return nil
    }
    let id = Self.semanticRecordId(prefix: "REQ")
    do {
      // Read canonical hierarchy immediately before mutation. The store owns
      // the atomic root CAS; a stale Client must not silently create a sibling.
      let fresh = try Self.decodeSemanticProject(
        await ForgeBridge.request(
          "project_get", ["projectId": projectId, "detailLevel": "summary"]
        ))
      guard self.selectedProjectId == projectId, self.projectRepositoryId == targetRepoId,
        self.projectContextGeneration == targetContextGeneration,
        self.checkoutId == targetCheckoutId
      else { return nil }
      guard fresh.projectId == projectId,
        Self.projectDetailRequirementScopeIsValid(project: fresh, repositoryId: targetRepoId),
        let hierarchy = Self.requirementCreationHierarchy(
          project: fresh, parentRequirementId: parentRequirementId,
          createProjectRoot: createProjectRoot
        )
      else {
        error = "项目根任务或上级任务状态已变化，请刷新项目后重试。"
        _ = await refreshSemanticProjects()
        return nil
      }
      var arguments: [String: Any] = [
        "projectId": projectId, "requirementId": id, "title": cleanTitle, "outcome": cleanOutcome,
        "acceptanceCriteria": acceptanceCriteria.map {
          $0.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        .filter { !$0.isEmpty },
      ]
      if let targetRepoId { arguments["repoId"] = targetRepoId }
      if let taskStatus { arguments["taskStatus"] = taskStatus }
      if let priority { arguments["priority"] = priority }
      if let assignee { arguments["assignee"] = assignee }
      if !dependencyRequirementIds.isEmpty {
        arguments["dependencyRequirementIds"] = dependencyRequirementIds
      }
      for (key, value) in hierarchy { arguments[key] = value }
      _ = try await ForgeBridge.request("create_requirement", arguments)
      // Root binding increments the Project revision; refresh the canonical
      // project list rather than caching a second hierarchy authority.
      if hierarchy["isProjectRoot"] as? Bool == true {
        _ = await refreshSemanticProjects()
      }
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
      guard let record = records.first(where: { $0.kind == .requirement && $0.recordId == id })
      else {
        self.error = "Requirement 已创建并收到确认，但项目任务列表尚未回读该记录。请刷新核对，不要重复创建。"
        return id
      }
      await openRecord(record.id)
      return id
    } catch {
      self.error = error.localizedDescription
      return nil
    }
  }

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
