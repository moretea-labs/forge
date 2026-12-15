import Foundation

enum ForgeBridgeError: LocalizedError {
  case missingHelper, invalidResponse
  case remote(String)
  var errorDescription: String? {
    switch self {
    case .missingHelper: return "Native Forge helper is missing from the app bundle."
    case .invalidResponse: return "Native Forge bridge returned an invalid result."
    case .remote(let message): return message
    }
  }
}

final class ForgeApiTurn: @unchecked Sendable {
  private let child: Process
  private let input: FileHandle
  private let output: FileHandle
  private let writeLock = NSLock()
  private var cancelSent = false

  init(child: Process, input: FileHandle, output: FileHandle) {
    self.child = child
    self.input = input
    self.output = output
  }

  func cancel() {
    writeLock.lock()
    defer { writeLock.unlock() }
    guard !cancelSent, child.isRunning else { return }
    cancelSent = true
    guard let data = "{\"action\":\"cancel\"}\n".data(using: .utf8) else { return }
    input.write(data)
  }

  static func decodeEvent(_ data: Data) -> [String: Any]? {
    guard !data.isEmpty,
      let value = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      value["type"] as? String != nil
    else { return nil }
    return value
  }

  func wait(onProgress: @escaping ([String: Any]) async -> Void) async throws -> [String: Any] {
    try await Task.detached(priority: .userInitiated) { [child, input, output] in
      var buffer = Data()
      var result: [String: Any]?
      var remoteError: String?

      func consume(_ line: Data) async {
        guard let event = Self.decodeEvent(line), let type = event["type"] as? String else {
          return
        }
        if type == "progress", let payload = event["data"] as? [String: Any] {
          await onProgress(payload)
        } else if type == "result", let ok = event["ok"] as? Bool {
          if ok {
            result = event["data"] as? [String: Any]
          } else {
            remoteError = event["error"] as? String ?? "FORGE_NATIVE_API_ERROR"
          }
        }
      }

      while true {
        let chunk = try output.read(upToCount: 4096) ?? Data()
        if chunk.isEmpty { break }
        buffer.append(chunk)
        let newline = Data([0x0A])
        while let range = buffer.range(of: newline) {
          let line = buffer.subdata(in: buffer.startIndex..<range.lowerBound)
          buffer.removeSubrange(buffer.startIndex..<range.upperBound)
          await consume(line)
        }
      }
      if !buffer.isEmpty { await consume(buffer) }
      try? input.close()
      child.waitUntilExit()
      guard child.terminationStatus == 0 else { throw ForgeBridgeError.invalidResponse }
      if let remoteError { throw ForgeBridgeError.remote(remoteError) }
      guard let result else { throw ForgeBridgeError.invalidResponse }
      return result
    }.value
  }
}

final class ForgeBridgeChildProcess: @unchecked Sendable {
  let process: Process
  private let lock = NSLock()
  private var cancellationRequested = false

  init(process: Process = Process()) {
    self.process = process
  }

  var wasCancelled: Bool {
    lock.lock()
    defer { lock.unlock() }
    return cancellationRequested
  }

  func run() throws {
    lock.lock()
    defer { lock.unlock() }
    guard !cancellationRequested else { throw CancellationError() }
    try process.run()
  }

  func cancel() {
    lock.lock()
    defer { lock.unlock() }
    cancellationRequested = true
    if process.isRunning { process.terminate() }
  }
}

private actor ForgeBridgeReadCoalescer {
  static let shared = ForgeBridgeReadCoalescer()
  private var inFlight: [String: Task<Data, Error>] = [:]

  static func isCoalesceable(_ name: String) -> Bool {
    name.hasPrefix("read_") || name == "project_list" || name == "project_get"
      || name == "ext_catalog"
  }

  func run(
    key: String,
    operation: @Sendable @escaping () async throws -> Data
  ) async throws -> Data {
    if let existing = inFlight[key] {
      return try await existing.value
    }
    let task = Task { try await operation() }
    inFlight[key] = task
    defer { inFlight[key] = nil }
    return try await task.value
  }
}

private actor ForgeBridgePersistentWorker {
  static let shared = ForgeBridgePersistentWorker()

  private var process: Process?
  private var stdinHandle: FileHandle?
  private var readerTask: Task<Void, Never>?
  private var pending: [String: CheckedContinuation<Data, Error>] = [:]
  private var nextId: UInt64 = 1

  func send(executable: URL, operation: String, argumentsJSON: Data) async throws -> Data {
    try ensureRunning(executable: executable)
    let reqId = "w-\(nextId)"
    nextId &+= 1

    let escapedOp =
      (try? JSONSerialization.data(withJSONObject: [operation]))
      .flatMap { String(data: $0, encoding: .utf8) }
      .map { String($0.dropFirst().dropLast()) } ?? "\"\(operation)\""
    var line = Data("{\"id\":\"\(reqId)\",\"operation\":\(escapedOp),\"arguments\":".utf8)
    line.append(argumentsJSON)
    line.append(Data("}\n".utf8))
    guard line.count <= 1_048_575 else {
      throw ForgeBridgeError.remote("FORGE_NATIVE_BRIDGE_REQUEST_TOO_LARGE")
    }

    return try await withCheckedThrowingContinuation { continuation in
      pending[reqId] = continuation
      do {
        guard let stdinHandle else {
          pending.removeValue(forKey: reqId)
          continuation.resume(throwing: ForgeBridgeError.invalidResponse)
          return
        }
        try stdinHandle.write(contentsOf: line)
      } catch {
        pending.removeValue(forKey: reqId)
        handleWorkerTermination()
        continuation.resume(throwing: ForgeBridgeError.invalidResponse)
      }
    }
  }

  private func ensureRunning(executable: URL) throws {
    if let process, process.isRunning, stdinHandle != nil { return }
    handleWorkerTermination()

    let child = Process()
    child.executableURL = executable
    child.arguments = ["--native-bridge-worker"]
    let input = Pipe()
    let output = Pipe()
    child.standardInput = input
    child.standardOutput = output
    child.standardError = FileHandle.nullDevice
    try child.run()

    self.process = child
    self.stdinHandle = input.fileHandleForWriting
    let stdoutHandle = output.fileHandleForReading

    self.readerTask = Task.detached(priority: .userInitiated) {
      var buffer = Data()
      let newline = Data([0x0A])
      while true {
        let chunk = (try? stdoutHandle.read(upToCount: 8192)) ?? Data()
        if chunk.isEmpty { break }
        buffer.append(chunk)
        while let range = buffer.range(of: newline) {
          let line = buffer.subdata(in: buffer.startIndex..<range.lowerBound)
          buffer.removeSubrange(buffer.startIndex..<range.upperBound)
          await ForgeBridgePersistentWorker.shared.deliverLine(line)
        }
      }
      if !buffer.isEmpty {
        await ForgeBridgePersistentWorker.shared.deliverLine(buffer)
      }
      await ForgeBridgePersistentWorker.shared.handleWorkerTermination()
    }
  }

  private func deliverLine(_ line: Data) {
    guard !line.isEmpty,
      let obj = try? JSONSerialization.jsonObject(with: line) as? [String: Any],
      let reqId = obj["id"] as? String,
      let continuation = pending.removeValue(forKey: reqId)
    else { return }
    continuation.resume(returning: line)
  }

  private func handleWorkerTermination() {
    readerTask?.cancel()
    readerTask = nil
    try? stdinHandle?.close()
    stdinHandle = nil
    if let process, process.isRunning {
      process.terminate()
    }
    process = nil
    let stranded = pending
    pending.removeAll()
    for (_, continuation) in stranded {
      continuation.resume(throwing: ForgeBridgeError.invalidResponse)
    }
  }
}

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
    child.standardInput = input
    child.standardOutput = output
    child.standardError = FileHandle.nullDevice
    try child.run()
    var line = data
    line.append(0x0A)
    input.fileHandleForWriting.write(line)
    return ForgeApiTurn(
      child: child,
      input: input.fileHandleForWriting,
      output: output.fileHandleForReading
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
    let executeViaWorker: @Sendable () async throws -> Data = {
      try await ForgeBridgePersistentWorker.shared.send(
        executable: executable,
        operation: name,
        argumentsJSON: argumentsJSON
      )
    }
    let reply: Data
    if ForgeBridgeReadCoalescer.isCoalesceable(name),
      let cacheKey = String(data: data, encoding: .utf8)
    {
      reply = try await ForgeBridgeReadCoalescer.shared.run(
        key: cacheKey, operation: executeViaWorker)
    } else {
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
