import Foundation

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

actor ForgeBridgeReadCoalescer {
  static let shared = ForgeBridgeReadCoalescer()
  static let defaultCacheTTLSeconds: TimeInterval = 4.0

  private struct CacheEntry {
    let data: Data
    let expiresAt: Date
  }

  private struct InFlightEntry {
    let id: UUID
    let task: Task<Data, Error>
    let epoch: UInt64
    var waiters: Int
  }

  private var inFlight: [String: InFlightEntry] = [:]
  private var recentCache: [String: CacheEntry] = [:]
  private var invalidationEpoch: UInt64 = 0

  static func isCoalesceable(_ name: String) -> Bool {
    name.hasPrefix("read_") || name == "project_list" || name == "project_get"
      || name == "project_resolve" || name == "ext_catalog" || name == "ext_subsystem_ui"
  }

  static func ttlSeconds(for operation: String) -> TimeInterval {
    if operation == "ext_subsystem_ui" || operation == "ext_catalog" {
      return 12.0
    }
    return defaultCacheTTLSeconds
  }

  static func shouldInvalidateReadCache(_ name: String) -> Bool {
    shouldInvalidateReadCache(name, arguments: [:])
  }

  static func shouldInvalidateReadCache(_ name: String, arguments: [String: Any]) -> Bool {
    if isCoalesceable(name) { return false }
    if name == "ext_invoke" || name == "ext_mcp_read" || name == "runtime_process_wait"
      || name == "runtime_cleanup_preview" || name == "verify_recovery_runtime"
      || name == "run_local_security_scan"
    {
      return false
    }
    if name == "managed_api_credential_control" {
      let op = (arguments["operation"] as? String ?? "").lowercased()
      if op == "list" || op == "status" { return false }
    }
    if name == "autopilot_control" {
      let action = (arguments["action"] as? String ?? "").lowercased()
      if action == "status" { return false }
    }
    if name == "global_backup" {
      let action = (arguments["action"] as? String ?? "").lowercased()
      if action == "inspect" || action == "preview_restore" { return false }
    }
    return true
  }

  static func timeoutSeconds(for operation: String) -> TimeInterval {
    if operation == "login_codex_chatgpt" { return 140 }
    if operation == "read_connection_status" || operation == "read_github_project_items" {
      return 25
    }
    if isCoalesceable(operation) { return 20 }
    return ForgeBridgePersistentWorker.defaultTimeoutSeconds
  }

  func invalidateAll() {
    invalidationEpoch &+= 1
    recentCache.removeAll()
    // Drop in-flight coalescing keys so new reads start fresh, while letting existing callers
    // finish cleanly without poisoning recentCache (guarded by `invalidationEpoch == entry.epoch`).
    inFlight.removeAll()
  }

  private func releaseWaiter(key: String, entryId: UUID) {
    guard var entry = inFlight[key], entry.id == entryId else { return }
    entry.waiters -= 1
    if entry.waiters <= 0 {
      inFlight.removeValue(forKey: key)
      entry.task.cancel()
    } else {
      inFlight[key] = entry
    }
  }

  func run(
    key: String,
    ttlSeconds: TimeInterval = ForgeBridgeReadCoalescer.defaultCacheTTLSeconds,
    bypassCache: Bool = false,
    operation: @Sendable @escaping () async throws -> Data
  ) async throws -> Data {
    try Task.checkCancellation()
    let now = Date()
    if !bypassCache, ttlSeconds > 0, let cached = recentCache[key], cached.expiresAt > now {
      return cached.data
    }

    let entry: InFlightEntry
    if !bypassCache, var existing = inFlight[key], existing.epoch == invalidationEpoch {
      existing.waiters += 1
      inFlight[key] = existing
      entry = existing
    } else {
      let epoch = invalidationEpoch
      let created = InFlightEntry(
        id: UUID(),
        task: Task { try await operation() },
        epoch: epoch,
        waiters: 1
      )
      inFlight[key] = created
      entry = created
    }

    let waiterTask = Task { try await entry.task.value }
    let data: Data
    do {
      data = try await withTaskCancellationHandler {
        try await waiterTask.value
      } onCancel: {
        waiterTask.cancel()
      }
    } catch {
      releaseWaiter(key: key, entryId: entry.id)
      throw error
    }

    if inFlight[key]?.id == entry.id {
      inFlight.removeValue(forKey: key)
    }
    if ttlSeconds > 0, invalidationEpoch == entry.epoch {
      let storeNow = Date()
      if recentCache.count >= 64 {
        recentCache = recentCache.filter { $0.value.expiresAt > storeNow }
        if recentCache.count >= 64 {
          let sortedKeys = recentCache.sorted { $0.value.expiresAt < $1.value.expiresAt }.map(\.key)
          for staleKey in sortedKeys.prefix(recentCache.count - 47) {
            recentCache.removeValue(forKey: staleKey)
          }
        }
      }
      recentCache[key] = CacheEntry(
        data: data, expiresAt: storeNow.addingTimeInterval(ttlSeconds))
    }
    return data
  }
}

extension Notification.Name {
  static let forgeBridgeServerEvent = Notification.Name("forgeBridgeServerEvent")
}

struct ForgeBridgeServerEvent: Sendable {
  let name: String
  let payloadJSON: Data
}

actor ForgeBridgePersistentWorker {
  static let shared = ForgeBridgePersistentWorker()
  static let defaultTimeoutSeconds: TimeInterval = 95
  static let maxStdoutLineBufferBytes = 4 * 1024 * 1024
  static let consecutiveTimeoutCircuitBreakerThreshold = 2
  static let supportedEventTypes: Set<String> = [
    "task.updated",
    "decision.created",
    "autopilot.changed",
  ]

  private enum StreamEvent: Sendable {
    case line(Data)
    case eof
  }

  private let arguments: [String]
  private var generation: UInt64 = 0
  private var process: Process?
  private var stdinHandle: FileHandle?
  private var writeQueue: DispatchQueue?
  private var consumerTask: Task<Void, Never>?
  private var stderrBuffer: ForgeBridgeStderrBuffer?
  private var lastTerminatedStderrLines: [String] = []
  private var eventContinuations: [UUID: AsyncStream<ForgeBridgeServerEvent>.Continuation] = [:]
  private var pending: [String: CheckedContinuation<Data, Error>] = [:]
  private var timeoutTasks: [String: Task<Void, Never>] = [:]
  private var nextId: UInt64 = 1
  private var consecutiveTimeouts: Int = 0
  private var consecutiveRestarts: Int = 0
  private var nextRestartAllowedAt: Date?

  init(arguments: [String] = ["--native-bridge-worker"]) {
    self.arguments = arguments
  }

  func send(
    executable: URL,
    operation: String,
    argumentsJSON: Data,
    timeoutSeconds: TimeInterval = ForgeBridgePersistentWorker.defaultTimeoutSeconds,
    cancellable: Bool = false
  ) async throws -> Data {
    try Task.checkCancellation()
    try await ensureRunning(executable: executable)
    let reqId = "w-\(nextId)"
    nextId &+= 1
    let activeGeneration = generation

    let escapedOp =
      (try? JSONSerialization.data(withJSONObject: [operation]))
      .flatMap { String(data: $0, encoding: .utf8) }
      .map { String($0.dropFirst().dropLast()) } ?? "\"\(operation)\""
    let timeoutMs = Int(max(50, timeoutSeconds * 1000))
    var line = Data(
      "{\"id\":\"\(reqId)\",\"operation\":\(escapedOp),\"timeoutMs\":\(timeoutMs),\"arguments\":"
        .utf8
    )
    line.append(argumentsJSON)
    line.append(Data("}\n".utf8))
    guard line.count <= 1_048_575 else {
      throw ForgeBridgeError.remote("FORGE_NATIVE_BRIDGE_REQUEST_TOO_LARGE")
    }

    let timeoutNs = UInt64(max(0.05, timeoutSeconds) * 1_000_000_000)
    return try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { continuation in
        if Task.isCancelled {
          continuation.resume(throwing: CancellationError())
          return
        }
        pending[reqId] = continuation
        timeoutTasks[reqId] = Task { [weak self] in
          try? await Task.sleep(nanoseconds: timeoutNs)
          guard !Task.isCancelled else { return }
          await self?.handleRequestTimeout(
            reqId: reqId,
            generation: activeGeneration,
            sendCancelFrame: cancellable
          )
        }
        guard let stdinHandle, let writeQueue else {
          failPending(reqId: reqId, error: ForgeBridgeError.invalidResponse)
          return
        }
        let payload = line
        writeQueue.async { [weak self] in
          do {
            try stdinHandle.write(contentsOf: payload)
          } catch {
            Task { [weak self] in
              await self?.handleWriteFailure(reqId: reqId, generation: activeGeneration)
            }
          }
        }
      }
    } onCancel: {
      Task { [weak self] in
        await self?.failPending(
          reqId: reqId, error: CancellationError(), sendCancelFrame: cancellable)
      }
    }
  }

  func recentStderrLines() -> [String] {
    if let lines = stderrBuffer?.snapshotLines(), !lines.isEmpty {
      return lines
    }
    return lastTerminatedStderrLines
  }

  func serverEvents() -> AsyncStream<ForgeBridgeServerEvent> {
    let id = UUID()
    return AsyncStream { continuation in
      eventContinuations[id] = continuation
      continuation.onTermination = { [weak self] _ in
        Task { [weak self] in
          await self?.removeEventContinuation(id: id)
        }
      }
    }
  }

  private func removeEventContinuation(id: UUID) {
    eventContinuations.removeValue(forKey: id)
  }

  func shutdown() {
    consecutiveTimeouts = 0
    consecutiveRestarts = 0
    nextRestartAllowedAt = nil
    handleWorkerTermination(generation: nil, applyRestartBackoff: false)
  }

  private func handleRequestTimeout(
    reqId: String,
    generation expectedGen: UInt64,
    sendCancelFrame: Bool
  ) {
    // Only count an actual timeout against the circuit breaker; raced completions/cancellations
    // that already removed `pending[reqId]` must not trip worker termination.
    guard
      failPending(
        reqId: reqId,
        error: ForgeBridgeError.remote("FORGE_NATIVE_BRIDGE_TIMEOUT"),
        sendCancelFrame: sendCancelFrame
      )
    else { return }
    guard expectedGen == generation else { return }
    consecutiveTimeouts += 1
    if consecutiveTimeouts >= Self.consecutiveTimeoutCircuitBreakerThreshold {
      consecutiveTimeouts = 0
      handleWorkerTermination(generation: expectedGen, applyRestartBackoff: true)
    }
  }

  private func handleWriteFailure(reqId: String, generation expectedGen: UInt64) {
    failPending(reqId: reqId, error: ForgeBridgeError.invalidResponse)
    handleWorkerTermination(generation: expectedGen, applyRestartBackoff: true)
  }

  @discardableResult
  private func failPending(reqId: String, error: Error, sendCancelFrame: Bool = false) -> Bool {
    timeoutTasks.removeValue(forKey: reqId)?.cancel()
    guard let continuation = pending.removeValue(forKey: reqId) else { return false }
    if sendCancelFrame, let stdinHandle, let writeQueue {
      let frame = Data("{\"cancel\":\"\(reqId)\"}\n".utf8)
      writeQueue.async { try? stdinHandle.write(contentsOf: frame) }
    }
    continuation.resume(throwing: error)
    return true
  }

  nonisolated static func enrichedProcessEnvironment(
    _ base: [String: String] = ProcessInfo.processInfo.environment
  ) -> [String: String] {
    var env = base
    let home = env["HOME"] ?? NSHomeDirectory()
    let configuredExtra = (env["FORGE_EXTRA_PATH"] ?? "")
      .split(separator: ":")
      .map(String.init)
    let extraDirs = configuredExtra + [
      "/opt/homebrew/bin",
      "/opt/homebrew/sbin",
      "/usr/local/bin",
      "/usr/local/sbin",
      "\(home)/.nix-profile/bin",
      "\(home)/.asdf/shims",
      "\(home)/.local/share/mise/shims",
      "\(home)/.volta/bin",
      "\(home)/.npm-global/bin",
      "\(home)/.local/bin",
      "\(home)/.bun/bin",
      "\(home)/.cargo/bin",
    ]
    var seen = Set<String>()
    var merged: [String] = []
    let existing = (env["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin")
      .split(separator: ":")
      .map(String.init)
    for dir in existing + extraDirs where !dir.isEmpty {
      if seen.insert(dir).inserted { merged.append(dir) }
    }
    env["PATH"] = merged.joined(separator: ":")
    return env
  }

  private func ensureRunning(executable: URL) async throws {
    if let process, process.isRunning, stdinHandle != nil { return }
    if let allowedAt = nextRestartAllowedAt {
      let delay = allowedAt.timeIntervalSinceNow
      if delay > 0 {
        try await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
      }
      nextRestartAllowedAt = nil
    }
    if let process, process.isRunning, stdinHandle != nil { return }
    handleWorkerTermination(generation: nil, applyRestartBackoff: false)

    let child = Process()
    child.executableURL = executable
    child.arguments = arguments
    child.environment = Self.enrichedProcessEnvironment()
    let input = Pipe()
    let output = Pipe()
    let stderrPipe = Pipe()
    let stderrCapture = ForgeBridgeStderrBuffer()
    stderrCapture.attach(to: stderrPipe)
    do {
      child.standardInput = input
      child.standardOutput = output
      child.standardError = stderrPipe
      try child.run()
    } catch {
      stderrCapture.detach()
      throw error
    }

    generation &+= 1
    let workerGen = generation
    let stdinWriter = input.fileHandleForWriting
    let stdoutReader = output.fileHandleForReading
    let stdinQueue = DispatchQueue(
      label: "com.forge.native.bridge.stdin.\(workerGen)", qos: .userInitiated)
    let stdoutQueue = DispatchQueue(
      label: "com.forge.native.bridge.stdout.\(workerGen)", qos: .userInitiated)

    self.process = child
    self.stdinHandle = stdinWriter
    self.writeQueue = stdinQueue
    self.stderrBuffer = stderrCapture

    let stream = AsyncStream<StreamEvent> { continuation in
      stdoutQueue.async {
        defer {
          try? stdoutReader.close()
          continuation.yield(.eof)
          continuation.finish()
        }
        var buffer = Data()
        let newline = Data([0x0A])
        var overflowed = false
        while true {
          let chunk = (try? ForgeBridgePipeIO.readAvailableChunk(from: stdoutReader, maxBytes: 65_536)) ?? Data()
          if chunk.isEmpty { break }
          buffer.append(chunk)
          while let range = buffer.range(of: newline) {
            let line = buffer.subdata(in: buffer.startIndex..<range.lowerBound)
            buffer.removeSubrange(buffer.startIndex..<range.upperBound)
            if !line.isEmpty { continuation.yield(.line(line)) }
          }
          if buffer.count > Self.maxStdoutLineBufferBytes {
            overflowed = true
            break
          }
        }
        if !overflowed && !buffer.isEmpty { continuation.yield(.line(buffer)) }
      }
    }

    self.consumerTask = Task { [weak self] in
      for await event in stream {
        guard let self else { break }
        switch event {
        case .line(let line):
          await self.deliverLine(line, generation: workerGen)
        case .eof:
          await self.handleWorkerTermination(generation: workerGen)
        }
      }
    }
  }

  private func deliverLine(_ line: Data, generation expectedGen: UInt64) {
    guard expectedGen == generation, !line.isEmpty,
      let obj = try? JSONSerialization.jsonObject(with: line) as? [String: Any]
    else { return }
    if let eventName = obj["event"] as? String,
      Self.supportedEventTypes.contains(eventName)
    {
      let payloadObject = obj["payload"] ?? [:]
      let payloadJSON =
        (JSONSerialization.isValidJSONObject(payloadObject)
          ? (try? JSONSerialization.data(withJSONObject: payloadObject))
          : nil) ?? Data("{}".utf8)
      let event = ForgeBridgeServerEvent(name: eventName, payloadJSON: payloadJSON)
      for continuation in eventContinuations.values {
        continuation.yield(event)
      }
      DispatchQueue.main.async {
        NotificationCenter.default.post(
          name: .forgeBridgeServerEvent,
          object: nil,
          userInfo: ["event": eventName]
        )
      }
      return
    }
    guard let reqId = obj["id"] as? String else { return }
    consecutiveTimeouts = 0
    consecutiveRestarts = 0
    nextRestartAllowedAt = nil
    timeoutTasks.removeValue(forKey: reqId)?.cancel()
    guard let continuation = pending.removeValue(forKey: reqId) else { return }
    continuation.resume(returning: line)
  }

  private func handleWorkerTermination(
    generation expectedGen: UInt64?,
    applyRestartBackoff: Bool = true
  ) {
    if let expectedGen, expectedGen != generation { return }
    let hadProcess = process != nil
    generation &+= 1
    if applyRestartBackoff && hadProcess {
      consecutiveRestarts = min(consecutiveRestarts + 1, 5)
      let backoffSeconds = min(5.0, 0.25 * pow(2.0, Double(consecutiveRestarts - 1)))
      nextRestartAllowedAt = Date().addingTimeInterval(backoffSeconds)
    }
    consumerTask?.cancel()
    consumerTask = nil
    let oldStdin = stdinHandle
    let oldWriteQueue = writeQueue
    stdinHandle = nil
    writeQueue = nil
    if let oldStdin {
      if let oldWriteQueue {
        oldWriteQueue.async { try? oldStdin.close() }
      } else {
        try? oldStdin.close()
      }
    }
    if let lines = stderrBuffer?.snapshotLines(), !lines.isEmpty {
      lastTerminatedStderrLines = lines
    }
    let stderrTail = stderrBuffer?.snapshotText()
    stderrBuffer?.detach()
    stderrBuffer = nil
    if let oldProcess = process {
      process = nil
      DispatchQueue.global(qos: .utility).async {
        if oldProcess.isRunning { oldProcess.terminate() }
        oldProcess.waitUntilExit()
      }
    }
    for (_, task) in timeoutTasks { task.cancel() }
    timeoutTasks.removeAll()
    let stranded = pending
    pending.removeAll()
    let failure: Error =
      stderrTail.map { ForgeBridgeError.remote(String($0.suffix(600))) }
      ?? ForgeBridgeError.invalidResponse
    for (_, continuation) in stranded {
      continuation.resume(throwing: failure)
    }
  }
}
