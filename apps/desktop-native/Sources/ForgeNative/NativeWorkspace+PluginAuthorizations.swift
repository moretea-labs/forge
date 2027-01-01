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
        agentExtensionsError = L10n.t("workspace.pluginAuth.invalidExtensionCatalogReceipt")
        return
      }
      agentExtensions = inventory
      agentExtensionsError = nil
    } catch {
      guard extensionsStore.agentExtensionsGeneration == gen else { return }
      agentExtensionsError = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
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
        toolSurfaceError = L10n.t("workspace.pluginAuth.invalidToolSurfaceReceipt")
        return
      }
      toolSurface = detail
      toolSurfaceError = nil
    } catch {
      guard extensionsStore.toolSurfaceGeneration == gen else { return }
      toolSurfaceError = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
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
        pluginManagementError = L10n.t("workspace.pluginAuth.missingCatalogReceipt")
        return
      }
      let refreshed = Self.pluginManagementRows(management)
      pluginManagement = refreshed
      pluginManagementError = Self.pluginInstallationWarning(target: item, refreshed: refreshed)
      await loadPluginsPage()
    } catch {
      // A request can have been admitted before transport failure.
      // Do not blindly reinstall, and do not erase the prior list.
      pluginManagementError = L10n.t(
        "workspace.pluginAuth.installResultUnconfirmed",
        ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      )
    }
  }

  nonisolated static func pluginAuthorizationSnapshot(
    _ result: [String: Any], pluginId: String?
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
        let rowPluginId = row["pluginId"] as? String,
        !rowPluginId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
        pluginId == nil || rowPluginId == pluginId,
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
      pluginId: pluginId ?? PluginAuthorizationSnapshot.allPluginsScopeId,
      items: items,
      totalCount: (payload["totalCount"] as? NSNumber)?.intValue ?? items.count,
      truncated: payload["truncated"] as? Bool ?? false
    )
  }

  nonisolated static func pluginAuthorizationRevocationWarning(
    grantId: String, refreshed: PluginAuthorizationSnapshot
  ) -> String? {
    if refreshed.items.contains(where: { $0.grantId == grantId }) {
      return L10n.t("workspace.pluginAuth.authStillActive")
    }
    guard !refreshed.truncated, refreshed.totalCount == refreshed.items.count else {
      return L10n.t("workspace.pluginAuth.incompleteAuthList")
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
        pluginAuthorizationError = ForgeBridgeErrorLocalizer.presentableNotice(
          "PLUGIN_AUTHORIZATION_RESPONSE_INVALID"
        ).message
        return
      }
      pluginAuthorizationSnapshot = snapshot
      pluginAuthorizationError = nil
    } catch {
      guard extensionsStore.pluginAuthorizationGeneration == gen,
        pluginAuthorizationRequestedPluginId == pluginId
      else { return }
      pluginAuthorizationError = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
    }
  }

  func loadAllPluginAuthorizations() async {
    extensionsStore.allPluginAuthorizationsGeneration &+= 1
    let gen = extensionsStore.allPluginAuthorizationsGeneration
    allPluginAuthorizationsLoading = true
    defer {
      if extensionsStore.allPluginAuthorizationsGeneration == gen {
        allPluginAuthorizationsLoading = false
      }
    }
    do {
      let value = try await ForgeBridge.request("read_plugin_authorizations", [:])
      guard extensionsStore.allPluginAuthorizationsGeneration == gen else { return }
      guard let snapshot = Self.pluginAuthorizationSnapshot(value, pluginId: nil) else {
        allPluginAuthorizationsError = ForgeBridgeErrorLocalizer.presentableNotice(
          "PLUGIN_AUTHORIZATION_RESPONSE_INVALID"
        ).message
        return
      }
      allPluginAuthorizationsSnapshot = snapshot
      allPluginAuthorizationsError = nil
    } catch {
      guard extensionsStore.allPluginAuthorizationsGeneration == gen else { return }
      allPluginAuthorizationsError = ForgeBridgeErrorLocalizer.presentableNotice(
        error.localizedDescription
      ).message
    }
  }

  func revokePluginAuthorization(_ item: PluginAuthorizationItem) async {
    guard !revokingPluginAuthorizationIds.contains(item.grantId) else {
      return
    }
    revokingPluginAuthorizationIds.insert(item.grantId)
    let isViewingItemPlugin = pluginAuthorizationRequestedPluginId == item.pluginId
    if isViewingItemPlugin { pluginAuthorizationLoading = true }
    defer {
      revokingPluginAuthorizationIds.remove(item.grantId)
      if isViewingItemPlugin { pluginAuthorizationLoading = false }
    }
    do {
      _ = try await ForgeBridge.request(
        "revoke_plugin_authorization",
        [
          "grantId": item.grantId,
          "reason": "Revoked from Forge Client settings",
        ])
      let allValue = try await ForgeBridge.request("read_plugin_authorizations", [:])
      if let refreshedAll = Self.pluginAuthorizationSnapshot(allValue, pluginId: nil) {
        allPluginAuthorizationsSnapshot = refreshedAll
        allPluginAuthorizationsError = Self.pluginAuthorizationRevocationWarning(
          grantId: item.grantId, refreshed: refreshedAll
        )
      } else {
        allPluginAuthorizationsError = L10n.t("workspace.pluginAuth.revokeResultUnconfirmed")
      }
      if isViewingItemPlugin || pluginAuthorizationSnapshot?.pluginId == item.pluginId {
        let pluginValue = try await ForgeBridge.request(
          "read_plugin_authorizations", ["pluginId": item.pluginId])
        if let refreshed = Self.pluginAuthorizationSnapshot(pluginValue, pluginId: item.pluginId) {
          pluginAuthorizationSnapshot = refreshed
          pluginAuthorizationError = Self.pluginAuthorizationRevocationWarning(
            grantId: item.grantId, refreshed: refreshed
          )
        } else {
          pluginAuthorizationError = L10n.t("workspace.pluginAuth.revokeResultUnconfirmed")
        }
      }
    } catch {
      let unconfirmed = L10n.t("workspace.pluginAuth.revokeResultUnconfirmed")
      allPluginAuthorizationsError = unconfirmed
      if isViewingItemPlugin { pluginAuthorizationError = unconfirmed }
    }
    await loadPluginsPage()
  }
}
