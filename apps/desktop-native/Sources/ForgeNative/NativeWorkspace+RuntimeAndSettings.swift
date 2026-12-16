import Combine
import ForgeExtensionHost
import Foundation
import SwiftUI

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
      label = "运行时状态已过期"
      detail = "独立恢复能够读取状态，但最近的运行时投影已经过期。"
    } else if ready {
      label = "运行时正常"
      detail = "主运行时正在运行并通过就绪检查。"
    } else if running {
      label = "运行时未就绪"
      detail = "主运行时进程存在，但尚未通过完整就绪检查。"
    } else {
      label = "运行时未运行"
      detail = "主运行时当前未运行；客户端仍只通过独立恢复读取状态。"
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
      "runtime_status": "运行时状态", "active_gateway": "活动网关",
      "runtime_execution_surface": "运行时执行面", "primary_tunnel_runtime": "主隧道",
      "primary_connector_local": "主连接器", "recovery_gateway": "恢复网关",
      "recovery_watchdog": "恢复看门狗", "mcp_initialize": "MCP 初始化",
      "mcp_tools_list": "MCP 工具列表", "mcp_read_only_call": "MCP 只读调用",
      "mcp_session_close": "MCP 会话关闭",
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
        title: controller["title"] as? String ?? "控制器",
        detail: controller["detail"] as? String ?? ""
      ),
      tunnel: ConnectionComponentDetail(
        ready: tunnel["ready"] as? Bool == true,
        title: tunnel["title"] as? String ?? "隧道",
        detail: tunnel["detail"] as? String ?? ""
      ),
      repairAvailable: repair["available"] as? Bool == true,
      repairLabel: repair["label"] as? String ?? "重新连接",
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
    guard let detail else { return loading ? "正在读取运行时" : "Runtime 暂不可用" }
    return detail.label
  }

  nonisolated static func runtimeDescription(_ detail: RuntimeStatusDetail?, loading: Bool)
    -> String
  {
    guard let detail else {
      return loading ? "正在读取主运行时状态。" : "暂时无法读取 Runtime 状态；可刷新或运行诊断。"
    }
    return detail.detail
  }

  nonisolated static func connectionLabel(
    _ detail: ControllerConnectionDetail?, loading: Bool = false
  ) -> String {
    guard let detail else { return loading ? "正在读取连接" : "连接状态未知" }
    if detail.ready { return "配置已就绪" }
    if !detail.configured { return "尚未配置连接" }
    if !detail.controller.ready { return "本机连接未就绪" }
    if !detail.tunnel.ready { return "远程连接未就绪" }
    return "连接未就绪"
  }

  func beginRuntimePageRefresh() -> Bool {
    guard !runtimeLoading, !connectionLoading else { return false }
    runtimeLoading = true
    connectionLoading = true
    return true
  }

  func finishRuntimePageRefresh() {
    runtimeLoading = false
    connectionLoading = false
  }

  func loadRuntimePage() async {
    guard beginRuntimePageRefresh() else { return }
    defer { finishRuntimePageRefresh() }
    async let recoveryResult: Result<[String: Any], Error> = {
      do { return .success(try await ForgeBridge.request("read_recovery_status")) } catch {
        return .failure(error)
      }
    }()
    async let connectionResult: Result<[String: Any], Error> = {
      do { return .success(try await ForgeBridge.request("read_connection_status")) } catch {
        return .failure(error)
      }
    }()
    let (recoveryOutcome, connectionOutcome) = await (recoveryResult, connectionResult)
    var failures: [String] = []
    switch recoveryOutcome {
    case .success(let value):
      runtimeStatus = Self.runtimeStatusDetail(value)
    case .failure(let error):
      runtimeStatus = nil
      failures.append("Runtime：\(error.localizedDescription)")
    }
    switch connectionOutcome {
    case .success(let value):
      if let parsed = Self.controllerConnectionDetail(value) {
        connectionStatus = parsed
      } else {
        failures.append("连接：\(ForgeBridgeError.invalidResponse.localizedDescription)")
      }
    case .failure(let error):
      failures.append("连接：\(error.localizedDescription)")
    }
    self.error = failures.isEmpty ? nil : failures.joined(separator: "\n")
  }

  func diagnoseRuntime() async {
    guard !runtimeLoading else { return }
    runtimeLoading = true
    defer { runtimeLoading = false }
    do {
      let value = try await ForgeBridge.request("verify_recovery_runtime")
      runtimeDiagnostics = Self.runtimeDiagnosticsDetail(value)
      error = nil
    } catch { self.error = error.localizedDescription }
  }

  func configureInitialControllerConnection(_ controller: String) async {
    guard !connectionLoading else { return }
    connectionLoading = true
    defer { connectionLoading = false }
    let tunnel = (controller == "chatgpt" || controller == "mcp") ? "auto" : "none"
    do {
      let value = try await ForgeBridge.request(
        "configure_initial_connection",
        [
          "controller": controller,
          "tunnel": tunnel,
        ])
      guard let parsed = Self.controllerConnectionDetail(value) else {
        throw ForgeBridgeError.invalidResponse
      }
      connectionStatus = parsed
      error = nil
    } catch { self.error = error.localizedDescription }
  }

  func repairControllerConnection() async {
    guard !connectionLoading else { return }
    connectionLoading = true
    defer { connectionLoading = false }
    do {
      let value = try await ForgeBridge.request("repair_connection")
      guard let parsed = Self.controllerConnectionDetail(value) else {
        throw ForgeBridgeError.invalidResponse
      }
      connectionStatus = parsed
      error = nil
    } catch { self.error = error.localizedDescription }
  }

  nonisolated static func localApiSettingsDetail(_ result: [String: Any]) -> LocalApiSettingsDetail?
  {
    guard let defaultProvider = result["defaultProvider"] as? String,
      let rows = result["profiles"] as? [[String: Any]]
    else { return nil }
    let profiles = rows.compactMap { row -> ApiProviderProfileDetail? in
      guard let id = row["id"] as? String,
        let providerId = row["providerId"] as? String,
        let label = row["label"] as? String,
        let endpoint = row["endpoint"] as? String,
        let model = row["model"] as? String,
        let apiProtocol = row["apiProtocol"] as? String
      else { return nil }
      return ApiProviderProfileDetail(
        id: id, providerId: providerId, label: label, endpoint: endpoint, model: model,
        apiProtocol: apiProtocol, credentialRef: row["credentialRef"] as? String,
        hasKey: row["hasKey"] as? Bool == true,
        endpointReady: row["endpointReady"] as? Bool == true
      )
    }
    guard profiles.count == rows.count else { return nil }
    return LocalApiSettingsDetail(
      schemaVersion: (result["schemaVersion"] as? Int) ?? 2,
      defaultProvider: defaultProvider, profiles: profiles
    )
  }

  nonisolated static func managedCredentialDetail(_ result: [String: Any])
    -> ManagedApiCredentialDetail?
  {
    guard let credentialRef = result["credentialRef"] as? String,
      let label = result["label"] as? String,
      let endpoint = result["endpoint"] as? String
    else { return nil }
    return ManagedApiCredentialDetail(
      credentialRef: credentialRef,
      label: label,
      endpoint: endpoint,
      hasSecret: result["hasSecret"] as? Bool == true,
      authorized: result["authorized"] as? Bool == true,
      expiresAt: result["expiresAt"] as? String
    )
  }

  func loadSettingsPage() async {
    guard !settingsLoading else { return }
    settingsLoading = true
    defer { settingsLoading = false }

    async let runtimeRefresh: Void = loadRuntimePage()
    async let codexRefresh: Void = refreshCodexChatgptStatus()
    async let settingsRequest = ForgeBridge.request("read_local_api_settings")
    async let credentialRequest = ForgeBridge.request(
      "managed_api_credential_control", ["operation": "list"])
    var failures: [String] = []

    do {
      let settingsValue = try await settingsRequest
      guard let parsed = Self.localApiSettingsDetail(settingsValue) else {
        throw ForgeBridgeError.invalidResponse
      }
      localApiSettings = parsed
    } catch {
      localApiSettings = nil
      failures.append("API 配置：\(error.localizedDescription)")
    }
    do {
      let value = try await credentialRequest
      let rows = value["credentials"] as? [[String: Any]] ?? []
      managedApiCredentials = rows.compactMap(Self.managedCredentialDetail)
    } catch {
      managedApiCredentials = []
      failures.append("密钥：\(error.localizedDescription)")
    }

    _ = await runtimeRefresh
    _ = await codexRefresh
    if !failures.isEmpty { self.error = failures.joined(separator: "\n") }
  }

  func saveLocalApiSettings(
    defaultProvider: String,
    profiles: [ApiProviderProfileDetail]
  ) async -> Bool {
    guard !settingsLoading else { return false }
    invalidateWorkspaceRefreshRequests()
    settingsLoading = true
    defer { settingsLoading = false }
    do {
      let rows: [[String: Any]] = profiles.map { profile in
        var row: [String: Any] = [
          "id": profile.id,
          "label": profile.label.trimmingCharacters(in: .whitespacesAndNewlines),
          "endpoint": profile.endpoint.trimmingCharacters(in: .whitespacesAndNewlines),
          "model": profile.model.trimmingCharacters(in: .whitespacesAndNewlines),
          "apiProtocol": profile.apiProtocol,
        ]
        if let credentialRef = profile.credentialRef, !credentialRef.isEmpty {
          row["credentialRef"] = credentialRef
        }
        return row
      }
      let value = try await ForgeBridge.request(
        "save_local_api_settings",
        [
          "defaultProvider": defaultProvider,
          "profiles": rows,
        ])
      guard let parsed = Self.localApiSettingsDetail(value) else {
        throw ForgeBridgeError.invalidResponse
      }
      localApiSettings = parsed
      if let provider = parsed.defaultApiProfile?.providerId {
        for index in threads.indices where threads[index].provider == "api" {
          threads[index].provider = provider
          if threads[index].model?.isEmpty != false {
            threads[index].model = parsed.defaultApiProfile?.model
          }
        }
        persist()
      }
      error = nil
      return true
    } catch {
      let message = error.localizedDescription
      self.error =
        message == "FORGE_DESKTOP_API_KEY_MISSING"
        ? "默认远程 API Profile 需要已创建并授权的受管密钥；本机 loopback Endpoint 可留空。"
        : message
      return false
    }
  }

  func reloadManagedApiCredentials() async throws {
    let value = try await ForgeBridge.request(
      "managed_api_credential_control", ["operation": "list"])
    let rows = value["credentials"] as? [[String: Any]] ?? []
    managedApiCredentials = rows.compactMap(Self.managedCredentialDetail)
  }

  func createManagedApiCredential(endpoint: String, label: String? = nil) async -> String? {
    guard !settingsLoading else { return nil }
    invalidateWorkspaceRefreshRequests()
    settingsLoading = true
    defer { settingsLoading = false }
    do {
      var arguments: [String: Any] = [
        "operation": "create",
        "endpoint": endpoint.trimmingCharacters(in: .whitespacesAndNewlines),
      ]
      if let label, !label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        arguments["label"] = label.trimmingCharacters(in: .whitespacesAndNewlines)
      }
      let created = try await ForgeBridge.request("managed_api_credential_control", arguments)
      guard let credentialRef = created["credentialRef"] as? String else {
        throw ForgeBridgeError.invalidResponse
      }
      _ = try await ForgeBridge.request(
        "managed_api_credential_control",
        [
          "operation": "authorize",
          "credentialRef": credentialRef,
          "confirmAuthorization": true,
        ])
      try await reloadManagedApiCredentials()
      error = nil
      return credentialRef
    } catch {
      self.error = error.localizedDescription
      return nil
    }
  }

  func rotateManagedApiCredential(_ credentialRef: String) async -> Bool {
    guard !settingsLoading else { return false }
    invalidateWorkspaceRefreshRequests()
    settingsLoading = true
    defer { settingsLoading = false }
    do {
      _ = try await ForgeBridge.request(
        "managed_api_credential_control",
        [
          "operation": "rotate", "credentialRef": credentialRef,
        ])
      try await reloadManagedApiCredentials()
      error = nil
      return true
    } catch {
      self.error = error.localizedDescription
      return false
    }
  }

  func setManagedApiCredentialAuthorization(_ credentialRef: String, authorized: Bool) async -> Bool
  {
    guard !settingsLoading else { return false }
    invalidateWorkspaceRefreshRequests()
    settingsLoading = true
    defer { settingsLoading = false }
    do {
      var arguments: [String: Any] = [
        "operation": authorized ? "authorize" : "revoke",
        "credentialRef": credentialRef,
      ]
      if authorized { arguments["confirmAuthorization"] = true }
      _ = try await ForgeBridge.request("managed_api_credential_control", arguments)
      try await reloadManagedApiCredentials()
      error = nil
      return true
    } catch {
      self.error = error.localizedDescription
      return false
    }
  }

  func deleteManagedApiCredential(_ credentialRef: String) async -> Bool {
    guard !settingsLoading else { return false }
    invalidateWorkspaceRefreshRequests()
    settingsLoading = true
    defer { settingsLoading = false }
    do {
      _ = try await ForgeBridge.request(
        "managed_api_credential_control",
        [
          "operation": "delete", "credentialRef": credentialRef,
        ])
      try await reloadManagedApiCredentials()
      if let settingsValue = try? await ForgeBridge.request("read_local_api_settings"),
        let parsed = Self.localApiSettingsDetail(settingsValue)
      {
        localApiSettings = parsed
      }
      error = nil
      return true
    } catch {
      self.error = error.localizedDescription
      return false
    }
  }

  static func prettyJSON(_ value: Any) -> String {
    guard JSONSerialization.isValidJSONObject(value),
      let bytes = try? JSONSerialization.data(
        withJSONObject: value, options: [.prettyPrinted, .sortedKeys])
    else { return "" }
    return String(data: bytes, encoding: .utf8) ?? ""
  }

}
