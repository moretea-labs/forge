import Foundation

extension NativeWorkspace {
  func loadAgentExtensions() async {
    guard let targetRepoId = repoId else { return }
    let targetCheckoutId = checkoutId
    extensionsStore.agentExtensionsGeneration &+= 1
    let gen = extensionsStore.agentExtensionsGeneration
    agentExtensionsLoading = true
    defer { if extensionsStore.agentExtensionsGeneration == gen { agentExtensionsLoading = false } }
    do {
      var args: [String: Any] = ["repoId": targetRepoId]
      if let targetCheckoutId { args["checkoutId"] = targetCheckoutId }
      let value = try await ForgeBridge.request("read_agent_extensions", args)
      guard extensionsStore.agentExtensionsGeneration == gen, repoId == targetRepoId,
        checkoutId == targetCheckoutId
      else { return }
      guard let inventory = Self.agentExtensionInventory(value) else {
        agentExtensionsError = "扩展目录回执无效。"
        return
      }
      agentExtensions = inventory
      agentExtensionsError = nil
    } catch {
      guard extensionsStore.agentExtensionsGeneration == gen else { return }
      agentExtensionsError = error.localizedDescription
    }
  }

  func loadToolSurface() async {
    let targetRepoId = repoId
    let targetCheckoutId = checkoutId
    extensionsStore.toolSurfaceGeneration &+= 1
    let gen = extensionsStore.toolSurfaceGeneration
    toolSurfaceLoading = true
    defer { if extensionsStore.toolSurfaceGeneration == gen { toolSurfaceLoading = false } }
    do {
      var args: [String: Any] = [:]
      if let targetRepoId { args["repoId"] = targetRepoId }
      if let targetCheckoutId { args["checkoutId"] = targetCheckoutId }
      let value = try await ForgeBridge.request("read_tool_surface", args)
      guard extensionsStore.toolSurfaceGeneration == gen, repoId == targetRepoId,
        checkoutId == targetCheckoutId
      else { return }
      guard let detail = Self.toolSurfaceDetail(value) else {
        toolSurfaceError = "Controller 工具面回执无效。"
        return
      }
      toolSurface = detail
      toolSurfaceError = nil
    } catch {
      guard extensionsStore.toolSurfaceGeneration == gen else { return }
      toolSurfaceError = error.localizedDescription
    }
  }

  func loadAgentCapabilities() async {
    async let pluginRefresh: Void = loadPluginManagement()
    async let toolRefresh: Void = loadToolSurface()
    async let extensionRefresh: Void = loadAgentExtensions()
    _ = await (pluginRefresh, toolRefresh, extensionRefresh)
  }

  func loadPluginManagement() async {
    guard !pluginManagementLoading else { return }
    pluginManagementLoading = true
    defer { pluginManagementLoading = false }
    do {
      let value = try await ForgeBridge.request("read_plugin_management")
      pluginManagement = Self.pluginManagementRows(value)
      pluginManagementError = nil
    } catch {
      // A failed refresh must not erase the last confirmed directory.
      pluginManagementError = Self.pluginManagementLoadErrorMessage(error.localizedDescription)
    }
  }

  func installOfficialPlugin(_ item: PluginManagementItem) async {
    guard item.compatible, item.installedVersion != item.version, !pluginManagementLoading else {
      return
    }
    pluginManagementLoading = true
    defer { pluginManagementLoading = false }
    do {
      let value = try await ForgeBridge.request(
        "install_official_plugin", ["pluginId": item.pluginId])
      guard let management = value["management"] as? [String: Any],
        management["plugins"] is [[String: Any]]
      else {
        pluginManagementError = "安装请求已返回，但未提供插件目录回执，请刷新确认实际安装状态。"
        return
      }
      let refreshed = Self.pluginManagementRows(management)
      pluginManagement = refreshed
      pluginManagementError = Self.pluginInstallationWarning(target: item, refreshed: refreshed)
      await loadPluginsPage()
    } catch {
      // A request can have been admitted before transport failure.
      // Do not blindly reinstall, and do not erase the prior list.
      pluginManagementError = "无法确认插件安装结果：\(error.localizedDescription)。请刷新核对后再操作。"
    }
  }

  nonisolated static func pluginAuthorizationSnapshot(
    _ result: [String: Any], pluginId: String
  ) -> PluginAuthorizationSnapshot? {
    let candidates = [
      result,
      result["result"] as? [String: Any] ?? [:],
      result["data"] as? [String: Any] ?? [:],
      (result["result"] as? [String: Any])?["data"] as? [String: Any] ?? [:],
    ]
    guard let payload = candidates.first(where: { $0["authorizations"] is [[String: Any]] }),
      let rows = payload["authorizations"] as? [[String: Any]]
    else { return nil }
    let items = rows.compactMap { row -> PluginAuthorizationItem? in
      guard let grantId = row["grantId"] as? String,
        let rowPluginId = row["pluginId"] as? String, rowPluginId == pluginId,
        let capabilityId = row["capabilityId"] as? String,
        let target = row["target"] as? [String: Any],
        let targetKind = target["kind"] as? String,
        let targetId = target["id"] as? String,
        let scopes = row["scopes"] as? [String],
        let riskCeiling = row["riskCeiling"] as? String,
        let expiresAt = row["expiresAt"] as? String
      else { return nil }
      return PluginAuthorizationItem(
        grantId: grantId, pluginId: rowPluginId, capabilityId: capabilityId,
        targetKind: targetKind, targetId: targetId, scopes: scopes,
        riskCeiling: riskCeiling, expiresAt: expiresAt
      )
    }
    guard items.count == rows.count else { return nil }
    return PluginAuthorizationSnapshot(
      pluginId: pluginId, items: items,
      totalCount: (payload["totalCount"] as? NSNumber)?.intValue ?? items.count,
      truncated: payload["truncated"] as? Bool ?? false
    )
  }

  nonisolated static func pluginAuthorizationRevocationWarning(
    grantId: String, refreshed: PluginAuthorizationSnapshot
  ) -> String? {
    if refreshed.items.contains(where: { $0.grantId == grantId }) {
      return "授权仍然有效，请刷新核对后再操作。"
    }
    guard !refreshed.truncated, refreshed.totalCount == refreshed.items.count else {
      return "授权列表不完整，无法确认撤销结果；请刷新后核对。"
    }
    return nil
  }

  func loadPluginAuthorizations(for pluginId: String) async {
    guard !pluginId.isEmpty else { return }
    extensionsStore.pluginAuthorizationGeneration &+= 1
    let gen = extensionsStore.pluginAuthorizationGeneration
    pluginAuthorizationRequestedPluginId = pluginId
    if pluginAuthorizationSnapshot?.pluginId != pluginId {
      pluginAuthorizationSnapshot = nil
      pluginAuthorizationError = nil
    }
    pluginAuthorizationLoading = true
    defer {
      if extensionsStore.pluginAuthorizationGeneration == gen { pluginAuthorizationLoading = false }
    }
    do {
      let value = try await ForgeBridge.request(
        "read_plugin_authorizations", ["pluginId": pluginId])
      guard extensionsStore.pluginAuthorizationGeneration == gen,
        pluginAuthorizationRequestedPluginId == pluginId
      else { return }
      guard let snapshot = Self.pluginAuthorizationSnapshot(value, pluginId: pluginId) else {
        pluginAuthorizationError = "PLUGIN_AUTHORIZATION_RESPONSE_INVALID"
        return
      }
      pluginAuthorizationSnapshot = snapshot
      pluginAuthorizationError = nil
    } catch {
      guard extensionsStore.pluginAuthorizationGeneration == gen,
        pluginAuthorizationRequestedPluginId == pluginId
      else { return }
      pluginAuthorizationError = error.localizedDescription
    }
  }

  func revokePluginAuthorization(_ item: PluginAuthorizationItem) async {
    guard !pluginAuthorizationLoading, pluginAuthorizationRequestedPluginId == item.pluginId else {
      return
    }
    pluginAuthorizationLoading = true
    do {
      _ = try await ForgeBridge.request(
        "revoke_plugin_authorization",
        [
          "grantId": item.grantId,
          "reason": "Revoked from Forge Client plugin settings",
        ])
      let value = try await ForgeBridge.request(
        "read_plugin_authorizations", ["pluginId": item.pluginId])
      guard let refreshed = Self.pluginAuthorizationSnapshot(value, pluginId: item.pluginId) else {
        pluginAuthorizationError = "无法确认撤销结果，请刷新授权列表核对后再操作。"
        pluginAuthorizationLoading = false
        await loadPluginsPage()
        return
      }
      pluginAuthorizationSnapshot = refreshed
      pluginAuthorizationError = Self.pluginAuthorizationRevocationWarning(
        grantId: item.grantId, refreshed: refreshed
      )
    } catch {
      pluginAuthorizationError = "无法确认撤销结果，请刷新授权列表核对后再操作。"
    }
    pluginAuthorizationLoading = false
    await loadPluginsPage()
  }
}
