import Combine
import ForgeExtensionHost
import Foundation
import SwiftUI

@MainActor
extension NativeWorkspace {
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

  nonisolated static func projectScheduleRows(_ result: [String: Any]) -> [ProjectScheduleDetail] {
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
        pausedReason: row["pausedReason"] as? String
      )
    }
  }

  nonisolated static func projectPluginRows(_ result: [String: Any]) -> [ProjectPluginDetail] {
    let rows = result["plugins"] as? [[String: Any]] ?? []
    var seen = Set<String>()
    return rows.compactMap { row in
      guard let pluginId = row["pluginId"] as? String, seen.insert(pluginId).inserted else {
        return nil
      }
      return ProjectPluginDetail(
        pluginId: pluginId,
        displayName: row["displayName"] as? String ?? pluginId,
        pluginVersion: row["pluginVersion"] as? String,
        provider: row["provider"] as? String,
        enabled: row["enabled"] as? Bool == true,
        lifecycle: row["lifecycle"] as? String ?? "unknown",
        health: row["health"] as? String ?? "unknown",
        ready: row["ready"] as? Bool == true,
        capabilities: row["capabilities"] as? [String] ?? [],
        actionCount: (row["actionCount"] as? NSNumber)?.intValue ?? 0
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

  func beginSchedulePageRefresh(repoId targetRepoId: String) -> Int? {
    guard scheduleActionRepoId != targetRepoId else { return nil }
    scheduleRequestGeneration &+= 1
    schedulesReadLoading = true
    return scheduleRequestGeneration
  }

  func schedulePageRequestIsCurrent(_ generation: Int, repoId targetRepoId: String) -> Bool {
    Self.projectScopedRequestIsCurrent(
      requestRepoId: targetRepoId, currentRepoId: repoId,
      requestGeneration: generation, currentGeneration: scheduleRequestGeneration
    ) && page == .schedule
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

  func loadSchedulePage() async {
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
      guard schedulePageRequestIsCurrent(requestGeneration, repoId: repoId) else { return }
      schedules = Self.projectScheduleRows(value)
      schedulesError = nil
    } catch {
      guard schedulePageRequestIsCurrent(requestGeneration, repoId: repoId) else { return }
      schedules = []
      schedulesError = error.localizedDescription
    }
  }

  func canControlSchedule(_ schedule: ProjectScheduleDetail, expectedRepoId: String) -> Bool {
    repoId == expectedRepoId && schedulesRepoId == expectedRepoId
      && page == .schedule && schedulesError == nil && !schedulesLoading
      && schedules.contains {
        $0.scheduleId == schedule.scheduleId && $0.updatedAt == schedule.updatedAt
          && $0.enabled == schedule.enabled
      }
  }

  func controlSchedule(
    _ schedule: ProjectScheduleDetail, action: ProjectScheduleAction, expectedRepoId: String
  ) async {
    guard canControlSchedule(schedule, expectedRepoId: expectedRepoId),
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
      guard self.repoId == repoId, self.page == .schedule else { return }
      let refreshed = Self.projectScheduleRows(value)
      schedules = refreshed
      schedulesError = Self.scheduleOutcomeWarning(
        action: action, receipt: receipt,
        refreshed: refreshed, scheduleId: schedule.scheduleId)
    } catch {
      guard self.repoId == repoId, self.page == .schedule else { return }
      // A transport failure after admission is not evidence that an
      // effect was skipped. Never automatically retry the operation.
      schedulesError = "无法确认任务操作结果：\(error.localizedDescription)。请刷新定时任务核对后再操作。"
    }
  }

  func beginPluginsPageRefresh() -> Int {
    pluginsRequestGeneration &+= 1
    pluginsLoading = true
    return pluginsRequestGeneration
  }

  func pluginsPageRequestIsCurrent(_ generation: Int, repoId targetRepoId: String) -> Bool {
    Self.projectScopedRequestIsCurrent(
      requestRepoId: targetRepoId, currentRepoId: repoId,
      requestGeneration: generation, currentGeneration: pluginsRequestGeneration
    ) && page == .plugins
  }

  func finishPluginsPageRefresh(_ generation: Int) {
    guard pluginsRequestGeneration == generation else { return }
    pluginsLoading = false
  }

  func loadPluginsPage() async {
    async let managementRefresh: Void = loadPluginManagement()
    guard let repoId else {
      pluginsRequestGeneration &+= 1
      pluginsLoading = false
      plugins = []
      await managementRefresh
      return
    }
    let requestGeneration = beginPluginsPageRefresh()
    defer { finishPluginsPageRefresh(requestGeneration) }
    do {
      let value = try await ForgeBridge.request("read_project_plugins", ["repoId": repoId])
      guard pluginsPageRequestIsCurrent(requestGeneration, repoId: repoId) else { return }
      plugins = Self.projectPluginRows(value)
      error = nil
    } catch {
      guard pluginsPageRequestIsCurrent(requestGeneration, repoId: repoId) else { return }
      plugins = []
      self.error = error.localizedDescription
    }
    await managementRefresh
  }

  nonisolated static func pluginManagementRows(_ result: [String: Any]) -> [PluginManagementItem] {
    let rows = result["plugins"] as? [[String: Any]] ?? []
    return rows.compactMap { row in
      guard let pluginId = row["pluginId"] as? String,
        let name = row["name"] as? String,
        let version = row["version"] as? String,
        let description = row["description"] as? String
      else { return nil }
      return PluginManagementItem(
        pluginId: pluginId,
        name: name,
        version: version,
        description: description,
        compatible: row["compatible"] as? Bool == true,
        compatibilityReason: row["compatibilityReason"] as? String,
        installedVersion: row["installedVersion"] as? String,
        enabled: row["enabled"] as? Bool,
        authorizationCount: (row["authorizationCount"] as? NSNumber)?.intValue ?? 0,
        authorizationExpiresAt: row["authorizationExpiresAt"] as? String
      )
    }
  }

  nonisolated static func pluginInstallationWarning(
    target: PluginManagementItem,
    refreshed: [PluginManagementItem]
  ) -> String? {
    guard let actual = refreshed.first(where: { $0.pluginId == target.pluginId }) else {
      return "安装回执未包含目标插件，请刷新确认实际状态。"
    }
    guard actual.installedVersion == target.version else {
      return "目标插件尚未显示版本 \(target.version)，请刷新确认实际安装状态。"
    }
    return nil
  }

  nonisolated static func pluginManagementLoadErrorMessage(_ message: String) -> String {
    message == "ENOENT" ? "插件列表无法加载，请重试。" : message
  }

  nonisolated static func toolSurfaceDetail(_ result: [String: Any]) -> ToolSurfaceDetail? {
    guard let toolSurface = result["toolSurface"] as? String, !toolSurface.isEmpty,
      let version = result["version"] as? String, !version.isEmpty
    else { return nil }
    let architecture = result["toolArchitecture"] as? [String: Any] ?? [:]
    let exposure = result["toolExposure"] as? [String: Any] ?? [:]
    return ToolSurfaceDetail(
      toolSurface: toolSurface,
      version: version,
      fingerprint: result["toolSurfaceFingerprint"] as? String,
      capabilityCount: (architecture["capabilityDescriptorCount"] as? NSNumber)?.intValue ?? 0,
      exposedToolCount: (exposure["exposedToolCount"] as? NSNumber)?.intValue ?? 0,
      staleConnector: result["staleConnector"] as? Bool == true
    )
  }

  nonisolated static func agentExtensionInventory(_ result: [String: Any])
    -> AgentExtensionInventory?
  {
    guard let inventoryRepoId = result["repoId"] as? String, !inventoryRepoId.isEmpty,
      let skills = result["skills"] as? [String: Any],
      let agents = result["agents"] as? [String: Any],
      let agentProfiles = result["agentProfiles"] as? [String: Any],
      let commands = result["commands"] as? [String: Any],
      let hooks = result["hooks"] as? [String: Any],
      let skillRows = skills["items"] as? [[String: Any]],
      let agentRows = agents["items"] as? [[String: Any]],
      let agentProfileRows = agentProfiles["items"] as? [[String: Any]],
      let commandRows = commands["items"] as? [[String: Any]],
      let hookRows = hooks["items"] as? [[String: Any]]
    else { return nil }

    let parsedSkills = skillRows.compactMap { row -> AgentSkillExtensionItem? in
      guard let id = row["id"] as? String, !id.isEmpty,
        let name = row["name"] as? String, !name.isEmpty,
        let scope = row["scope"] as? String, !scope.isEmpty,
        let source = row["source"] as? String, !source.isEmpty,
        let filePath = row["filePath"] as? String, !filePath.isEmpty
      else { return nil }
      return AgentSkillExtensionItem(
        id: id,
        name: name,
        scope: scope,
        source: source,
        filePath: filePath,
        description: row["description"] as? String)
    }

    let parsedAgents = agentRows.compactMap { row -> AgentExecutorExtensionItem? in
      guard let id = row["id"] as? String, !id.isEmpty,
        let name = row["name"] as? String, !name.isEmpty,
        let readiness = row["authenticationReadiness"] as? String
      else { return nil }
      return AgentExecutorExtensionItem(
        id: id,
        name: name,
        found: row["found"] as? Bool == true,
        ready: row["ready"] as? Bool == true,
        authenticationReadiness: readiness,
        version: row["version"] as? String,
        lastProbeAt: row["lastProbeAt"] as? String)
    }

    let parsedAgentProfiles = agentProfileRows.compactMap { row -> AgentProfileExtensionItem? in
      guard let id = row["id"] as? String, !id.isEmpty,
        let name = row["name"] as? String, !name.isEmpty,
        let description = row["description"] as? String, !description.isEmpty,
        let scope = row["scope"] as? String, !scope.isEmpty,
        let source = row["source"] as? String, !source.isEmpty,
        let filePath = row["filePath"] as? String, !filePath.isEmpty
      else { return nil }
      return AgentProfileExtensionItem(
        id: id,
        name: name,
        description: description,
        scope: scope,
        source: source,
        filePath: filePath,
        model: row["model"] as? String)
    }

    let parsedCommands = commandRows.compactMap { row -> AgentCommandExtensionItem? in
      guard let id = row["id"] as? String, !id.isEmpty,
        let name = row["name"] as? String, !name.isEmpty,
        let scope = row["scope"] as? String, !scope.isEmpty,
        let source = row["source"] as? String, !source.isEmpty,
        let filePath = row["filePath"] as? String, !filePath.isEmpty
      else { return nil }
      return AgentCommandExtensionItem(
        id: id, name: name, scope: scope, source: source, filePath: filePath,
        description: row["description"] as? String,
        argumentHint: row["argumentHint"] as? String)
    }

    let parsedHooks = hookRows.compactMap { row -> AgentHookExtensionItem? in
      guard let id = row["id"] as? String, !id.isEmpty,
        let event = row["event"] as? String, !event.isEmpty,
        let routeId = row["routeId"] as? String, !routeId.isEmpty,
        let scripts = row["scripts"] as? [String],
        let source = row["source"] as? String, !source.isEmpty
      else { return nil }
      return AgentHookExtensionItem(
        id: id,
        event: event,
        routeId: routeId,
        matcher: row["matcher"] as? String,
        scripts: scripts,
        presentScriptCount: (row["presentScriptCount"] as? NSNumber)?.intValue ?? 0,
        configured: row["configured"] as? Bool == true,
        source: source)
    }

    return AgentExtensionInventory(
      repoId: inventoryRepoId,
      checkoutId: result["checkoutId"] as? String,
      skills: parsedSkills,
      projectSkillCount: (skills["projectCount"] as? NSNumber)?.intValue ?? 0,
      personalSkillCount: (skills["personalCount"] as? NSNumber)?.intValue ?? 0,
      agents: parsedAgents,
      readyAgentCount: (agents["readyCount"] as? NSNumber)?.intValue ?? 0,
      agentStatus: agents["status"] as? String ?? "unknown",
      snapshotUpdatedAt: agents["snapshotUpdatedAt"] as? String,
      agentProfiles: parsedAgentProfiles,
      projectAgentProfileCount: (agentProfiles["projectCount"] as? NSNumber)?.intValue ?? 0,
      personalAgentProfileCount: (agentProfiles["personalCount"] as? NSNumber)?.intValue ?? 0,
      commands: parsedCommands,
      projectCommandCount: (commands["projectCount"] as? NSNumber)?.intValue ?? 0,
      personalCommandCount: (commands["personalCount"] as? NSNumber)?.intValue ?? 0,
      hooks: parsedHooks,
      configuredHookRouteCount: (hooks["configuredRouteCount"] as? NSNumber)?.intValue ?? 0,
      hookEventCount: (hooks["eventCount"] as? NSNumber)?.intValue ?? 0)
  }

}
