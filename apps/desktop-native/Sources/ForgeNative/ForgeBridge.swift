import Foundation

/// IPC adapter, not a backend: routes typed requests over a single persistent
/// NDJSON worker process using a strict operation allowlist. No shell or token copy.
enum ForgeBridge {
  static let allowed: Set<String> = [
    "project_list", "project_create", "project_get", "project_resolve", "project_revise",
    "project_attach_requirement",
    "read_projects", "register_project", "read_github_project_items", "read_project_repository",
    "read_repository_access", "set_repository_access", "read_project_overview",
    "read_global_requirements", "read_global_requirement_detail", "read_global_task_execution",
    "read_project_requirement_list", "read_project_plan_list", "read_project_autopilot_statuses",
    "read_project_schedules", "control_project_schedule", "read_project_plugins",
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
    "read_codex_chatgpt_status", "login_codex_chatgpt",
    "runtime_cleanup_preview", "runtime_cleanup_apply", "runtime_process_wait",
    "read_workflow_catalog", "execute_workflow", "set_workflow_lifecycle", "read_event_rules",
    "uninstall_workflow", "install_workflow_package", "read_workflow_config",
    "save_workflow_config",
    "read_workflow_policies", "save_workflow_policy",
    "read_brokered_credentials", "enroll_brokered_credential",
    "refresh_brokered_credential", "revoke_brokered_credential",
    "run_local_security_scan",
    "ext_catalog", "ext_subsystem_ui", "ext_invoke", "ext_mutate_def", "ext_backup",
    "global_backup",
  ]

  static func startApiTurn(_ arguments: [String: Any]) throws -> ForgeApiTurn {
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
}
