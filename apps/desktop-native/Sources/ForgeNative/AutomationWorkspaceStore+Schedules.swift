import Foundation

@MainActor
extension AutomationWorkspaceStore {
  nonisolated static func scheduleTriggerLabel(_ trigger: [String: Any]) -> String {
    switch trigger["type"] as? String ?? "manual" {
    case "interval":
      let minutes = (trigger["everyMinutes"] as? NSNumber)?.intValue
      return minutes.map { L10n.t("automation.schedule.everyMinutes", "\($0)") } ?? L10n.t("automation.schedule.trigger.interval")
    case "cron":
      let expression = trigger["cronExpression"] as? String ?? "Cron"
      if let timezone = trigger["timezone"] as? String, !timezone.isEmpty {
        return "\(expression) · \(timezone)"
      }
      return expression
    case "calendar":
      return trigger["calendarAt"] as? String ?? L10n.t("automation.schedule.trigger.scheduledTime")
    case "condition":
      return (trigger["condition"] as? [String: Any])?["kind"] as? String ?? L10n.t("automation.schedule.trigger.condition")
    case "repository-event":
      return trigger["eventName"] as? String ?? L10n.t("automation.schedule.trigger.repoEvent")
    case "dependency-checkpoint":
      let ids = trigger["dependencyJobIds"] as? [String] ?? []
      return ids.isEmpty ? L10n.t("automation.schedule.trigger.dependencyCompleted") : L10n.t("automation.schedule.dependsOnCount", "\(ids.count)")
    default:
      return L10n.t("automation.schedule.trigger.manual")
    }
  }

  nonisolated static func projectScheduleRows(
    _ result: [String: Any],
    repoId: String? = nil
  ) -> [ProjectScheduleDetail] {
    let data = result["data"] as? [String: Any] ?? result
    let rows = data["schedules"] as? [[String: Any]] ?? []
    let rawOccurrences = data["occurrences"] as? [[String: Any]] ?? []
    var occurrencesBySchedule: [String: [ProjectScheduleOccurrence]] = [:]
    for occ in rawOccurrences {
      guard let occId = occ["occurrenceId"] as? String,
        let schedId = occ["scheduleId"] as? String
      else { continue }
      let parsed = ProjectScheduleOccurrence(
        occurrenceId: occId,
        scheduleId: schedId,
        status: occ["status"] as? String ?? "unknown",
        decision: occ["decision"] as? String ?? "unknown",
        reason: (occ["reason"] as? String).map { ForgeLaunchdInventory.redactSensitiveText($0) },
        jobId: occ["jobId"] as? String,
        handoffId: occ["handoffId"] as? String,
        createdAt: occ["createdAt"] as? String ?? "",
        updatedAt: occ["updatedAt"] as? String ?? ""
      )
      occurrencesBySchedule[schedId, default: []].append(parsed)
    }
    for (schedId, list) in occurrencesBySchedule {
      let sorted = list.sorted { lhs, rhs in
        let lKey = lhs.updatedAt.isEmpty ? lhs.createdAt : lhs.updatedAt
        let rKey = rhs.updatedAt.isEmpty ? rhs.createdAt : rhs.updatedAt
        return lKey > rKey
      }
      occurrencesBySchedule[schedId] = Array(sorted.prefix(12))
    }

    return rows.compactMap { row in
      guard let scheduleId = row["scheduleId"] as? String else { return nil }
      let triggerDict = row["trigger"] as? [String: Any] ?? [:]
      return ProjectScheduleDetail(
        scheduleId: scheduleId,
        name: row["name"] as? String ?? scheduleId,
        enabled: row["enabled"] as? Bool == true,
        trigger: scheduleTriggerLabel(triggerDict),
        operation: row["operation"] as? String ?? "unknown",
        updatedAt: row["updatedAt"] as? String,
        lastTriggeredAt: row["lastTriggeredAt"] as? String,
        nextEligibleAt: row["nextEligibleAt"] as? String,
        pausedReason: row["pausedReason"] as? String,
        repoId: repoId,
        workflowId: row["workflowId"] as? String,
        projectId: row["projectId"] as? String,
        triggerType: triggerDict["type"] as? String,
        everyMinutes: (triggerDict["everyMinutes"] as? NSNumber)?.intValue,
        cronExpression: triggerDict["cronExpression"] as? String,
        revision: (row["revision"] as? NSNumber)?.intValue,
        lastOccurrenceId: row["lastOccurrenceId"] as? String,
        consecutiveFailures: (row["consecutiveFailures"] as? NSNumber)?.intValue ?? 0,
        lastObservationStatus: row["lastObservationStatus"] as? String,
        recentOccurrences: occurrencesBySchedule[scheduleId] ?? []
      )
    }
  }

  nonisolated static func scheduleOutcomeWarning(
    action: ProjectScheduleAction,
    receipt: [String: Any],
    refreshed: [ProjectScheduleDetail],
    scheduleId: String
  ) -> String? {
    if action == .trigger {
      return receipt["occurrence"] as? [String: Any] == nil
        ? L10n.t("automation.schedule.noExecutionInstance")
        : nil
    }
    if action == .delete {
      return refreshed.contains(where: { $0.scheduleId == scheduleId })
        ? L10n.t("automation.schedule.stillPresentAfterDelete")
        : nil
    }
    guard let updated = refreshed.first(where: { $0.scheduleId == scheduleId }) else {
      return L10n.t("automation.schedule.missingAfterReceipt")
    }
    if action == .pause && updated.enabled {
      return L10n.t("automation.schedule.pauseStillEnabled")
    }
    if action == .resume && !updated.enabled {
      return L10n.t("automation.schedule.resumeStillPaused")
    }
    return nil
  }

  var schedulesLoading: Bool {
    schedulesReadLoading || schedulesActionLoading
  }

  func beginSchedulePageRefresh(repoId targetRepoId: String) -> Int? {
    guard scheduleActionRepoId != targetRepoId else { return nil }
    scheduleRequestGeneration &+= 1
    schedulesReadLoading = true
    return scheduleRequestGeneration
  }

  func finishSchedulePageRefresh(_ generation: Int) {
    guard scheduleRequestGeneration == generation else { return }
    schedulesReadLoading = false
  }

  func beginScheduleControl(repoId: String) -> Bool {
    guard !schedulesActionLoading, !schedulesReadLoading else { return false }
    schedulesActionLoading = true
    scheduleActionRepoId = repoId
    return true
  }

  func finishScheduleControl(repoId: String) {
    guard scheduleActionRepoId == repoId else { return }
    scheduleActionRepoId = nil
    schedulesActionLoading = false
  }

  func canControlSchedule(
    _ schedule: ProjectScheduleDetail,
    currentRepoId: String?,
    expectedRepoId: String,
    isSchedulePage: Bool
  ) -> Bool {
    currentRepoId == expectedRepoId && schedulesRepoId == expectedRepoId
      && (schedule.repoId == nil || schedule.repoId == expectedRepoId)
      && isSchedulePage && schedulesError == nil && !schedulesLoading
      && schedules.contains {
        $0.id == schedule.id && $0.updatedAt == schedule.updatedAt
          && $0.enabled == schedule.enabled
      }
  }

  func loadSchedulePage(
    repoId: String?,
    isCurrent: @MainActor (Int, String) -> Bool
  ) async {
    guard let repoId else {
      scheduleRequestGeneration &+= 1
      schedulesReadLoading = false
      schedules = []
      schedulesRepoId = nil
      schedulesError = nil
      return
    }
    guard let requestGeneration = beginSchedulePageRefresh(repoId: repoId) else { return }
    if schedulesRepoId != repoId {
      schedules = []
      schedulesRepoId = repoId
    }
    schedulesError = nil
    defer { finishSchedulePageRefresh(requestGeneration) }
    do {
      let value = try await ForgeBridge.request("read_project_schedules", ["repoId": repoId])
      guard isCurrent(requestGeneration, repoId) else { return }
      schedules = Self.projectScheduleRows(value, repoId: repoId)
      schedulesError = nil
    } catch {
      guard isCurrent(requestGeneration, repoId) else { return }
      schedules = []
      schedulesError = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
    }
  }

  func controlSchedule(
    _ schedule: ProjectScheduleDetail,
    action: ProjectScheduleAction,
    currentRepoId: String?,
    expectedRepoId: String,
    isSchedulePage: Bool,
    isStillActive: @MainActor (String) -> Bool
  ) async {
    guard
      canControlSchedule(
        schedule,
        currentRepoId: currentRepoId,
        expectedRepoId: expectedRepoId,
        isSchedulePage: isSchedulePage
      ),
      beginScheduleControl(repoId: expectedRepoId)
    else { return }
    let repoId = expectedRepoId
    defer { finishScheduleControl(repoId: repoId) }
    do {
      let receipt = try await ForgeBridge.request(
        "control_project_schedule",
        [
          "repoId": repoId,
          "scheduleId": schedule.scheduleId,
          "action": action.rawValue,
        ])
      let value = try await ForgeBridge.request("read_project_schedules", ["repoId": repoId])
      guard isStillActive(repoId) else { return }
      let refreshed = Self.projectScheduleRows(value, repoId: repoId)
      schedules = refreshed
      schedulesError = Self.scheduleOutcomeWarning(
        action: action, receipt: receipt,
        refreshed: refreshed, scheduleId: schedule.scheduleId)
    } catch {
      guard isStillActive(repoId) else { return }
      // A transport failure after admission is not evidence that an
      // effect was skipped. Never automatically retry the operation.
      schedulesError = L10n.t(
        "automation.schedule.unconfirmedTaskOperation",
        ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      )
    }
  }

  func refreshSchedulesForBot(currentRepoId: String?, projectRepoIds: [String]) async {
    guard !schedulesActionLoading else { return }
    scheduleRequestGeneration &+= 1
    let generation = scheduleRequestGeneration
    schedulesRepoId = nil
    schedulesReadLoading = false
    var candidateRepos: [String] = []
    if let current = currentRepoId, !current.isEmpty { candidateRepos.append(current) }
    for rid in projectRepoIds.prefix(8) where !candidateRepos.contains(rid) {
      candidateRepos.append(rid)
    }
    guard !candidateRepos.isEmpty else {
      schedules = []
      return
    }
    schedulesReadLoading = true
    defer { finishSchedulePageRefresh(generation) }
    let maxConcurrency = 4
    let perRepoRows = await withTaskGroup(of: (Int, [ProjectScheduleDetail]).self) { group in
      var nextIdx = 0
      var collected: [(Int, [ProjectScheduleDetail])] = []
      collected.reserveCapacity(candidateRepos.count)
      func enqueueNext() {
        guard nextIdx < candidateRepos.count else { return }
        let idx = nextIdx
        let rid = candidateRepos[idx]
        nextIdx += 1
        group.addTask {
          guard !Task.isCancelled else { return (idx, []) }
          guard
            let value = try? await ForgeBridge.request("read_project_schedules", ["repoId": rid])
          else { return (idx, []) }
          return (idx, Self.projectScheduleRows(value, repoId: rid))
        }
      }
      for _ in 0..<min(maxConcurrency, candidateRepos.count) { enqueueNext() }
      for await batch in group {
        collected.append(batch)
        enqueueNext()
      }
      return collected.sorted { $0.0 < $1.0 }
    }
    guard generation == scheduleRequestGeneration, !Task.isCancelled else { return }
    var merged: [ProjectScheduleDetail] = []
    var seenKeys = Set<String>()
    for (_, rows) in perRepoRows {
      for item in rows where seenKeys.insert("\(item.repoId ?? "")::\(item.id)").inserted {
        merged.append(item)
      }
    }
    schedules = merged
    schedulesError = nil
  }

  func controlScheduleForBot(
    _ schedule: ProjectScheduleDetail,
    action: ProjectScheduleAction
  ) async -> String? {
    guard let targetRepoId = schedule.repoId, schedulesError == nil,
      schedules.contains(where: {
        $0.id == schedule.id && $0.updatedAt == schedule.updatedAt && $0.enabled == schedule.enabled
      }),
      beginScheduleControl(repoId: targetRepoId)
    else {
      return L10n.t("automation.schedule.noContextOrBusy")
    }
    let generation = scheduleRequestGeneration
    defer { finishScheduleControl(repoId: targetRepoId) }
    do {
      let receipt = try await ForgeBridge.request(
        "control_project_schedule",
        [
          "repoId": targetRepoId,
          "scheduleId": schedule.scheduleId,
          "action": action.rawValue,
        ])
      let value = try await ForgeBridge.request("read_project_schedules", ["repoId": targetRepoId])
      let refreshed = Self.projectScheduleRows(value, repoId: targetRepoId)
      guard generation == scheduleRequestGeneration else { return L10n.t("automation.schedule.listSwitchedRefresh") }
      let otherRepos = schedules.filter { $0.repoId != nil && $0.repoId != targetRepoId }
      schedules = refreshed + otherRepos
      let warning = Self.scheduleOutcomeWarning(
        action: action,
        receipt: receipt,
        refreshed: refreshed,
        scheduleId: schedule.scheduleId
      )
      schedulesError = warning
      return warning
    } catch {
      let message = L10n.t(
        "automation.schedule.unconfirmedOperation",
        ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      )
      if generation == scheduleRequestGeneration { schedulesError = message }
      return message
    }
  }

  nonisolated static func mergeRefreshedSchedules(
    existing: [ProjectScheduleDetail],
    refreshed: [ProjectScheduleDetail],
    repoId: String,
    scopedRepoId: String?
  ) -> [ProjectScheduleDetail] {
    if scopedRepoId == repoId {
      return refreshed
    }
    guard scopedRepoId == nil else {
      return existing
    }
    let otherRepos = existing.filter { $0.repoId != nil && $0.repoId != repoId }
    var merged: [ProjectScheduleDetail] = []
    var seenKeys = Set<String>()
    for item in refreshed + otherRepos where seenKeys.insert("\(item.repoId ?? "")::\(item.id)").inserted {
      merged.append(item)
    }
    return merged
  }

  @discardableResult
  func createProjectSchedule(
    repoId: String,
    name: String,
    workflowId: String,
    projectId: String?,
    triggerType: String,
    everyMinutes: Int?,
    cronExpression: String?,
    enabled: Bool = true
  ) async -> String? {
    var args: [String: Any] = [
      "repoId": repoId,
      "name": name,
      "workflowId": workflowId,
      "triggerType": triggerType,
      "enabled": enabled,
    ]
    if let projectId, !projectId.isEmpty { args["projectId"] = projectId }
    if let everyMinutes, everyMinutes > 0 { args["everyMinutes"] = everyMinutes }
    if let cronExpression, !cronExpression.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      args["cronExpression"] = cronExpression.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    do {
      _ = try await ForgeBridge.request("create_project_schedule", args)
      let value = try await ForgeBridge.request("read_project_schedules", ["repoId": repoId])
      let refreshed = Self.projectScheduleRows(value, repoId: repoId)
      schedules = Self.mergeRefreshedSchedules(
        existing: schedules,
        refreshed: refreshed,
        repoId: repoId,
        scopedRepoId: schedulesRepoId
      )
      schedulesError = nil
      return nil
    } catch {
      return ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
    }
  }

  @discardableResult
  func updateProjectSchedule(
    repoId: String,
    scheduleId: String,
    name: String?,
    triggerType: String?,
    everyMinutes: Int?,
    cronExpression: String?,
    enabled: Bool?,
    workflowId: String? = nil,
    projectId: String? = nil
  ) async -> String? {
    var args: [String: Any] = [
      "repoId": repoId,
      "scheduleId": scheduleId,
    ]
    if let name, !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      args["name"] = name.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    if let triggerType, !triggerType.isEmpty { args["triggerType"] = triggerType }
    if let everyMinutes, everyMinutes > 0 { args["everyMinutes"] = everyMinutes }
    if let cronExpression, !cronExpression.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      args["cronExpression"] = cronExpression.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    if let enabled { args["enabled"] = enabled }
    if let workflowId, !workflowId.isEmpty { args["workflowId"] = workflowId }
    if let projectId { args["projectId"] = projectId }
    do {
      _ = try await ForgeBridge.request("update_project_schedule", args)
      let value = try await ForgeBridge.request("read_project_schedules", ["repoId": repoId])
      let refreshed = Self.projectScheduleRows(value, repoId: repoId)
      schedules = Self.mergeRefreshedSchedules(
        existing: schedules,
        refreshed: refreshed,
        repoId: repoId,
        scopedRepoId: schedulesRepoId
      )
      schedulesError = nil
      return nil
    } catch {
      return ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
    }
  }
}
