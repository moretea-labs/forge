import Foundation

/// Conversation context, not a new task record or execution permission.
struct GlobalTaskConversationBinding: Equatable {
  let requirementId: String
  let projectId: String?
  let repositoryId: String?
  let checkoutId: String?

  func matches(_ thread: ChatThread) -> Bool {
    thread.requirementId == requirementId && thread.projectId == projectId
      && thread.repoId == repositoryId && thread.checkoutId == checkoutId
      && thread.planId == nil && thread.readOnly != true
  }
}

@MainActor
extension NativeWorkspace {
  nonisolated static func globalActivityRecord(_ row: [String: Any]) -> ForgeRecord? {
    guard let id = row["requirementId"] as? String, !id.isEmpty,
      let state = row["state"] as? String,
      let status = row["status"] as? String
    else { return nil }
    let run = row["autopilotRun"] as? [String: Any]
    return ForgeRecord(
      recordId: id, title: row["title"] as? String ?? id, state: state,
      kind: .requirement, depth: 0, requirementId: id, parentPlanId: nil,
      taskStatus: status, priority: row["priority"] as? String,
      origin: row["origin"] as? String,
      triageStage: row["triageStage"] as? String,
      journeyTag: row["journeyTag"] as? String,
      verificationState: row["verificationState"] as? String,
      deferredUntil: row["deferredUntil"] as? String,
      deferReason: row["deferReason"] as? String,
      assignee: row["assignee"] as? String, projectId: row["projectId"] as? String,
      projectAssociation: row["projectAssociation"] as? String,
      repositoryId: row["repoId"] as? String,
      parentRequirementId: row["parentRequirementId"] as? String,
      progressSummary: row["progressSummary"] as? String,
      observedUpdatedAt: row["updatedAt"] as? String,
      observedRunStatus: run?["status"] as? String,
      observedRunRequiresReapproval: run?["requiresReapproval"] as? Bool ?? false,
      observedRunRecoveryPending: run?["processReconciliationPending"] as? Bool ?? false,
      archivedAt: row["archivedAt"] as? String,
      specRevision: row["specRevision"] as? Int,
      reconcileRequired: row["reconcileRequired"] as? Bool ?? false,
      reconcileSourceRequirementId: row["reconcileSourceRequirementId"] as? String,
      reconcileSourceSpecRevision: row["reconcileSourceSpecRevision"] as? Int
    )
  }

  var globalActivityItems: [DetaillessActivityItem] {
    let key = (globalActivityStore.revision, projectionRevision)
    if let cachedKey = globalActivityStore.cachedItemsKey, cachedKey == key {
      return globalActivityStore.cachedItems
    }
    var names: [String: String] = [:]
    names.reserveCapacity(semanticProjects.count)
    for project in semanticProjects { names[project.projectId] = project.displayName }
    var repoNames: [String: String] = [:]
    repoNames.reserveCapacity(projects.count)
    for repo in projects { repoNames[repo.repoId] = repo.label }
    var botNames: [String: String] = [:]
    botNames.reserveCapacity(bots.count)
    for bot in bots { botNames[bot.id] = bot.name }
    let built = DetaillessActivityProjectionEngine.build(
      records: globalActivityRecords, autopilotStatuses: [:], projectName: nil,
      projectNames: names, repositoryNames: repoNames,
      standaloneBotRuns: globalActivityStore.standaloneBotRuns,
      botNames: botNames
    )
    var running = 0
    var activeOrWaiting = false
    var itemIdByReqId: [String: String] = [:]
    itemIdByReqId.reserveCapacity(built.count)
    for item in built {
      if !item.requirementId.isEmpty { itemIdByReqId[item.requirementId] = item.id }
      if item.actuallyRunning {
        running += 1
        activeOrWaiting = true
      } else if item.status == .waitingDecision {
        activeOrWaiting = true
      }
    }
    globalActivityStore.cachedItems = built
    globalActivityStore.cachedRunningCount = running
    globalActivityStore.cachedHasActiveOrWaiting = activeOrWaiting
    globalActivityStore.cachedItemIdByReqId = itemIdByReqId
    globalActivityStore.cachedTopologyByItemId.removeAll(keepingCapacity: true)
    globalActivityStore.cachedItemsKey = key
    return built
  }

  func cachedActivityTopology(for item: DetaillessActivityItem) -> ActivityTopologySnapshot {
    let all = globalActivityItems
    if let cached = globalActivityStore.cachedTopologyByItemId[item.id] {
      return cached
    }
    let built = ActivityTopologySnapshot.build(primary: item, allItems: all)
    globalActivityStore.cachedTopologyByItemId[item.id] = built
    return built
  }

  var cachedGlobalRunningCount: Int {
    _ = globalActivityItems
    return globalActivityStore.cachedRunningCount
  }

  var cachedGlobalHasActiveOrWaiting: Bool {
    _ = globalActivityItems
    return globalActivityStore.cachedHasActiveOrWaiting
  }

  // No Project selection, repository placement or Plan query is required.
  // Publish only a complete, identity-checked read; preserve the last good
  // snapshot on errors or concurrent list changes.
  func loadGlobalActivityIfNeeded(maxAge: TimeInterval = 15.0) async {
    if !globalActivityRecords.isEmpty, globalActivityError == nil,
      let last = globalActivityStore.lastLoadedAt,
      Date().timeIntervalSince(last) < maxAge
    {
      return
    }
    await loadGlobalActivity()
  }

  nonisolated static let defaultRequirementPageSize = 30

  func loadGlobalActivity(
    statusFilter: String = "all",
    projectId: String? = nil,
    repoId: String? = nil,
    standaloneOnly: Bool = false,
    searchQuery: String = "",
    priorityFilter: String = "all",
    funnelFilter: RequirementFunnelFilter = .all,
    journeyTagFilter: String = "all",
    pageSize: Int = NativeWorkspace.defaultRequirementPageSize
  ) async {
    guard !globalActivityLoading else { return }
    globalActivityLoading = true
    defer { globalActivityLoading = false }
    do {
      try Task.checkCancellation()
      let limit = max(1, min(pageSize, 100))
      var queryArgs: [String: Any] = [
        "limit": limit,
        "offset": 0,
        "statusFilter": statusFilter,
        "archivedOnly": statusFilter.lowercased() == "archived",
      ]
      if let projectId, !projectId.isEmpty { queryArgs["projectId"] = projectId }
      if let repoId, !repoId.isEmpty { queryArgs["repoId"] = repoId }
      if standaloneOnly { queryArgs["standaloneOnly"] = true }
      let trimmedQuery = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
      if !trimmedQuery.isEmpty { queryArgs["searchQuery"] = trimmedQuery }
      if priorityFilter != "all" { queryArgs["priority"] = priorityFilter }
      if journeyTagFilter != "all" { queryArgs["journeyTag"] = journeyTagFilter }
      switch funnelFilter {
      case .inbox: queryArgs["triageStage"] = "inbox"
      case .ready: queryArgs["triageStage"] = "ready"
      case .awaitingVerification: queryArgs["verificationState"] = "awaiting_verification"
      case .deferred: queryArgs["deferred"] = "deferred"
      case .all: break
      }

      let firstResponse = try await ForgeBridge.request("read_global_requirements", queryArgs)
      let firstData = firstResponse["data"] as? [String: Any] ?? firstResponse
      guard let firstRows = firstData["requirements"] as? [[String: Any]],
        let total = firstData["totalCount"] as? Int, total >= 0,
        let hasMore = firstData["hasMore"] as? Bool
      else { throw ForgeBridgeError.invalidResponse }

      var records: [ForgeRecord] = []
      records.reserveCapacity(firstRows.count)
      var seen = Set<String>()
      for row in firstRows {
        guard let record = Self.globalActivityRecord(row), seen.insert(record.recordId).inserted
        else { continue }
        records.append(record)
      }

      try Task.checkCancellation()
      globalActivityRecords = records
      globalActivityError = nil
      globalActivityStore.hasLoadedOnce = true
      globalActivityStore.lastLoadedAt = Date()
      globalActivityStore.totalCount = total
      globalActivityStore.archivedCount = firstData["archivedCount"] as? Int ?? 0
      globalActivityStore.hasMore = hasMore
      globalActivityStore.nextOffset = firstData["nextOffset"] as? Int ?? records.count
      if let counts = firstData["statusCounts"] as? [String: Int] {
        globalActivityStore.statusCounts = counts
      }
      if let fc = firstData["funnelCounts"] as? [String: Int] {
        let inbox = fc["inbox"] ?? 0
        let ready = fc["ready"] ?? 0
        globalActivityStore.funnelCounts = [
          .all: inbox + ready, .inbox: inbox, .ready: ready,
          .awaitingVerification: fc["awaitingVerification"] ?? 0,
          .deferred: fc["deferred"] ?? 0,
        ]
      }
      if let tags = firstData["journeyTags"] as? [String] {
        globalActivityStore.journeyTags = tags
      }
      globalActivityStore.activeQueryArguments = queryArgs
      await refreshStandaloneBotRuns()
    } catch is CancellationError {
      // Preserve last good snapshot on cancellation.
    } catch {
      globalActivityError =
        ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
    }
  }

  func registerLaunchedBotRun(_ run: RuntimeBotRunSummary) {
    let runId = run.runId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !runId.isEmpty else { return }
    var next = globalActivityStore.standaloneBotRuns
    if let index = next.firstIndex(where: { $0.runId == runId }) {
      next[index] = run
    } else {
      next.insert(run, at: 0)
    }
    globalActivityStore.standaloneBotRuns = next
  }

  func refreshStandaloneBotRuns(limit: Int = 50) async {
    do {
      let resp = try await ForgeBridge.request(
        "bot_control",
        [
          "action": "list_runs",
          "arguments": ["limit": max(1, min(100, limit))],
        ],
        bypassCache: true
      )
      let parsed = RuntimeBotRunIO.parseRuns(fromListRunsResponse: resp)
      try Task.checkCancellation()
      globalActivityStore.standaloneBotRuns = parsed
    } catch {
      // Non-fatal advisory projection; preserve last good snapshot on failure.
    }
  }

  func loadMoreGlobalActivity() async {
    guard !globalActivityLoading, !globalActivityStore.loadingMore, globalActivityStore.hasMore
    else {
      return
    }
    globalActivityStore.loadingMore = true
    defer { globalActivityStore.loadingMore = false }
    do {
      try Task.checkCancellation()
      var queryArgs = globalActivityStore.activeQueryArguments
      let limit = queryArgs["limit"] as? Int ?? Self.defaultRequirementPageSize
      queryArgs["limit"] = limit
      queryArgs["offset"] = globalActivityStore.nextOffset

      let resp = try await ForgeBridge.request("read_global_requirements", queryArgs)
      let data = resp["data"] as? [String: Any] ?? resp
      guard let rows = data["requirements"] as? [[String: Any]],
        let total = data["totalCount"] as? Int,
        let hasMore = data["hasMore"] as? Bool
      else { return }

      var merged = globalActivityRecords
      var seen = Set(merged.map(\.recordId))
      for row in rows {
        guard let record = Self.globalActivityRecord(row), seen.insert(record.recordId).inserted
        else { continue }
        merged.append(record)
      }

      try Task.checkCancellation()
      globalActivityRecords = merged
      globalActivityStore.totalCount = total
      globalActivityStore.hasMore = hasMore
      globalActivityStore.nextOffset = data["nextOffset"] as? Int ?? merged.count
      if let counts = data["statusCounts"] as? [String: Int] {
        globalActivityStore.statusCounts = counts
      }
    } catch is CancellationError {
      // Ignore cancellation.
    } catch {
      globalActivityError =
        ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
    }
  }

  func archiveRequirement(_ requirementId: String, reason: String? = nil) async -> Bool {
    do {
      var args: [String: Any] = ["requirementId": requirementId]
      if let reason, !reason.isEmpty { args["reason"] = reason }
      _ = try await ForgeBridge.request("archive_requirement", args)
      globalActivityRecords.removeAll { $0.recordId == requirementId }
      globalActivityStore.totalCount = max(0, globalActivityStore.totalCount - 1)
      globalActivityStore.archivedCount += 1
      return true
    } catch {
      self.error = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      return false
    }
  }

  func unarchiveRequirement(_ requirementId: String) async -> Bool {
    do {
      _ = try await ForgeBridge.request("unarchive_requirement", ["requirementId": requirementId])
      globalActivityRecords.removeAll { $0.recordId == requirementId }
      globalActivityStore.archivedCount = max(0, globalActivityStore.archivedCount - 1)
      return true
    } catch {
      self.error = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      return false
    }
  }

  func deleteRequirement(_ requirementId: String) async -> Bool {
    do {
      _ = try await ForgeBridge.request("delete_requirement", ["requirementId": requirementId])
      globalActivityRecords.removeAll { $0.recordId == requirementId }
      globalActivityStore.totalCount = max(0, globalActivityStore.totalCount - 1)
      return true
    } catch {
      self.error = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      return false
    }
  }

  func readGlobalRequirementDetail(_ requirementId: String) async throws -> RequirementRecordDetail
  {
    let response = try await ForgeBridge.request(
      "read_global_requirement_detail", ["requirementId": requirementId]
    )
    guard let detail = Self.requirementDetail(response), detail.requirementId == requirementId
    else { throw ForgeBridgeError.invalidResponse }
    return detail
  }

  nonisolated static func taskConversationBinding(
    requirementId: String, requirement: [String: Any], checkoutId: String?
  ) -> GlobalTaskConversationBinding? {
    guard requirement["requirementId"] as? String == requirementId,
      !requirementId.isEmpty,
      let status = requirement["status"] as? String,
      ["planned", "active", "waiting_for_user"].contains(status.lowercased())
    else { return nil }
    let projectId = requirement["projectId"] as? String
    let repositoryId = requirement["repoId"] as? String
    guard projectId?.isEmpty != true, repositoryId?.isEmpty != true,
      (repositoryId == nil) == (checkoutId == nil), checkoutId?.isEmpty != true
    else { return nil }
    return GlobalTaskConversationBinding(
      requirementId: requirementId, projectId: projectId,
      repositoryId: repositoryId, checkoutId: checkoutId
    )
  }

  // Only the canonical detail establishes membership. The global list's
  // legacy project hints are intentionally not execution bindings.
  func resolveGlobalTaskConversation(_ requirementId: String) async throws
    -> (binding: GlobalTaskConversationBinding, title: String)
  {
    let response = try await ForgeBridge.request(
      "read_global_requirement_detail", ["requirementId": requirementId]
    )
    let data = response["data"] as? [String: Any] ?? response
    guard let requirement = data["requirement"] as? [String: Any],
      requirement["requirementId"] as? String == requirementId
    else { throw ForgeBridgeError.invalidResponse }
    var resolvedCheckoutId: String?
    if let repo = requirement["repoId"] as? String, !repo.isEmpty {
      let repository = try await ForgeBridge.request("read_project_repository", ["repoId": repo])
      let context = Self.repositoryCheckoutContext(repository, requestedCheckoutId: nil)
      guard let identity = repository["repository"] as? [String: Any],
        identity["repoId"] as? String == repo,
        let checkout = context.checkoutId,
        Self.checkoutPathIsGitWorktree(context.checkoutRoot)
      else { throw ForgeBridgeError.remote(L10n.t("requirement.activity.noActiveCheckout")) }
      resolvedCheckoutId = checkout
    }
    guard
      let binding = Self.taskConversationBinding(
        requirementId: requirementId, requirement: requirement, checkoutId: resolvedCheckoutId
      )
    else { throw ForgeBridgeError.remote(L10n.t("requirement.activity.endedOrUnverifiable")) }
    return (binding, requirement["title"] as? String ?? requirementId)
  }

  @discardableResult
  func prepareGlobalTaskConversation(_ requirementId: String) async -> Bool {
    guard !busy, !rejectConversationMutationDuringZenRefinement() else { return false }
    let originThread = selectedThreadId
    let originGeneration = projectContextGeneration
    do {
      let target = try await resolveGlobalTaskConversation(requirementId)
      guard !Task.isCancelled, !busy, selectedThreadId == originThread,
        projectContextGeneration == originGeneration,
        !rejectConversationMutationDuringZenRefinement()
      else { return false }
      if let index = threads.firstIndex(where: { target.binding.matches($0) }) {
        let matchedId = threads[index].id
        ensureThreadLoaded(matchedId)
        if let reloadedIndex = threads.firstIndex(where: { $0.id == matchedId }) {
          threads[reloadedIndex].canonicalTaskBinding = true
          let item = threads[reloadedIndex]
          activateThreadContext(item)
        }
        page = .agent
      } else {
        newThread(requirementId: requirementId, taskBinding: target.binding)
      }
      guard let selected = threads.firstIndex(where: { $0.id == selectedThreadId }),
        target.binding.matches(threads[selected]),
        threads[selected].canonicalTaskBinding == true
      else { return false }
      if !threads[selected].hasUnsentContent {
        draft = L10n.t("requirement.activity.continuePrompt", "\(target.title)", "\(requirementId)")
      }
      error = nil
      persist()
      return true
    } catch {
      if selectedThreadId == originThread, projectContextGeneration == originGeneration {
        self.error = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      }
      return false
    }
  }

  func createStandaloneRequirement(
    title: String,
    outcome: String,
    acceptanceCriteria: [String] = [],
    priority: String? = nil,
    requirementId: String? = nil
  ) async -> String? {
    let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanOutcome = outcome.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanTitle.isEmpty, !cleanOutcome.isEmpty else {
      error = L10n.t("requirement.activity.titleAndGoalRequired")
      return nil
    }
    let id =
      requirementId.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
      .flatMap { $0.isEmpty ? nil : $0 }
      ?? Self.semanticRecordId(prefix: "REQ")
    var arguments: [String: Any] = [
      "requirementId": id,
      "title": cleanTitle,
      "outcome": cleanOutcome,
      "acceptanceCriteria":
        acceptanceCriteria
        .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        .filter { !$0.isEmpty },
    ]
    if let priority, !priority.isEmpty {
      arguments["priority"] = priority
    }
    do {
      _ = try await ForgeBridge.request("create_global_requirement", arguments)
      error = nil
      await loadGlobalActivity()
      return id
    } catch {
      self.error = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      return nil
    }
  }

  func reviseStandaloneRequirement(
    id: String,
    expectedRevision: Int,
    title: String,
    outcome: String,
    acceptanceCriteria: [String],
    state: String? = nil,
    taskStatus: String? = nil,
    priority: String? = nil,
    acceptedEvidenceRefs: [String]? = nil,
    remainingWork: [String]? = nil,
    reconcileRequired: Bool? = nil,
    triageStage: String? = nil,
    journeyTag: String? = nil,
    clearJourneyTag: Bool = false,
    verificationState: String? = nil,
    deferredUntil: String? = nil,
    clearDeferral: Bool = false,
    deferReason: String? = nil
  ) async -> Bool {
    guard expectedRevision > 0 else {
      error = L10n.t("requirement.activity.versionUnconfirmed")
      return false
    }
    let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanOutcome = outcome.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanTitle.isEmpty, !cleanOutcome.isEmpty else {
      error = L10n.t("requirement.activity.titleAndGoalRequired")
      return false
    }
    var arguments: [String: Any] = [
      "requirementId": id,
      "expectedRevision": expectedRevision,
      "title": cleanTitle,
      "outcome": cleanOutcome,
      "acceptanceCriteria":
        acceptanceCriteria
        .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
        .filter { !$0.isEmpty },
    ]
    if let state { arguments["state"] = state }
    if let taskStatus { arguments["taskStatus"] = taskStatus }
    if let priority { arguments["priority"] = priority }
    if let acceptedEvidenceRefs { arguments["acceptedEvidenceRefs"] = acceptedEvidenceRefs }
    if let remainingWork { arguments["remainingWork"] = remainingWork }
    if let reconcileRequired { arguments["reconcileRequired"] = reconcileRequired }
    if let triageStage { arguments["triageStage"] = triageStage }
    if clearJourneyTag {
      arguments["journeyTag"] = NSNull()
    } else if let journeyTag {
      arguments["journeyTag"] = journeyTag
    }
    if let verificationState { arguments["verificationState"] = verificationState }
    if clearDeferral {
      arguments["deferredUntil"] = NSNull()
      arguments["deferReason"] = NSNull()
    } else {
      if let deferredUntil { arguments["deferredUntil"] = deferredUntil }
      if let deferReason { arguments["deferReason"] = deferReason }
    }
    do {
      _ = try await ForgeBridge.request("revise_global_requirement", arguments)
      error = nil
      await loadGlobalActivity()
      return true
    } catch {
      self.error = L10n.t(
        "requirement.activity.updateUnconfirmed",
        ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      )
      return false
    }
  }

}
