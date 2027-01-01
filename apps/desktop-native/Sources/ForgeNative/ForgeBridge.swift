import Foundation

/// IPC adapter, not a backend: routes typed requests over a single persistent
/// NDJSON worker process using a strict operation allowlist. No shell or token copy.
enum ForgeBridge {
  static let allowed: Set<String> = [
    "project_list", "project_create", "project_get", "project_resolve", "project_revise",
    "project_attach_requirement",
    "read_projects", "register_project", "read_github_project_items", "read_project_repository",
    "read_repository_access", "set_repository_access", "set_repository_checkout_policy", "read_project_overview",
    "read_global_requirements", "read_global_requirement_detail", "read_global_task_execution",
    "read_project_requirement_list", "read_project_plan_list", "read_project_autopilot_statuses",
    "read_project_schedules", "control_project_schedule", "create_project_schedule", "update_project_schedule", "read_project_plugins",
    "read_user_requests", "control_user_request",
    "read_requirement_detail", "read_plan_detail", "create_requirement", "create_plan",
    "revise_requirement", "revise_plan", "autopilot_control",
    "read_project_knowledge", "record_user_knowledge", "record_knowledge_feedback",
    "read_recovery_status",
    "verify_recovery_runtime",
    "read_connection_status", "configure_initial_connection", "repair_connection",
    "read_plugin_management", "read_tool_surface", "read_agent_extensions", "read_agent_profile",
    "read_selected_agent_skills", "read_invoked_agent_command", "install_official_plugin",
    "read_plugin_authorizations", "revoke_plugin_authorization",
    "read_agent_git_diff", "commit_agent_git_files", "restore_agent_git_files",
    "read_local_api_settings", "save_local_api_settings", "managed_api_credential_control",
    "list_provider_models",
    "read_codex_chatgpt_status", "login_codex_chatgpt",
    "runtime_cleanup_preview", "runtime_cleanup_apply", "runtime_process_wait",
    "runtime_process_logs", "runtime_process_cancel",
    "read_workflow_catalog", "sync_first_party_workflows", "execute_workflow", "reconcile_workflow", "set_workflow_lifecycle", "read_event_rules",
    "uninstall_workflow", "install_workflow_package", "update_workflow_package", "export_workflow_package", "read_workflow_config",
    "save_workflow_config",
    "read_workflow_policies", "save_workflow_policy",
    "read_brokered_credentials", "enroll_brokered_credential",
    "refresh_brokered_credential", "revoke_brokered_credential",
    "read_local_vault_state", "local_vault_control",
    "run_local_security_scan",
    "ext_catalog", "ext_subsystem_ui", "ext_invoke", "ext_mutate_def", "ext_backup", "ext_mcp_read",
    "global_backup",
    "archive_requirement", "unarchive_requirement", "delete_requirement",
    "history_cleanup_preview", "history_cleanup_apply",
    "read_local_db_health", "read_mcp_service_status", "set_mcp_service_enabled",
    "bot_control",
  ]

  static func startApiTurn(_ arguments: [String: Any]) throws -> ForgeApiTurn {
    guard JSONSerialization.isValidJSONObject(arguments) else {
      throw ForgeBridgeError.remote("FORGE_NATIVE_API_INVALID_ARGUMENTS")
    }
    let data = try JSONSerialization.data(withJSONObject: arguments)
    guard data.count <= 1_048_575 else {
      throw ForgeBridgeError.remote("FORGE_NATIVE_API_REQUEST_TOO_LARGE")
    }
    let executable = Bundle.main.bundleURL.appendingPathComponent("Contents/MacOS/forge-desktop")
    guard FileManager.default.isExecutableFile(atPath: executable.path) else {
      throw ForgeBridgeError.missingHelper
    }
    let child = Process()
    child.executableURL = executable
    child.arguments = ["--native-api-turn"]
    child.environment = ForgeBridgePersistentWorker.enrichedProcessEnvironment()
    let input = Pipe()
    let output = Pipe()
    let stderrPipe = Pipe()
    let stderrCapture = ForgeBridgeStderrBuffer()
    stderrCapture.attach(to: stderrPipe)
    child.standardInput = input
    child.standardOutput = output
    child.standardError = stderrPipe
    do {
      try child.run()
      var line = data
      line.append(0x0A)
      try input.fileHandleForWriting.write(contentsOf: line)
    } catch {
      stderrCapture.detach()
      try? input.fileHandleForWriting.close()
      if child.isRunning { child.terminate() }
      throw error
    }
    return ForgeApiTurn(
      child: child,
      input: input.fileHandleForWriting,
      output: output.fileHandleForReading,
      stderrBuffer: stderrCapture
    )
  }

  static func request(
    _ name: String,
    _ arguments: [String: Any] = [:],
    bypassCache: Bool = false
  ) async throws -> [String: Any] {
    guard allowed.contains(name) else {
      throw ForgeBridgeError.remote("FORGE_NATIVE_BRIDGE_OPERATION_UNSUPPORTED")
    }
    if let directResult = try await tryHandleLocalOperation(name, arguments: arguments) {
      return directResult
    }
    guard JSONSerialization.isValidJSONObject(arguments) else {
      throw ForgeBridgeError.remote("FORGE_NATIVE_BRIDGE_INVALID_ARGUMENTS")
    }
    let argumentsJSON = try JSONSerialization.data(
      withJSONObject: arguments,
      options: [.sortedKeys]
    )
    guard argumentsJSON.count <= 1_048_000 else {
      throw ForgeBridgeError.remote("FORGE_NATIVE_BRIDGE_REQUEST_TOO_LARGE")
    }
    let executable = Bundle.main.bundleURL.appendingPathComponent("Contents/MacOS/forge-desktop")
    guard FileManager.default.isExecutableFile(atPath: executable.path) else {
      throw ForgeBridgeError.missingHelper
    }
    let isReadOnly = ForgeBridgeReadCoalescer.isCoalesceable(name)
    let timeoutSeconds = ForgeBridgeReadCoalescer.timeoutSeconds(for: name)
    let executeViaWorker: @Sendable () async throws -> Data = {
      let raw = try await ForgeBridgePersistentWorker.shared.send(
        executable: executable,
        operation: name,
        argumentsJSON: argumentsJSON,
        timeoutSeconds: timeoutSeconds,
        cancellable: isReadOnly
      )
      // Validate ok==true before returning to the read coalescer so transient
      // remote error envelopes are never cached in `recentCache`.
      guard let envelope = try JSONSerialization.jsonObject(with: raw) as? [String: Any],
        let ok = envelope["ok"] as? Bool
      else {
        throw ForgeBridgeError.invalidResponse
      }
      guard ok else {
        throw ForgeBridgeError.remote(envelope["error"] as? String ?? "FORGE_NATIVE_BRIDGE_ERROR")
      }
      guard envelope["data"] as? [String: Any] != nil else {
        throw ForgeBridgeError.invalidResponse
      }
      return raw
    }
    let reply: Data
    if isReadOnly, let argsText = String(data: argumentsJSON, encoding: .utf8) {
      let cacheKey = "\(name):\(argsText)"
      let ttl = ForgeBridgeReadCoalescer.ttlSeconds(for: name)
      reply = try await ForgeBridgeReadCoalescer.shared.run(
        key: cacheKey,
        ttlSeconds: ttl,
        bypassCache: bypassCache,
        operation: executeViaWorker
      )
    } else {
      let invalidates = ForgeBridgeReadCoalescer.shouldInvalidateReadCache(
        name, arguments: arguments)
      if invalidates {
        await ForgeBridgeReadCoalescer.shared.invalidateAll()
      }
      do {
        reply = try await executeViaWorker()
      } catch {
        if invalidates {
          await ForgeBridgeReadCoalescer.shared.invalidateAll()
        }
        throw error
      }
      if invalidates {
        await ForgeBridgeReadCoalescer.shared.invalidateAll()
      }
    }
    guard let envelope = try JSONSerialization.jsonObject(with: reply) as? [String: Any],
      let result = envelope["data"] as? [String: Any]
    else {
      throw ForgeBridgeError.invalidResponse
    }
    return result
  }

  // Cancellable read-only knowledge lookup over the persistent worker (reuses
  // warm HTTP/MCP session pool and sends a cancel frame on Swift Task cancellation).
  static func requestCancellableProjectKnowledge(_ arguments: [String: Any]) async throws
    -> [String: Any]
  {
    try await request("read_project_knowledge", arguments)
  }

  // MARK: - Local SQLite Direct Path & Independent MCP Service Mode

  private static func tryHandleLocalOperation(
    _ name: String,
    arguments: [String: Any]
  ) async throws -> [String: Any]? {
    switch name {
    case "read_global_requirements":
      return try await Task.detached(priority: .userInitiated) {
        try LocalControlPlaneStore.readGlobalRequirements(arguments)
      }.value

    case "read_global_requirement_detail", "read_requirement_detail":
      guard let reqId = arguments["requirementId"] as? String, !reqId.isEmpty else { return nil }
      return try await Task.detached(priority: .userInitiated) {
        try LocalControlPlaneStore.readRequirementDetail(requirementId: reqId)
      }.value

    case "read_project_requirement_list":
      return try await Task.detached(priority: .userInitiated) {
        var args = arguments
        if args["limit"] == nil { args["limit"] = 50 }
        return try LocalControlPlaneStore.readGlobalRequirements(args)
      }.value

    case "read_project_plan_list":
      return try await Task.detached(priority: .userInitiated) {
        try LocalControlPlaneStore.readProjectPlanList(arguments)
      }.value

    case "project_list":
      return try await Task.detached(priority: .userInitiated) {
        try LocalControlPlaneStore.readSemanticProjects(arguments)
      }.value

    case "archive_requirement":
      guard let reqId = arguments["requirementId"] as? String, !reqId.isEmpty else {
        throw ForgeBridgeError.remote("REQUIREMENT_ID_REQUIRED")
      }
      let reason = arguments["reason"] as? String
      await ForgeBridgeReadCoalescer.shared.invalidateAll()
      return try await Task.detached(priority: .userInitiated) {
        try LocalControlPlaneStore.setRequirementArchived(
          requirementId: reqId, archived: true, reason: reason
        )
      }.value

    case "unarchive_requirement":
      guard let reqId = arguments["requirementId"] as? String, !reqId.isEmpty else {
        throw ForgeBridgeError.remote("REQUIREMENT_ID_REQUIRED")
      }
      await ForgeBridgeReadCoalescer.shared.invalidateAll()
      return try await Task.detached(priority: .userInitiated) {
        try LocalControlPlaneStore.setRequirementArchived(
          requirementId: reqId, archived: false, reason: nil
        )
      }.value

    case "delete_requirement":
      guard let reqId = arguments["requirementId"] as? String, !reqId.isEmpty else {
        throw ForgeBridgeError.remote("REQUIREMENT_ID_REQUIRED")
      }
      await ForgeBridgeReadCoalescer.shared.invalidateAll()
      return try await Task.detached(priority: .userInitiated) {
        try LocalControlPlaneStore.deleteRequirement(requirementId: reqId)
      }.value

    case "history_cleanup_preview":
      let days = arguments["olderThanDays"] as? Int ?? 30
      return try await Task.detached(priority: .userInitiated) {
        try LocalControlPlaneStore.previewHistoryCleanup(olderThanDays: days)
      }.value

    case "history_cleanup_apply":
      let days = arguments["olderThanDays"] as? Int ?? 30
      let reqAction = arguments["requirementAction"] as? String ?? "archive"
      let pruneRuntime = arguments["pruneRuntimeHistory"] as? Bool ?? true
      let vacuum = arguments["vacuumDatabase"] as? Bool ?? true
      await ForgeBridgeReadCoalescer.shared.invalidateAll()
      return try await Task.detached(priority: .userInitiated) {
        try LocalControlPlaneStore.applyHistoryCleanup(
          olderThanDays: days,
          requirementAction: reqAction,
          pruneRuntimeHistory: pruneRuntime,
          vacuumDatabase: vacuum
        )
      }.value

    case "read_local_db_health":
      return await Task.detached(priority: .utility) {
        LocalControlPlaneStore.readLocalDatabaseHealth()
      }.value

    case "read_mcp_service_status":
      return await Task.detached(priority: .userInitiated) {
        readLocalMcpServiceStatus()
      }.value

    case "set_mcp_service_enabled":
      let enabled = arguments["enabled"] as? Bool ?? false
      let includeTunnel = arguments["includeTunnel"] as? Bool ?? false
      return try await Task.detached(priority: .userInitiated) {
        try setLocalMcpServiceEnabled(enabled: enabled, includeTunnel: includeTunnel)
      }.value

    case "ext_catalog", "ext_subsystem_ui", "read_user_requests":
      return try await Task.detached(priority: .userInitiated) {
        try LocalControlPlaneStore.tryHandleLocalFilesystemOperation(name, arguments: arguments)
      }.value

    case "ext_mutate_def", "control_user_request":
      let result = try await Task.detached(priority: .userInitiated) {
        try LocalControlPlaneStore.tryHandleLocalFilesystemOperation(name, arguments: arguments)
      }.value
      if result != nil {
        await ForgeBridgeReadCoalescer.shared.invalidateAll()
      }
      return result

    default:
      return nil
    }
  }

  private static func discoverLaunchAgentPlist(prefix: String) -> (label: String, path: String)? {
    let fm = FileManager.default
    let dir = fm.homeDirectoryForCurrentUser.appendingPathComponent("Library/LaunchAgents")
    guard let items = try? fm.contentsOfDirectory(atPath: dir.path) else { return nil }
    let matches =
      items
      .filter { $0.hasPrefix(prefix) && $0.hasSuffix(".plist") }
      .sorted()
    guard let file = matches.first else { return nil }
    let label = String(file.dropLast(".plist".count))
    return (label: label, path: dir.appendingPathComponent(file).path)
  }

  static func runLaunchctlWithStderr(
    _ args: [String],
    timeoutSeconds: TimeInterval = 5.0
  ) -> (exitCode: Int32, stdout: String, stderr: String) {
    let proc = Process()
    let launchctlPath = ProcessInfo.processInfo.environment["FORGE_LAUNCHCTL_PATH"]?
      .trimmingCharacters(in: .whitespacesAndNewlines)
    proc.executableURL = URL(
      fileURLWithPath: (launchctlPath?.isEmpty == false ? launchctlPath! : "/bin/launchctl"))
    proc.arguments = args
    let outPipe = Pipe()
    let errPipe = Pipe()
    proc.standardOutput = outPipe
    proc.standardError = errPipe

    let exitSemaphore = DispatchSemaphore(value: 0)
    proc.terminationHandler = { _ in
      exitSemaphore.signal()
    }

    do {
      try proc.run()
    } catch {
      proc.terminationHandler = nil
      return (-1, "", error.localizedDescription)
    }

    let ioGroup = DispatchGroup()
    let lock = NSLock()
    var outData = Data()
    var errData = Data()

    ioGroup.enter()
    DispatchQueue.global(qos: .utility).async {
      let data = outPipe.fileHandleForReading.readDataToEndOfFile()
      lock.lock()
      outData = data
      lock.unlock()
      ioGroup.leave()
    }

    ioGroup.enter()
    DispatchQueue.global(qos: .utility).async {
      let data = errPipe.fileHandleForReading.readDataToEndOfFile()
      lock.lock()
      errData = data
      lock.unlock()
      ioGroup.leave()
    }

    let waitResult = exitSemaphore.wait(timeout: .now() + timeoutSeconds)
    var timedOut = false
    if waitResult == .timedOut {
      timedOut = true
      if proc.isRunning {
        proc.terminate()
      }
      _ = exitSemaphore.wait(timeout: .now() + 1.0)
      if proc.isRunning {
        kill(proc.processIdentifier, SIGKILL)
        _ = exitSemaphore.wait(timeout: .now() + 0.5)
      }
    } else {
      proc.waitUntilExit()
    }

    _ = ioGroup.wait(timeout: .now() + 1.0)
    try? outPipe.fileHandleForReading.close()
    try? errPipe.fileHandleForReading.close()

    if timedOut {
      return (-1, "", "launchctl timed out")
    }
    lock.lock()
    let capturedOut = outData
    let capturedErr = errData
    lock.unlock()
    let stdoutText = String(data: capturedOut, encoding: .utf8) ?? ""
    let stderrText = String(data: capturedErr, encoding: .utf8) ?? ""
    return (proc.terminationStatus, stdoutText, stderrText)
  }

  private static func runLaunchctl(
    _ args: [String],
    timeoutSeconds: TimeInterval = 5.0
  ) -> (exitCode: Int32, stdout: String) {
    let result = runLaunchctlWithStderr(args, timeoutSeconds: timeoutSeconds)
    return (result.exitCode, result.stdout)
  }

  private static func formatLoopbackEndpoint(host: String, port: Int) -> String {
    var comps = URLComponents()
    comps.scheme = "http"
    comps.host = host
    comps.port = port
    comps.path = "/mcp"
    return comps.string ?? "\(host):\(port)/mcp"
  }

  private static func readMcpRuntimeEndpoint() -> (host: String, port: Int, endpoint: String) {
    let fm = FileManager.default
    let home = fm.homeDirectoryForCurrentUser
    let candidates = [
      home.appendingPathComponent(".forge/mcp/mcp.runtime.json"),
      home.appendingPathComponent(".forge/controller/mcp/mcp.runtime.json"),
    ]
    for url in candidates {
      if let data = try? Data(contentsOf: url),
        let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
      {
        let host = (obj["host"] as? String) ?? "127.0.0.1"
        let port = (obj["port"] as? Int) ?? 8787
        return (host, port, formatLoopbackEndpoint(host: host, port: port))
      }
    }
    return ("127.0.0.1", 8787, formatLoopbackEndpoint(host: "127.0.0.1", port: 8787))
  }

  private static func readLocalMcpServiceStatus() -> [String: Any] {
    let uid = getuid()
    let gateway = discoverLaunchAgentPlist(prefix: "com.moretea.forge.mcp-gateway.")
    let tunnel = discoverLaunchAgentPlist(prefix: "com.moretea.forge.secure-tunnel.")
    let runtimeInfo = readMcpRuntimeEndpoint()

    var gatewayRunning = false
    if let gateway {
      let res = runLaunchctl(["print", "gui/\(uid)/\(gateway.label)"])
      gatewayRunning = (res.exitCode == 0) && res.stdout.contains("state = running")
    }
    var tunnelRunning = false
    if let tunnel {
      let res = runLaunchctl(["print", "gui/\(uid)/\(tunnel.label)"])
      tunnelRunning = (res.exitCode == 0) && res.stdout.contains("state = running")
    }
    return [
      "installed": gateway != nil,
      "enabled": gatewayRunning,
      "running": gatewayRunning,
      "serviceLabel": gateway?.label ?? "",
      "host": runtimeInfo.host,
      "port": runtimeInfo.port,
      "endpoint": runtimeInfo.endpoint,
      "tunnelInstalled": tunnel != nil,
      "tunnelRunning": tunnelRunning,
    ]
  }

  private static func setLocalMcpServiceEnabled(enabled: Bool, includeTunnel: Bool) throws
    -> [String: Any]
  {
    let uid = getuid()
    let domain = "gui/\(uid)"
    guard let gateway = discoverLaunchAgentPlist(prefix: "com.moretea.forge.mcp-gateway.") else {
      throw ForgeBridgeError.remote("MCP_GATEWAY_SERVICE_NOT_INSTALLED")
    }
    let tunnel = discoverLaunchAgentPlist(prefix: "com.moretea.forge.secure-tunnel.")

    if enabled {
      _ = runLaunchctl(["bootstrap", domain, gateway.path])
      _ = runLaunchctl(["enable", "\(domain)/\(gateway.label)"])
      _ = runLaunchctl(["kickstart", "-k", "\(domain)/\(gateway.label)"])
      if includeTunnel, let tunnel {
        _ = runLaunchctl(["bootstrap", domain, tunnel.path])
        _ = runLaunchctl(["kickstart", "-k", "\(domain)/\(tunnel.label)"])
      }
    } else {
      _ = runLaunchctl(["bootout", "\(domain)/\(gateway.label)"])
      if includeTunnel, let tunnel {
        _ = runLaunchctl(["bootout", "\(domain)/\(tunnel.label)"])
      }
    }

    // Persist user preference independently of MCP server
    try ForgeMcpModePreferenceStore.write(enabled: enabled)

    return readLocalMcpServiceStatus()
  }
}

enum ForgeMcpModePreferenceStore {
  static var defaultURL: URL {
    FileManager.default.homeDirectoryForCurrentUser
      .appendingPathComponent(".forge/client-mcp-mode.json")
  }

  static func write(
    enabled: Bool,
    updatedAt: String = ForgeISO8601.nowString(),
    to url: URL = defaultURL,
    fileManager: FileManager = .default
  ) throws {
    try fileManager.createDirectory(
      at: url.deletingLastPathComponent(),
      withIntermediateDirectories: true
    )
    let prefObj: [String: Any] = [
      "mcpServiceEnabled": enabled,
      "updatedAt": updatedAt,
    ]
    let data = try JSONSerialization.data(withJSONObject: prefObj, options: [.prettyPrinted])
    try data.write(to: url, options: .atomic)
  }
}
