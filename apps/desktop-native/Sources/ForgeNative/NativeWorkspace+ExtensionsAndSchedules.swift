import Combine
import ForgeExtensionHost
import Foundation
import SwiftUI

@MainActor
extension NativeWorkspace {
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
      self.error = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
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
      return L10n.t("workspace.extensions.installReceiptMissingPlugin")
    }
    guard actual.installedVersion == target.version else {
      return L10n.t("workspace.extensions.versionNotYetVisible", "\(target.version)")
    }
    return nil
  }

  nonisolated static func pluginManagementLoadErrorMessage(
    _ message: String,
    language: ForgeAppLanguage = L10n.currentLanguage
  ) -> String {
    let trimmed = message.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.range(
      of: #"^(?:ENOENT|EACCES|EPERM|EISDIR|ENOTDIR|EIO|EROFS|ENOSPC|EMFILE|EBUSY)(?::|\s|$)"#,
      options: .regularExpression
    ) != nil {
      return L10n.t("workspace.extensions.loadListFailed", language: language)
    }
    let notice = ForgeBridgeErrorLocalizer.presentableNotice(trimmed, language: language)
    return notice.message.isEmpty
      ? L10n.t("workspace.extensions.loadListFailed", language: language)
      : notice.message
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

  func toggleExtensionEnabledForBot(_ entry: ForgeExtensionRegistryEntry) async -> String? {
    do {
      _ = try await ForgeBridge.request(
        "ext_mutate_def",
        [
          "action": "set_enabled",
          "kind": entry.kind.rawValue,
          "id": entry.id,
          "enabled": !entry.enabled,
        ])
      _ = await refreshExtensionCatalog()
      return nil
    } catch {
      return L10n.t(
        "workspace.extensions.statusToggleFailed",
        ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      )
    }
  }
}
