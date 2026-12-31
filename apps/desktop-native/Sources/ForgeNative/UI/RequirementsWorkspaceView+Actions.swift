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
  let funnelCounts: [RequirementFunnelFilter: Int]
  let availableJourneyTags: [String]
  let selectedItem: RequirementDisplayItem?
}

/// Scope projection and mutation helpers for RequirementsWorkspaceView,
/// extracted to keep each UI file concise and under the 500-line governance cap.
extension RequirementsWorkspaceView {
  func scopeLabel(for scope: TaskScope) -> String {
    switch scope {
    case .allTasks: return L10n.t("activityCorner.allTasks")
    case .standalone: return L10n.t("requirements.action.standaloneTask")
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

  func computeScopeItems(scope: TaskScope) -> [RequirementDisplayItem] {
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
  func computeWorkspaceSnapshot(
    scope: TaskScope,
    statusFilter: TaskWorkspaceFilter,
    priorityFilter: String = "all",
    funnelFilter: RequirementFunnelFilter = .all,
    journeyTagFilter: String = "all",
    query rawQuery: String
  ) -> TaskWorkspaceSnapshot {
    let useGlobalFunnel: Bool = {
      if case .project(_, let rid, _) = scope, let rid, model.repoId == rid, !model.records.isEmpty
      {
        return false
      }
      return !globalActivityStore.funnelCounts.isEmpty
    }()
    return Self.filterSnapshot(
      allItems: computeScopeItems(scope: scope),
      statusFilter: statusFilter,
      priorityFilter: priorityFilter,
      funnelFilter: funnelFilter,
      journeyTagFilter: journeyTagFilter,
      query: rawQuery,
      selectedTaskId: selectedTaskId,
      authoritativeFunnelCounts: useGlobalFunnel ? globalActivityStore.funnelCounts : nil,
      authoritativeJourneyTags: useGlobalFunnel ? globalActivityStore.journeyTags : nil
    )
  }

  static func filterSnapshot(
    allItems: [RequirementDisplayItem],
    statusFilter: TaskWorkspaceFilter,
    priorityFilter: String = "all",
    funnelFilter: RequirementFunnelFilter = .all,
    journeyTagFilter: String = "all",
    query rawQuery: String,
    selectedTaskId: String? = nil,
    authoritativeFunnelCounts: [RequirementFunnelFilter: Int]? = nil,
    authoritativeJourneyTags: [String]? = nil
  ) -> TaskWorkspaceSnapshot {
    let query = rawQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    var priorityPolicy = ProjectAutopilotPolicy()
    priorityPolicy.minPriority = priorityFilter
    let filterByPriority = priorityFilter != "all"
    var counts: [TaskWorkspaceFilter: Int] = [.all: 0]
    var funnelCounts: [RequirementFunnelFilter: Int] = [.all: 0]
    var journeyTagSet = Set<String>()
    var filtered: [RequirementDisplayItem] = []
    filtered.reserveCapacity(allItems.count)
    var selectedInFiltered: RequirementDisplayItem?
    var selectedInAll: RequirementDisplayItem?
    let now = Date()

    for item in allItems {
      if RequirementFunnelFilter.isOpen(item.record) {
        if let tag = item.record.journeyTag?.trimmingCharacters(in: .whitespacesAndNewlines),
          !tag.isEmpty
        {
          journeyTagSet.insert(tag)
        }
        funnelCounts[.all, default: 0] += 1
        if RequirementFunnelFilter.inbox.matches(item.record, now: now) {
          funnelCounts[.inbox, default: 0] += 1
        } else {
          funnelCounts[.ready, default: 0] += 1
        }
        if RequirementFunnelFilter.awaitingVerification.matches(item.record, now: now) {
          funnelCounts[.awaitingVerification, default: 0] += 1
        }
        if RequirementFunnelFilter.deferred.matches(item.record, now: now) {
          funnelCounts[.deferred, default: 0] += 1
        }
      }
      if let selectedTaskId, item.id == selectedTaskId {
        selectedInAll = item
      }
      if funnelFilter != .all && !funnelFilter.matches(item.record, now: now) { continue }
      if journeyTagFilter != "all" && (item.record.journeyTag ?? "") != journeyTagFilter {
        continue
      }
      if filterByPriority {
        guard priorityPolicy.matchesPriority(item.record.priority)
        else { continue }
      }
      if !query.isEmpty {
        let matched =
          item.record.title.localizedCaseInsensitiveContains(query)
          || item.record.recordId.localizedCaseInsensitiveContains(query)
          || item.summaryText.localizedCaseInsensitiveContains(query)
          || (item.activity?.projectName?.localizedCaseInsensitiveContains(query) ?? false)
        guard matched else { continue }
      }
      let dims = item.activity?.dimensions ?? TaskSemanticDimensions.derive(status: item.status)
      counts[.all, default: 0] += 1
      if TaskWorkspaceFilter.needsMe.matches(dims) { counts[.needsMe, default: 0] += 1 }
      if TaskWorkspaceFilter.running.matches(dims) { counts[.running, default: 0] += 1 }
      if TaskWorkspaceFilter.waiting.matches(dims) { counts[.waiting, default: 0] += 1 }
      if TaskWorkspaceFilter.ended.matches(dims) { counts[.ended, default: 0] += 1 }
      guard statusFilter.matches(dims) else { continue }
      filtered.append(item)
      if let selectedTaskId, item.id == selectedTaskId {
        selectedInFiltered = item
      }
    }

    return TaskWorkspaceSnapshot(
      allScopeItems: allItems,
      currentItems: filtered,
      filterCounts: counts,
      funnelCounts: (authoritativeFunnelCounts?.isEmpty == false)
        ? authoritativeFunnelCounts! : funnelCounts,
      availableJourneyTags: (authoritativeJourneyTags?.isEmpty == false)
        ? authoritativeJourneyTags! : journeyTagSet.sorted(),
      selectedItem: selectedInFiltered ?? selectedInAll
    )
  }

  func defaultCreateProjectId(scope: TaskScope) -> String? {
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
      priority: item.priority,
      origin: item.origin,
      triageStage: item.triageStage,
      journeyTag: item.journeyTag,
      verificationState: item.verificationState,
      deferredUntil: item.deferredUntil,
      deferReason: item.deferReason,
      assignee: item.assignee,
      projectId: item.projectId,
      repositoryId: item.repositoryId,
      progressSummary: item.stageSummary.isEmpty ? item.blocker : item.stageSummary,
      observedUpdatedAt: item.updatedAt,
      observedRunStatus: item.actuallyRunning ? "running" : nil,
      reconcileRequired: item.reconcileRequired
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
      repositoryId: item.record.repositoryId, priority: item.record.priority,
      assignee: item.record.assignee, reconcileRequired: item.record.reconcileRequired,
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

  func selectProjectScope(
    projectId: String,
    repoId: String?,
    label: String,
    scope: Binding<TaskScope>,
    loadingProjectScope: Binding<Bool>
  ) {
    scope.wrappedValue = .project(projectId: projectId, repoId: repoId, label: label)
    guard let repoId else { return }
    loadingProjectScope.wrappedValue = true
    model.openProject(repoId)
    Task {
      await model.loadPage()
      await model.refreshPlanningAutopilotStatuses()
      loadingProjectScope.wrappedValue = false
    }
  }

  func loadDetailForSelection(
    _ requirementId: String,
    selectedDetail: Binding<RequirementRecordDetail?>,
    detailLoading: Binding<Bool>,
    detailError: Binding<String?>
  ) {
    detailLoading.wrappedValue = true
    detailError.wrappedValue = nil
    Task {
      do {
        let fetched = try await model.readGlobalRequirementDetail(requirementId)
        if selectedTaskId == requirementId {
          selectedDetail.wrappedValue = fetched
          detailError.wrappedValue = nil
        }
      } catch {
        if selectedTaskId == requirementId {
          detailError.wrappedValue =
            ForgeBridgeErrorLocalizer.contextualNotice(
              error.localizedDescription, fallbackKey: "bridge.error.generic"
            ).message
        }
      }
      if selectedTaskId == requirementId {
        detailLoading.wrappedValue = false
      }
    }
  }

  func makeDecisionSummonRequest(
    item: RequirementDisplayItem,
    activity: DetaillessActivityItem,
    detail: RequirementRecordDetail?,
    pendingRequest: UserRequestDetail?
  ) -> ForgeBotSummonRequest {
    let title = detail?.title ?? item.record.title
    let assistantPrompt: String = {
      if let req = pendingRequest {
        return L10n.t(
          "task.decision.botPromptWithRequest", req.title,
          req.summary.isEmpty ? req.localizedActionRequired : req.summary)
      }
      let summaryCandidate: String = {
        if let blocker = activity.blocker?.trimmingCharacters(in: .whitespacesAndNewlines),
          !blocker.isEmpty
        {
          return blocker
        }
        if let remaining = detail?.remainingWork, !remaining.isEmpty {
          return remaining.prefix(2).joined(separator: " · ")
        }
        let progress = (detail?.progressSummary ?? activity.stageSummary)
          .trimmingCharacters(in: .whitespacesAndNewlines)
        return progress.count > 160 ? String(progress.prefix(160)) + "…" : progress
      }()
      if !summaryCandidate.isEmpty {
        return L10n.t("task.decision.botPromptWithSummary", summaryCandidate)
      }
      return L10n.t("task.decision.botPromptFallback", title)
    }()
    let baseStarter = L10n.t("task.decision.replyStarter", title, activity.taskRef)
    let replyStarter: String = {
      if let req = pendingRequest, !req.requestId.isEmpty {
        return "\(baseStarter) [\(req.requestId)]"
      }
      return baseStarter
    }()
    return ForgeBotSummonRequest(
      prompt: replyStarter,
      contextTitle: L10n.t("task.decision.contextBadge"),
      assistantPrompt: assistantPrompt
    )
  }

  func triggerRowPrimaryAction(
    item: RequirementDisplayItem,
    activity: DetaillessActivityItem,
    selectedDetail: RequirementRecordDetail?,
    onRefreshScope: @escaping () -> Void
  ) {
    let plan = TaskActionPlan.forDimensions(activity.dimensions)
    switch plan.primary.kind {
    case .handleDecision:
      if selectedTaskId == item.id {
        let currentDetail = selectedDetail?.requirementId == item.id ? selectedDetail : nil
        let pendingRequest = model.userRequests.first {
          $0.status == "pending" && $0.targetRequirementId == item.id
        }
        let req = makeDecisionSummonRequest(
          item: item, activity: activity, detail: currentDetail,
          pendingRequest: pendingRequest
        )
        if let onSummonBot { onSummonBot(req) } else { onContinueInBot(req.prompt) }
      } else {
        selectedTaskId = item.id
      }
    case .viewProgress, .reviewDeliverables:
      selectedTaskId = item.id
    case .verifyStatus:
      onRefreshScope()
    default:
      summonBotForRequirement(item)
    }
  }

  func submitCreateTask(
    projectId: String?, repoId: String?, title: String, outcome: String,
    criteria: [String], priority: String,
    requirementId: String? = nil,
    onRefreshScope: () -> Void
  ) async -> String? {
    if projectId == nil {
      let createdId = await model.createStandaloneRequirement(
        title: title, outcome: outcome, acceptanceCriteria: criteria, priority: priority,
        requirementId: requirementId
      )
      if let createdId {
        selectedTaskId = createdId
        return nil
      }
      return model.error ?? L10n.t("requirements.action.createStandaloneFailed")
    }
    if let repoId, model.repoId != repoId {
      model.openProject(repoId)
      await model.loadPage()
    } else if let projectId, model.selectedProjectId != projectId {
      await model.selectSemanticProject(
        projectId, repositoryId: repoId, projectScope: repoId == nil
      )
    }
    if model.selectedProjectId != projectId
      || (repoId != nil && model.projectRepositoryId != repoId)
    {
      return L10n.t("requirements.action.projectContextMismatch")
    }
    let createdId = await model.createRequirement(
      title: title, outcome: outcome, acceptanceCriteria: criteria, priority: priority,
      expectedProjectId: projectId, expectedRepoId: repoId, requirementId: requirementId
    )
    if let createdId {
      onRefreshScope()
      selectedTaskId = createdId
      return nil
    }
    return model.error ?? L10n.t("requirements.action.createFailed")
  }

  func submitRevision(
    item: RequirementDisplayItem, rev: Int, title: String, outcome: String,
    criteria: [String], priority: String?, remaining: [String]?,
    reconcileRequired: Bool? = nil,
    governance: RequirementGovernanceRevisionPatch? = nil,
    scope: TaskScope,
    onRefreshScope: () -> Void
  ) async -> String? {
    if item.activity?.isStandalone == true && item.record.repositoryId == nil {
      let ok = await model.reviseStandaloneRequirement(
        id: item.record.recordId, expectedRevision: rev, title: title, outcome: outcome,
        acceptanceCriteria: criteria, priority: priority, remainingWork: remaining,
        reconcileRequired: reconcileRequired,
        triageStage: governance?.triageStage, journeyTag: governance?.journeyTag,
        clearJourneyTag: governance?.clearJourneyTag ?? false,
        verificationState: governance?.verificationState,
        deferredUntil: governance?.deferredUntil,
        clearDeferral: governance?.clearDeferral ?? false,
        deferReason: governance?.deferReason
      )
      return ok ? nil : (model.error ?? L10n.t("requirements.action.updateFailed"))
    }
    await ensureProjectContext(for: item, scope: scope)
    let ok = await model.reviseRequirement(
      id: item.record.recordId, expectedRevision: rev, title: title, outcome: outcome,
      acceptanceCriteria: criteria, priority: priority, remainingWork: remaining,
      reconcileRequired: reconcileRequired,
      triageStage: governance?.triageStage, journeyTag: governance?.journeyTag,
      clearJourneyTag: governance?.clearJourneyTag ?? false,
      verificationState: governance?.verificationState,
      deferredUntil: governance?.deferredUntil,
      clearDeferral: governance?.clearDeferral ?? false,
      deferReason: governance?.deferReason
    )
    if ok {
      onRefreshScope()
      return nil
    }
    return model.error ?? L10n.t("requirements.action.updateFailed")
  }

  func submitTransition(
    item: RequirementDisplayItem, rev: Int, title: String, outcome: String,
    criteria: [String], state: String, refs: [String]?, remaining: [String]?,
    scope: TaskScope,
    onRefreshScope: () -> Void
  ) async -> String? {
    if item.activity?.isStandalone == true && item.record.repositoryId == nil {
      let ok = await model.reviseStandaloneRequirement(
        id: item.record.recordId, expectedRevision: rev, title: title, outcome: outcome,
        acceptanceCriteria: criteria, state: state, acceptedEvidenceRefs: refs,
        remainingWork: remaining
      )
      return ok ? nil : (model.error ?? L10n.t("requirements.action.statusUpdateFailed"))
    }
    await ensureProjectContext(for: item, scope: scope)
    let ok = await model.transitionRequirement(
      id: item.record.recordId, expectedRevision: rev, title: title, outcome: outcome,
      acceptanceCriteria: criteria, state: state, acceptedEvidenceRefs: refs,
      remainingWork: remaining
    )
    if ok {
      onRefreshScope()
      return nil
    }
    return model.error ?? L10n.t("requirements.action.statusUpdateFailed")
  }

  func ensureProjectContext(for item: RequirementDisplayItem, scope: TaskScope) async {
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

  func refreshCurrentScope(
    scope: TaskScope,
    statusFilter: TaskWorkspaceFilter,
    priorityFilter: String = "all",
    funnelFilter: RequirementFunnelFilter = .all,
    journeyTagFilter: String = "all",
    debouncedSearchQuery: String
  ) {
    let filterKey = statusFilter.rawValue
    let query = debouncedSearchQuery
    Task {
      switch scope {
      case .allTasks:
        await model.loadGlobalActivity(
          statusFilter: filterKey, searchQuery: query,
          priorityFilter: priorityFilter, funnelFilter: funnelFilter,
          journeyTagFilter: journeyTagFilter)
      case .standalone:
        await model.loadGlobalActivity(
          statusFilter: filterKey, standaloneOnly: true, searchQuery: query,
          priorityFilter: priorityFilter, funnelFilter: funnelFilter,
          journeyTagFilter: journeyTagFilter)
      case .project(let projectId, let repoId, _):
        await model.loadGlobalActivity(
          statusFilter: filterKey, projectId: projectId, repoId: repoId, searchQuery: query,
          priorityFilter: priorityFilter, funnelFilter: funnelFilter,
          journeyTagFilter: journeyTagFilter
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
