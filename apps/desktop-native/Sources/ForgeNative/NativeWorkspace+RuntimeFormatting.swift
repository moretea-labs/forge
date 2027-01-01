import Foundation

@MainActor
extension NativeWorkspace {
  nonisolated static func runtimeStatusDetail(_ result: [String: Any]) -> RuntimeStatusDetail {
    let status = result["data"] as? [String: Any] ?? result
    let running = status["running"] as? Bool == true
    let ready = status["ready"] as? Bool == true
    let stale = status["stale"] as? Bool == true
    let snapshot = status["snapshot"] as? [String: Any] ?? [:]
    let reasonCount = (status["reasonCodes"] as? [Any])?.count ?? 0
    let label: String
    let detail: String
    if stale {
      label = L10n.t("workspace.runtime.statusStale")
      detail = L10n.t("workspace.runtime.projectionStale")
    } else if ready {
      label = L10n.t("workspace.runtime.healthy")
      detail = L10n.t("workspace.runtime.primaryHealthy")
    } else if running {
      label = L10n.t("workspace.runtime.notReady")
      detail = L10n.t("workspace.runtime.primaryNotFullyReady")
    } else {
      label = L10n.t("workspace.runtime.notRunning")
      detail = L10n.t("workspace.runtime.primaryNotRunningRecoveryOnly")
    }
    return RuntimeStatusDetail(
      running: running, ready: ready, stale: stale, label: label, detail: detail,
      pid: snapshot["pid"] as? Int,
      releaseId: snapshot["releaseId"] as? String,
      endpoint: snapshot["endpoint"] as? String,
      observedAt: (snapshot["observedAt"] as? String) ?? (status["observedAt"] as? String),
      reasonCount: reasonCount
    )
  }

  nonisolated static func checkoutPathIsGitWorktree(_ root: URL?) -> Bool {
    guard let root else { return false }
    let resolved = root.resolvingSymlinksInPath().standardizedFileURL
    var isDirectory: ObjCBool = false
    guard FileManager.default.fileExists(atPath: resolved.path, isDirectory: &isDirectory),
      isDirectory.boolValue
    else { return false }
    return FileManager.default.fileExists(atPath: resolved.appendingPathComponent(".git").path)
  }

  nonisolated static func runtimeDiagnosticsDetail(_ result: [String: Any])
    -> RuntimeDiagnosticsDetail
  {
    let raw = result["data"] as? [String: Any] ?? result
    let labels = [
      "runtime_status": L10n.t("workspace.runtime.status"), "active_gateway": L10n.t("workspace.runtime.activeGateway"),
      "runtime_execution_surface": L10n.t("workspace.runtime.executionSurface"), "primary_tunnel_runtime": L10n.t("workspace.runtime.primaryTunnel"),
      "primary_connector_local": L10n.t("workspace.runtime.primaryConnector"), "recovery_gateway": L10n.t("workspace.runtime.recoveryGateway"),
      "recovery_watchdog": L10n.t("workspace.runtime.recoveryWatchdog"), "mcp_initialize": L10n.t("workspace.runtime.mcpInit"),
      "mcp_tools_list": L10n.t("workspace.runtime.mcpToolList"), "mcp_read_only_call": L10n.t("workspace.runtime.mcpReadOnlyCall"),
      "mcp_session_close": L10n.t("workspace.runtime.mcpSessionClose"),
    ]
    let probeMap = raw["probes"] as? [String: [String: Any]] ?? [:]
    let probes = probeMap.keys.sorted().map { id in
      RuntimeProbeDetail(id: id, label: labels[id] ?? id, ok: probeMap[id]?["ok"] as? Bool == true)
    }
    let passed = probes.filter(\.ok).count
    return RuntimeDiagnosticsDetail(
      ok: raw["ok"] as? Bool == true,
      checkedAt: raw["at"] as? String,
      passed: passed, failed: probes.count - passed, probes: probes
    )
  }

  nonisolated static func controllerConnectionDetail(_ result: [String: Any])
    -> ControllerConnectionDetail?
  {
    let data = result["data"] as? [String: Any] ?? result
    let value = data["connection"] as? [String: Any] ?? data
    guard let controller = value["controller"] as? [String: Any],
      let tunnel = value["tunnel"] as? [String: Any]
    else { return nil }
    let repair = value["repair"] as? [String: Any] ?? [:]
    let setupRaw = value["setup"] as? [String: Any]
    let nextRaw = setupRaw?["nextAction"] as? [String: Any]
    return ControllerConnectionDetail(
      configured: value["configured"] as? Bool == true,
      ready: value["ready"] as? Bool == true,
      controller: ConnectionComponentDetail(
        ready: controller["ready"] as? Bool == true,
        title: controller["title"] as? String ?? L10n.t("workspace.runtime.controller"),
        detail: controller["detail"] as? String ?? ""
      ),
      tunnel: ConnectionComponentDetail(
        ready: tunnel["ready"] as? Bool == true,
        title: tunnel["title"] as? String ?? L10n.t("workspace.runtime.tunnel"),
        detail: tunnel["detail"] as? String ?? ""
      ),
      repairAvailable: repair["available"] as? Bool == true,
      repairLabel: repair["label"] as? String ?? L10n.t("workspace.runtime.reconnect"),
      setup: setupRaw.map { setup in
        ConnectionSetupNextDetail(
          status: setup["status"] as? String ?? "open",
          id: nextRaw?["id"] as? String,
          summary: nextRaw?["summary"] as? String,
          risk: nextRaw?["risk"] as? String,
          requiresUser: nextRaw?["requiresUser"] as? Bool == true
        )
      }
    )
  }

  nonisolated static func runtimeLabel(_ detail: RuntimeStatusDetail?, loading: Bool) -> String {
    guard let detail else { return loading ? L10n.t("workspace.runtime.readingRuntime") : L10n.t("workspace.runtime.unavailable") }
    return detail.label
  }

  nonisolated static func runtimeDescription(_ detail: RuntimeStatusDetail?, loading: Bool)
    -> String
  {
    guard let detail else {
      return loading ? L10n.t("workspace.runtime.readingPrimaryStatus") : L10n.t("workspace.runtime.readStatusFailedHint")
    }
    return detail.detail
  }

  nonisolated static func connectionLabel(
    _ detail: ControllerConnectionDetail?, loading: Bool = false
  ) -> String {
    guard let detail else { return loading ? L10n.t("workspace.runtime.readingConnection") : L10n.t("workspace.runtime.connectionUnknown") }
    if detail.ready { return L10n.t("workspace.runtime.configReady") }
    if !detail.configured { return L10n.t("workspace.runtime.connectionNotConfigured") }
    if !detail.controller.ready { return L10n.t("workspace.runtime.localConnectionNotReady") }
    if !detail.tunnel.ready { return L10n.t("workspace.runtime.remoteConnectionNotReady") }
    return L10n.t("workspace.runtime.connectionNotReady")
  }

  static func prettyJSON(_ value: Any) -> String {
    guard JSONSerialization.isValidJSONObject(value),
      let bytes = try? JSONSerialization.data(
        withJSONObject: value, options: [.prettyPrinted, .sortedKeys])
    else { return "" }
    return String(data: bytes, encoding: .utf8) ?? ""
  }
}
