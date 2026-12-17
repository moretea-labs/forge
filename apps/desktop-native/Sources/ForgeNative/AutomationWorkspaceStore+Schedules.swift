import Foundation

@MainActor
extension AutomationWorkspaceStore {
  nonisolated static func scheduleTriggerLabel(_ trigger: [String: Any]) -> String {
    switch trigger["type"] as? String ?? "manual" {
    case "interval":
      let minutes = (trigger["everyMinutes"] as? NSNumber)?.intValue
      return minutes.map { "每 \($0) 分钟" } ?? "定时间隔"
    case "cron":
      let expression = trigger["cronExpression"] as? String ?? "Cron"
      if let timezone = trigger["timezone"] as? String, !timezone.isEmpty {
        return "\(expression) · \(timezone)"
      }
      return expression
    case "calendar":
      return trigger["calendarAt"] as? String ?? "指定时间"
    case "condition":
      return (trigger["condition"] as? [String: Any])?["kind"] as? String ?? "条件触发"
    case "repository-event":
      return trigger["eventName"] as? String ?? "仓库事件"
    case "dependency-checkpoint":
      let ids = trigger["dependencyJobIds"] as? [String] ?? []
      return ids.isEmpty ? "依赖完成" : "依赖 \(ids.count) 个任务"
    default:
      return "手动"
    }
  }

  nonisolated static func projectScheduleRows(
    _ result: [String: Any],
    repoId: String? = nil
  ) -> [ProjectScheduleDetail] {
    let data = result["data"] as? [String: Any] ?? result
    let rows = data["schedules"] as? [[String: Any]] ?? []
    return rows.compactMap { row in
      guard let scheduleId = row["scheduleId"] as? String else { return nil }
      return ProjectScheduleDetail(
        scheduleId: scheduleId,
        name: row["name"] as? String ?? scheduleId,
        enabled: row["enabled"] as? Bool == true,
        trigger: scheduleTriggerLabel(row["trigger"] as? [String: Any] ?? [:]),
        operation: row["operation"] as? String ?? "unknown",
        updatedAt: row["updatedAt"] as? String,
        lastTriggeredAt: row["lastTriggeredAt"] as? String,
        nextEligibleAt: row["nextEligibleAt"] as? String,
        pausedReason: row["pausedReason"] as? String,
        repoId: repoId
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
        ? "Scheduler 未产生执行实例。请核对任务条件与权威状态，不要当作运行成功。"
        : nil
    }
    guard let updated = refreshed.first(where: { $0.scheduleId == scheduleId }) else {
      return "操作回执已返回，但刷新列表没有找到该任务，请检查 Scheduler 状态。"
    }
    if action == .pause && updated.enabled {
      return "暂停操作后任务仍显示已启用，请检查 Scheduler 状态。"
    }
    if action == .resume && !updated.enabled {
      return "恢复操作后任务仍显示已暂停，请检查 Scheduler 状态。"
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
      schedulesError = error.localizedDescription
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
      schedulesError = "无法确认任务操作结果：\(error.localizedDescription)。请刷新定时任务核对后再操作。"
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
      return "当前没有可用的项目上下文或任务正在操作中。"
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
      guard generation == scheduleRequestGeneration else { return "任务列表已切换，请刷新核对结果。" }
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
      let message = "无法确认操作结果，请刷新核对后再操作。\(error.localizedDescription)"
      if generation == scheduleRequestGeneration { schedulesError = message }
      return message
    }
  }
}
