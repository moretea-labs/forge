import SwiftUI

enum TaskScope: Equatable {
  case allTasks
  case standalone
  case project(projectId: String, repoId: String?, label: String)
}

struct TaskWorkspaceSnapshot {
  let allScopeItems: [RequirementDisplayItem]
  let currentItems: [RequirementDisplayItem]
  let filterCounts: [TaskWorkspaceFilter: Int]
  let selectedItem: RequirementDisplayItem?
}

/// Scope projection and mutation helpers for RequirementsWorkspaceView,
/// extracted to keep each UI file concise and under the 500-line governance cap.
extension RequirementsWorkspaceView {
  var scopeLabel: String {
    switch scope {
    case .allTasks: return "全部任务"
    case .standalone: return "独立任务"
    case .project(_, _, let label): return label
    }
  }

  var projectOptions: [CreateRequirementSheet.ProjectOption] {
    var options: [CreateRequirementSheet.ProjectOption] = []
    var seenIds = Set<String>()
    var coveredRepoIds = Set<String>()
    for sp in model.semanticProjects {
      for rid in sp.repositoryIds { coveredRepoIds.insert(rid) }
      guard sp.status == "active" else { continue }
      if seenIds.insert(sp.projectId).inserted {
        options.append(
          CreateRequirementSheet.ProjectOption(
            id: sp.projectId, label: sp.displayName, repoId: sp.repositoryIds.first
          )
        )
      }
    }
    for repo in model.projects where !coveredRepoIds.contains(repo.repoId) {
      if seenIds.insert(repo.repoId).inserted {
        options.append(
          CreateRequirementSheet.ProjectOption(
            id: repo.repoId, label: repo.displayName, repoId: repo.repoId
          )
        )
      }
    }
    return options
  }

  func computeScopeItems() -> [RequirementDisplayItem] {
    switch scope {
    case .allTasks:
      return model.globalActivityItems.map(displayItem(from:))
    case .standalone:
      return model.globalActivityItems.filter(\.isStandalone).map(displayItem(from:))
    case .project(let projectId, let repoId, _):
      if let repoId, model.repoId == repoId, !model.records.isEmpty {
        return projectScopedDisplayItems()
      }
      var recordRepoById: [String: String] = [:]
      if repoId != nil {
        recordRepoById.reserveCapacity(model.globalActivityRecords.count)
        for rec in model.globalActivityRecords {
          if let rid = rec.repositoryId { recordRepoById[rec.recordId] = rid }
        }
      }
      return model.globalActivityItems
        .filter { item in
          item.projectId == projectId
            || (repoId != nil && recordRepoById[item.requirementId] == repoId)
        }
        .map(displayItem(from:))
    }
  }

  /// Single-pass projection avoiding repeated O(N) rebuilds per SwiftUI body evaluation.
  func computeWorkspaceSnapshot(query rawQuery: String) -> TaskWorkspaceSnapshot {
    let allItems = computeScopeItems()
    let query = rawQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    var counts: [TaskWorkspaceFilter: Int] = [.all: allItems.count]
    var filtered: [RequirementDisplayItem] = []
    filtered.reserveCapacity(allItems.count)
    var selectedInFiltered: RequirementDisplayItem?
    var selectedInAll: RequirementDisplayItem?

    for item in allItems {
      let dims = item.activity?.dimensions ?? TaskSemanticDimensions.derive(status: item.status)
      if TaskWorkspaceFilter.needsMe.matches(dims) { counts[.needsMe, default: 0] += 1 }
      if TaskWorkspaceFilter.running.matches(dims) { counts[.running, default: 0] += 1 }
      if TaskWorkspaceFilter.waiting.matches(dims) { counts[.waiting, default: 0] += 1 }
      if TaskWorkspaceFilter.attentionOther.matches(dims) {
        counts[.attentionOther, default: 0] += 1
      }
      if TaskWorkspaceFilter.completed.matches(dims) { counts[.completed, default: 0] += 1 }

      if let selectedTaskId, item.id == selectedTaskId {
        selectedInAll = item
      }
      guard statusFilter.matches(dims) else { continue }
      if !query.isEmpty {
        let matched =
          item.record.title.localizedCaseInsensitiveContains(query)
          || item.record.recordId.localizedCaseInsensitiveContains(query)
          || item.summaryText.localizedCaseInsensitiveContains(query)
          || (item.activity?.projectName?.localizedCaseInsensitiveContains(query) ?? false)
        guard matched else { continue }
      }
      filtered.append(item)
      if let selectedTaskId, item.id == selectedTaskId {
        selectedInFiltered = item
      }
    }

    return TaskWorkspaceSnapshot(
      allScopeItems: allItems,
      currentItems: filtered,
      filterCounts: counts,
      selectedItem: selectedInFiltered ?? selectedInAll
    )
  }

  var defaultCreateProjectId: String? {
    if case .project(let pid, _, _) = scope { return pid }
    return nil
  }

  func displayItem(from item: DetaillessActivityItem) -> RequirementDisplayItem {
    let rec = ForgeRecord(
      recordId: item.requirementId,
      title: item.title,
      state: item.status.rawValue,
      kind: .requirement,
      depth: 0,
      requirementId: item.requirementId,
      parentPlanId: nil,
      projectId: item.projectId,
      progressSummary: item.stageSummary.isEmpty ? item.blocker : item.stageSummary,
      observedUpdatedAt: item.updatedAt,
      observedRunStatus: item.actuallyRunning ? "running" : nil
    )
    return RequirementDisplayItem(
      id: item.requirementId, record: rec, activity: item,
      status: item.status, childCount: 0, planCount: 0
    )
  }

  func fallbackActivityItem(for item: RequirementDisplayItem) -> DetaillessActivityItem {
    DetaillessActivityItem(
      id: item.id, taskRef: "req:\(item.id)", requirementId: item.id,
      title: item.record.title, projectId: item.record.projectId, projectName: nil,
      status: item.status,
      requirementActive: item.status != .delivered && item.status != .cancelled,
      actuallyRunning: item.status == .running, stageSummary: item.summaryText,
      blocker: nil, updatedAt: item.record.observedUpdatedAt,
      currentPlanId: nil, runId: nil, model: nil, turns: 0, evidenceCount: 0
    )
  }

  func projectScopedDisplayItems() -> [RequirementDisplayItem] {
    var requirements: [ForgeRecord] = []
    var plans: [ForgeRecord] = []
    for r in model.records {
      if r.kind == .requirement {
        requirements.append(r)
      } else if r.kind == .plan {
        plans.append(r)
      }
    }
    let childrenByParent = Dictionary(grouping: requirements) { $0.parentRequirementId ?? "" }
    let plansByReq = Dictionary(grouping: plans) { $0.requirementId ?? "" }
    let activityByReq = Dictionary(
      model.cachedScopedActivityItems.map { ($0.requirementId, $0) },
      uniquingKeysWith: { first, _ in first }
    )
    return requirements.map { rec in
      let act = activityByReq[rec.recordId]
      return RequirementDisplayItem(
        id: rec.recordId, record: rec, activity: act, status: act?.status ?? statusFromRecord(rec),
        childCount: (childrenByParent[rec.recordId] ?? []).count,
        planCount: (plansByReq[rec.recordId] ?? []).count
      )
    }.sorted { lhs, rhs in
      let lt = lhs.record.observedUpdatedAt ?? lhs.activity?.updatedAt ?? ""
      let rt = rhs.record.observedUpdatedAt ?? rhs.activity?.updatedAt ?? ""
      return lt != rt
        ? lt > rt
        : lhs.record.title.localizedCaseInsensitiveCompare(rhs.record.title) == .orderedAscending
    }
  }

  func selectProjectScope(projectId: String, repoId: String?, label: String) {
    scope = .project(projectId: projectId, repoId: repoId, label: label)
    guard let repoId else { return }
    loadingProjectScope = true
    model.openProject(repoId)
    Task {
      await model.loadPage()
      await model.refreshPlanningAutopilotStatuses()
      loadingProjectScope = false
    }
  }

  func loadDetailForSelection(_ requirementId: String) {
    detailLoading = true
    detailError = nil
    Task {
      do {
        let fetched = try await model.readGlobalRequirementDetail(requirementId)
        if selectedTaskId == requirementId {
          selectedDetail = fetched
          detailError = nil
        }
      } catch {
        if selectedTaskId == requirementId {
          detailError = error.localizedDescription
        }
      }
      if selectedTaskId == requirementId {
        detailLoading = false
      }
    }
  }

  func triggerRowPrimaryAction(item: RequirementDisplayItem, activity: DetaillessActivityItem) {
    let plan = TaskActionPlan.forDimensions(activity.dimensions)
    switch plan.primary.kind {
    case .handleDecision:
      ForgeWindowRouter.shared.send(.navigateDestination(.inbox))
    case .viewProgress, .reviewDeliverables:
      ForgeWindowRouter.shared.openActivityItem(activity.id)
    case .verifyStatus:
      refreshCurrentScope()
    default:
      onContinueInBot("继续处理任务：\(item.record.title) (\(activity.taskRef))")
    }
  }

  func submitCreateTask(
    projectId: String?, repoId: String?, title: String, outcome: String,
    criteria: [String], priority: String
  ) async -> String? {
    if projectId == nil {
      let createdId = await model.createStandaloneRequirement(
        title: title, outcome: outcome, acceptanceCriteria: criteria, priority: priority
      )
      if let createdId {
        selectedTaskId = createdId
        return nil
      }
      return model.error ?? "创建独立任务失败，请稍后重试。"
    }
    if let repoId, model.repoId != repoId {
      model.openProject(repoId)
      await model.loadPage()
    } else if let projectId, model.selectedProjectId != projectId {
      await model.selectSemanticProject(
        projectId, repositoryId: repoId, projectScope: repoId == nil
      )
    }
    let createdId = await model.createRequirement(
      title: title, outcome: outcome, acceptanceCriteria: criteria, priority: priority
    )
    if let createdId {
      refreshCurrentScope()
      selectedTaskId = createdId
      return nil
    }
    return model.error ?? "创建任务失败，请检查项目上下文后重试。"
  }

  func submitRevision(
    item: RequirementDisplayItem, rev: Int, title: String, outcome: String,
    criteria: [String], priority: String?, remaining: [String]?
  ) async -> String? {
    if item.activity?.isStandalone == true && item.record.repositoryId == nil {
      let ok = await model.reviseStandaloneRequirement(
        id: item.record.recordId, expectedRevision: rev, title: title, outcome: outcome,
        acceptanceCriteria: criteria, priority: priority, remainingWork: remaining
      )
      return ok ? nil : (model.error ?? "修改任务失败，请刷新后重试。")
    }
    await ensureProjectContext(for: item)
    let ok = await model.reviseRequirement(
      id: item.record.recordId, expectedRevision: rev, title: title, outcome: outcome,
      acceptanceCriteria: criteria, priority: priority, remainingWork: remaining
    )
    if ok {
      refreshCurrentScope()
      return nil
    }
    return model.error ?? "修改任务失败，请刷新后重试。"
  }

  func submitTransition(
    item: RequirementDisplayItem, rev: Int, title: String, outcome: String,
    criteria: [String], state: String, refs: [String]?, remaining: [String]?
  ) async -> String? {
    if item.activity?.isStandalone == true && item.record.repositoryId == nil {
      let ok = await model.reviseStandaloneRequirement(
        id: item.record.recordId, expectedRevision: rev, title: title, outcome: outcome,
        acceptanceCriteria: criteria, state: state, acceptedEvidenceRefs: refs,
        remainingWork: remaining
      )
      return ok ? nil : (model.error ?? "更新任务状态失败，请刷新后重试。")
    }
    await ensureProjectContext(for: item)
    let ok = await model.transitionRequirement(
      id: item.record.recordId, expectedRevision: rev, title: title, outcome: outcome,
      acceptanceCriteria: criteria, state: state, acceptedEvidenceRefs: refs,
      remainingWork: remaining
    )
    if ok {
      refreshCurrentScope()
      return nil
    }
    return model.error ?? "更新任务状态失败，请刷新后重试。"
  }

  func ensureProjectContext(for item: RequirementDisplayItem) async {
    let targetRepoId: String? = {
      if let rid = item.record.repositoryId, !rid.isEmpty { return rid }
      if case .project(_, let rid, _) = scope { return rid }
      if let name = item.activity?.projectName {
        return model.projects.first(where: { $0.displayName == name })?.repoId
      }
      return nil
    }()
    if let targetRepoId, model.repoId != targetRepoId {
      model.openProject(targetRepoId)
      await model.loadPage()
    }
  }

  func refreshCurrentScope() {
    let filterKey = statusFilter.rawValue
    let query = debouncedSearchQuery
    Task {
      switch scope {
      case .allTasks:
        await model.loadGlobalActivity(statusFilter: filterKey, searchQuery: query)
      case .standalone:
        await model.loadGlobalActivity(
          statusFilter: filterKey, standaloneOnly: true, searchQuery: query)
      case .project(let projectId, let repoId, _):
        await model.loadGlobalActivity(
          statusFilter: filterKey, projectId: projectId, repoId: repoId, searchQuery: query
        )
        if repoId != nil {
          await model.loadPage()
          await model.refreshPlanningAutopilotStatuses()
        }
      }
    }
  }

  func statusFromRecord(_ rec: ForgeRecord) -> ForgeTaskStatus {
    switch (rec.observedRunStatus ?? rec.taskStatus ?? rec.state).lowercased() {
    case "running", "active_run": return .running
    case "waiting_decision", "waiting_for_user": return .waitingDecision
    case "paused": return .paused
    case "queued": return .queued
    case "blocked": return .blocked
    case "failed": return .failed
    case "delivered", "completed", "done": return .delivered
    case "cancelled", "canceled": return .cancelled
    default: return .idleRequirement
    }
  }
}
