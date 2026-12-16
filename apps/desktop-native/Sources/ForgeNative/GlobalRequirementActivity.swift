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
      assignee: row["assignee"] as? String, projectId: row["projectId"] as? String,
      projectAssociation: row["projectAssociation"] as? String,
      repositoryId: row["repoId"] as? String,
      parentRequirementId: row["parentRequirementId"] as? String,
      progressSummary: row["progressSummary"] as? String,
      observedUpdatedAt: row["updatedAt"] as? String,
      observedRunStatus: run?["status"] as? String,
      observedRunRequiresReapproval: run?["requiresReapproval"] as? Bool ?? false,
      observedRunRecoveryPending: run?["processReconciliationPending"] as? Bool ?? false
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
    let built = DetaillessActivityProjectionEngine.build(
      records: globalActivityRecords, autopilotStatuses: [:], projectName: nil,
      projectNames: names
    )
    globalActivityStore.cachedItems = built
    globalActivityStore.cachedItemsKey = key
    return built
  }

  // No Project selection, repository placement or Plan query is required.
  // Publish only a complete, identity-checked read; preserve the last good
  // snapshot on errors or concurrent list changes.
  func loadGlobalActivity() async {
    guard !globalActivityLoading else { return }
    globalActivityLoading = true
    defer { globalActivityLoading = false }
    do {
      try Task.checkCancellation()
      let firstResponse = try await ForgeBridge.request(
        "read_global_requirements", ["limit": 100, "offset": 0]
      )
      let firstData = firstResponse["data"] as? [String: Any] ?? firstResponse
      guard let firstRows = firstData["requirements"] as? [[String: Any]],
        let total = firstData["totalCount"] as? Int, total >= 0, total <= 1000,
        let firstMore = firstData["hasMore"] as? Bool,
        firstData["offset"] as? Int == 0,
        firstRows.count <= 100
      else { throw ForgeBridgeError.invalidResponse }

      var records: [ForgeRecord] = []
      records.reserveCapacity(total)
      var seen = Set<String>()
      seen.reserveCapacity(total)
      for row in firstRows {
        guard let record = Self.globalActivityRecord(row), seen.insert(record.recordId).inserted
        else { throw ForgeBridgeError.invalidResponse }
        records.append(record)
      }
      guard records.count <= total, firstMore == (records.count < total)
      else { throw ForgeBridgeError.invalidResponse }

      if firstMore {
        guard !firstRows.isEmpty else { throw ForgeBridgeError.invalidResponse }
        // Show the 100 most recently updated items immediately on cold load
        // while remaining pages fetch in parallel.
        if globalActivityRecords.isEmpty {
          globalActivityRecords = records
          globalActivityError = nil
        }
        let step = firstRows.count
        let offsets = stride(from: step, to: total, by: step).map { $0 }
        let remainingPages = try await withThrowingTaskGroup(
          of: (Int, [[String: Any]], Int, Bool, Int).self
        ) { group in
          for offset in offsets {
            group.addTask {
              try Task.checkCancellation()
              let resp = try await ForgeBridge.request(
                "read_global_requirements", ["limit": 100, "offset": offset]
              )
              let data = resp["data"] as? [String: Any] ?? resp
              guard let rows = data["requirements"] as? [[String: Any]],
                let pageTotal = data["totalCount"] as? Int,
                let more = data["hasMore"] as? Bool,
                let pageOffset = data["offset"] as? Int,
                rows.count <= 100
              else { throw ForgeBridgeError.invalidResponse }
              return (offset, rows, pageTotal, more, pageOffset)
            }
          }
          var collected: [(Int, [[String: Any]], Int, Bool, Int)] = []
          collected.reserveCapacity(offsets.count)
          for try await page in group {
            collected.append(page)
          }
          return collected.sorted { $0.0 < $1.0 }
        }
        for (expectedOffset, rows, pageTotal, more, pageOffset) in remainingPages {
          guard pageOffset == expectedOffset, pageTotal == total,
            expectedOffset == records.count
          else { throw ForgeBridgeError.invalidResponse }
          for row in rows {
            guard let record = Self.globalActivityRecord(row), seen.insert(record.recordId).inserted
            else { throw ForgeBridgeError.invalidResponse }
            records.append(record)
          }
          guard records.count <= total, more == (records.count < total)
          else { throw ForgeBridgeError.invalidResponse }
        }
      }
      try Task.checkCancellation()
      globalActivityRecords = records
      globalActivityError = nil
    } catch is CancellationError {
      // The previous complete snapshot stays visible.
    } catch {
      globalActivityError = error.localizedDescription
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
      else { throw ForgeBridgeError.remote("任务仓库没有可确认的活动 checkout。") }
      resolvedCheckoutId = checkout
    }
    guard
      let binding = Self.taskConversationBinding(
        requirementId: requirementId, requirement: requirement, checkoutId: resolvedCheckoutId
      )
    else { throw ForgeBridgeError.remote("任务已经结束，或执行上下文无法确认。") }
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
        threads[index].canonicalTaskBinding = true
        let item = threads[index]
        activateThreadContext(item)
        page = .agent
      } else {
        newThread(requirementId: requirementId, taskBinding: target.binding)
      }
      guard let selected = threads.firstIndex(where: { $0.id == selectedThreadId }),
        target.binding.matches(threads[selected]),
        threads[selected].canonicalTaskBinding == true
      else { return false }
      if !threads[selected].hasUnsentContent {
        draft = "继续处理任务：\(target.title)（\(requirementId)）。读取当前 Forge 原生需求及已有成果，按实际授权继续，不重复执行已完成工作。"
      }
      error = nil
      persist()
      return true
    } catch {
      if selectedThreadId == originThread, projectContextGeneration == originGeneration {
        self.error = error.localizedDescription
      }
      return false
    }
  }

}
