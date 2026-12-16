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
    try child.run()
    var line = data
    line.append(0x0A)
    input.fileHandleForWriting.write(line)
    return ForgeApiTurn(
      child: child,
      input: input.fileHandleForWriting,
      output: output.fileHandleForReading,
      stderrBuffer: stderrCapture
    )
  }

  static func request(_ name: String, _ arguments: [String: Any] = [:]) async throws -> [String:
    Any]
  {
    guard allowed.contains(name) else {
      throw ForgeBridgeError.remote("FORGE_NATIVE_BRIDGE_OPERATION_UNSUPPORTED")
    }
    let data = try JSONSerialization.data(
      withJSONObject: ["operation": name, "arguments": arguments],
      options: [.sortedKeys]
    )
    guard data.count <= 1_048_576 else {
      throw ForgeBridgeError.remote("FORGE_NATIVE_BRIDGE_REQUEST_TOO_LARGE")
    }
    let executable = Bundle.main.bundleURL.appendingPathComponent("Contents/MacOS/forge-desktop")
    guard FileManager.default.isExecutableFile(atPath: executable.path) else {
      throw ForgeBridgeError.missingHelper
    }
    let argumentsJSON = try JSONSerialization.data(
      withJSONObject: arguments,
      options: [.sortedKeys]
    )
    let timeoutSeconds = ForgeBridgeReadCoalescer.timeoutSeconds(for: name)
    let executeViaWorker: @Sendable () async throws -> Data = {
      try await ForgeBridgePersistentWorker.shared.send(
        executable: executable,
        operation: name,
        argumentsJSON: argumentsJSON,
        timeoutSeconds: timeoutSeconds
      )
    }
    let reply: Data
    if ForgeBridgeReadCoalescer.isCoalesceable(name),
      let cacheKey = String(data: data, encoding: .utf8)
    {
      reply = try await ForgeBridgeReadCoalescer.shared.run(
        key: cacheKey, operation: executeViaWorker)
    } else {
      await ForgeBridgeReadCoalescer.shared.invalidateAll()
      reply = try await executeViaWorker()
    }
    guard let envelope = try JSONSerialization.jsonObject(with: reply) as? [String: Any],
      let ok = envelope["ok"] as? Bool
    else {
      throw ForgeBridgeError.invalidResponse
    }
    guard ok else {
      throw ForgeBridgeError.remote(envelope["error"] as? String ?? "FORGE_NATIVE_BRIDGE_ERROR")
    }
    guard let result = envelope["data"] as? [String: Any] else {
      throw ForgeBridgeError.invalidResponse
    }
    return result
  }

  // Only the read-only knowledge lookup is cancellable at the process boundary.
  // Generic bridge requests can contain writes whose outcome must never be guessed.
  static func requestCancellableProjectKnowledge(_ arguments: [String: Any]) async throws
    -> [String: Any]
  {
    let name = "read_project_knowledge"
    guard allowed.contains(name) else {
      throw ForgeBridgeError.remote("FORGE_NATIVE_BRIDGE_OPERATION_UNSUPPORTED")
    }
    let data = try JSONSerialization.data(withJSONObject: [
      "operation": name, "arguments": arguments,
    ])
    guard data.count <= 1_048_576 else {
      throw ForgeBridgeError.remote("FORGE_NATIVE_BRIDGE_REQUEST_TOO_LARGE")
    }
    let executable = Bundle.main.bundleURL.appendingPathComponent("Contents/MacOS/forge-desktop")
    guard FileManager.default.isExecutableFile(atPath: executable.path) else {
      throw ForgeBridgeError.missingHelper
    }
    let child = ForgeBridgeChildProcess()
    child.process.executableURL = executable
    child.process.arguments = ["--native-bridge"]
    let input = Pipe()
    let output = Pipe()
    child.process.standardInput = input
    child.process.standardOutput = output
    child.process.standardError = FileHandle.nullDevice

    return try await withTaskCancellationHandler {
      try await Task.detached(priority: .userInitiated) {
        try child.run()
        input.fileHandleForWriting.write(data)
        try? input.fileHandleForWriting.close()
        let reply = output.fileHandleForReading.readDataToEndOfFile()
        child.process.waitUntilExit()
        if child.wasCancelled { throw CancellationError() }
        guard child.process.terminationStatus == 0,
          let envelope = try JSONSerialization.jsonObject(with: reply) as? [String: Any],
          let ok = envelope["ok"] as? Bool
        else {
          throw ForgeBridgeError.invalidResponse
        }
        guard ok else {
          throw ForgeBridgeError.remote(
            envelope["error"] as? String ?? "FORGE_NATIVE_BRIDGE_ERROR"
          )
        }
        guard let result = envelope["data"] as? [String: Any] else {
          throw ForgeBridgeError.invalidResponse
        }
        return result
      }.value
    } onCancel: {
      child.cancel()
    }
  }
}
