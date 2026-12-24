import Foundation

extension NativeWorkspace {
  func loadLocalDatabaseHealth() async {
    if let raw = try? await ForgeBridge.request("read_local_db_health", [:]) {
      let available = raw["available"] as? Bool ?? false
      runtimeStore.localDatabaseHealth = LocalDatabaseHealthDetail(
        available: available,
        dbPath: raw["dbPath"] as? String ?? "",
        databaseBytes: (raw["databaseBytes"] as? NSNumber)?.int64Value ?? 0,
        requirementCount: raw["requirementCount"] as? Int ?? 0,
        runtimeHistoryRowCount: raw["runtimeHistoryRowCount"] as? Int ?? 0
      )
    }
  }

  func loadMcpServiceStatus() async {
    runtimeStore.mcpServiceLoading = true
    runtimeStore.mcpServiceError = nil
    defer { runtimeStore.mcpServiceLoading = false }
    do {
      let raw = try await ForgeBridge.request("read_mcp_service_status", [:])
      runtimeStore.mcpServiceStatus = McpServiceStatusDetail(
        installed: raw["installed"] as? Bool ?? false,
        enabled: raw["enabled"] as? Bool ?? false,
        running: raw["running"] as? Bool ?? false,
        serviceLabel: raw["serviceLabel"] as? String ?? "",
        host: raw["host"] as? String ?? "127.0.0.1",
        port: raw["port"] as? Int ?? 8787,
        endpoint: raw["endpoint"] as? String ?? "",
        tunnelInstalled: raw["tunnelInstalled"] as? Bool ?? false,
        tunnelRunning: raw["tunnelRunning"] as? Bool ?? false
      )
    } catch {
      let localized = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      runtimeStore.mcpServiceError = localized.isEmpty ? L10n.t("settings.runtime.mcp.loadFailed") : localized
    }
  }

  func setMcpServiceEnabled(_ enabled: Bool, includeTunnel: Bool = false) async {
    runtimeStore.mcpServiceLoading = true
    runtimeStore.mcpServiceError = nil
    defer { runtimeStore.mcpServiceLoading = false }
    do {
      let raw = try await ForgeBridge.request(
        "set_mcp_service_enabled",
        ["enabled": enabled, "includeTunnel": includeTunnel]
      )
      runtimeStore.mcpServiceStatus = McpServiceStatusDetail(
        installed: raw["installed"] as? Bool ?? false,
        enabled: raw["enabled"] as? Bool ?? false,
        running: raw["running"] as? Bool ?? false,
        serviceLabel: raw["serviceLabel"] as? String ?? "",
        host: raw["host"] as? String ?? "127.0.0.1",
        port: raw["port"] as? Int ?? 8787,
        endpoint: raw["endpoint"] as? String ?? "",
        tunnelInstalled: raw["tunnelInstalled"] as? Bool ?? false,
        tunnelRunning: raw["tunnelRunning"] as? Bool ?? false
      )
    } catch {
      let localized = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      runtimeStore.mcpServiceError = localized.isEmpty ? L10n.t("settings.runtime.mcp.toggleFailed") : localized
    }
  }
}
