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

/// Bounded thread-safe ring buffer capturing child `stderr` without pipe-buffer deadlocks (P1-1).
final class ForgeBridgeStderrBuffer: @unchecked Sendable {
  private let lock = NSLock()
  private let maxBytes: Int
  private var storage = Data()
  private var handle: FileHandle?

  init(maxBytes: Int = 16_384) {
    self.maxBytes = maxBytes
  }

  func attach(to pipe: Pipe) {
    let reading = pipe.fileHandleForReading
    lock.lock()
    handle = reading
    lock.unlock()
    reading.readabilityHandler = { [weak self] fileHandle in
      let data = fileHandle.availableData
      if data.isEmpty {
        fileHandle.readabilityHandler = nil
        return
      }
      self?.append(data)
    }
  }

  func append(_ data: Data) {
    guard !data.isEmpty else { return }
    lock.lock()
    storage.append(data)
    if storage.count > maxBytes {
      storage.removeFirst(storage.count - maxBytes)
    }
    lock.unlock()
  }

  func snapshotText() -> String? {
    lock.lock()
    let data = storage
    lock.unlock()
    guard !data.isEmpty else { return nil }
    let text = String(decoding: data, as: UTF8.self)
      .trimmingCharacters(in: .whitespacesAndNewlines)
    return text.isEmpty ? nil : text
  }

  func detach() {
    lock.lock()
    let current = handle
    handle = nil
    lock.unlock()
    current?.readabilityHandler = nil
  }
}

final class ForgeApiTurn: @unchecked Sendable {
  private let child: Process
  private let input: FileHandle
  private let output: FileHandle
  private let stderrBuffer: ForgeBridgeStderrBuffer?
  private let writeLock = NSLock()
  private var cancelSent = false

  init(
    child: Process,
    input: FileHandle,
    output: FileHandle,
    stderrBuffer: ForgeBridgeStderrBuffer? = nil
  ) {
    self.child = child
    self.input = input
    self.output = output
    self.stderrBuffer = stderrBuffer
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
    try await Task.detached(priority: .userInitiated) { [child, input, output, stderrBuffer] in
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
      stderrBuffer?.detach()
      guard child.terminationStatus == 0 else {
        if let stderrTail = stderrBuffer?.snapshotText(), !stderrTail.isEmpty {
          throw ForgeBridgeError.remote(String(stderrTail.suffix(600)))
        }
        throw ForgeBridgeError.invalidResponse
      }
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

actor ForgeBridgeReadCoalescer {
  static let shared = ForgeBridgeReadCoalescer()
  static let defaultCacheTTLSeconds: TimeInterval = 2.0

  private struct CacheEntry {
    let data: Data
    let expiresAt: Date
  }

  private var inFlight: [String: Task<Data, Error>] = [:]
  private var recentCache: [String: CacheEntry] = [:]

  static func isCoalesceable(_ name: String) -> Bool {
    name.hasPrefix("read_") || name == "project_list" || name == "project_get"
      || name == "ext_catalog"
  }

  static func timeoutSeconds(for operation: String) -> TimeInterval {
    if operation == "read_connection_status" || operation == "read_github_project_items" {
      return 25
    }
    if isCoalesceable(operation) {
      return 20
    }
    return ForgeBridgePersistentWorker.defaultTimeoutSeconds
  }

  func invalidateAll() {
    recentCache.removeAll()
  }

  func run(
    key: String,
    ttlSeconds: TimeInterval = ForgeBridgeReadCoalescer.defaultCacheTTLSeconds,
    operation: @Sendable @escaping () async throws -> Data
  ) async throws -> Data {
    let now = Date()
    if ttlSeconds > 0, let cached = recentCache[key], cached.expiresAt > now {
      return cached.data
    }
    if let existing = inFlight[key] {
      return try await existing.value
    }
    let task = Task { try await operation() }
    inFlight[key] = task
    defer { inFlight[key] = nil }
    let data = try await task.value
    if ttlSeconds > 0 {
      if recentCache.count >= 64 {
        recentCache = recentCache.filter { $0.value.expiresAt > now }
      }
      recentCache[key] = CacheEntry(data: data, expiresAt: Date().addingTimeInterval(ttlSeconds))
    }
    return data
  }
}

actor ForgeBridgePersistentWorker {
  static let shared = ForgeBridgePersistentWorker()
  static let defaultTimeoutSeconds: TimeInterval = 95

  private let arguments: [String]
  private var process: Process?
  private var stdinHandle: FileHandle?
  private var stderrBuffer: ForgeBridgeStderrBuffer?
  private var readerTask: Task<Void, Never>?
  private var pending: [String: CheckedContinuation<Data, Error>] = [:]
  private var timeoutTasks: [String: Task<Void, Never>] = [:]
  private var nextId: UInt64 = 1

  init(arguments: [String] = ["--native-bridge-worker"]) {
    self.arguments = arguments
  }

  func send(
    executable: URL,
    operation: String,
    argumentsJSON: Data,
    timeoutSeconds: TimeInterval = ForgeBridgePersistentWorker.defaultTimeoutSeconds
  ) async throws -> Data {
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

    let timeoutNs = UInt64(max(0.05, timeoutSeconds) * 1_000_000_000)
    return try await withCheckedThrowingContinuation { continuation in
      pending[reqId] = continuation
      timeoutTasks[reqId] = Task { [weak self] in
        try? await Task.sleep(nanoseconds: timeoutNs)
        guard !Task.isCancelled else { return }
        await self?.failPending(
          reqId: reqId,
          error: ForgeBridgeError.remote("FORGE_NATIVE_BRIDGE_TIMEOUT")
        )
      }
      do {
        guard let stdinHandle else {
          failPending(reqId: reqId, error: ForgeBridgeError.invalidResponse)
          return
        }
        try stdinHandle.write(contentsOf: line)
      } catch {
        failPending(reqId: reqId, error: ForgeBridgeError.invalidResponse)
        handleWorkerTermination()
      }
    }
  }

  func shutdown() {
    handleWorkerTermination()
  }

  private func failPending(reqId: String, error: Error) {
    timeoutTasks.removeValue(forKey: reqId)?.cancel()
    guard let continuation = pending.removeValue(forKey: reqId) else { return }
    continuation.resume(throwing: error)
  }

  private func ensureRunning(executable: URL) throws {
    if let process, process.isRunning, stdinHandle != nil { return }
    handleWorkerTermination()

    let child = Process()
    child.executableURL = executable
    child.arguments = arguments
    let input = Pipe()
    let output = Pipe()
    let stderrPipe = Pipe()
    let stderrCapture = ForgeBridgeStderrBuffer()
    stderrCapture.attach(to: stderrPipe)
    child.standardInput = input
    child.standardOutput = output
    child.standardError = stderrPipe
    try child.run()

    self.process = child
    self.stdinHandle = input.fileHandleForWriting
    self.stderrBuffer = stderrCapture
    let stdoutHandle = output.fileHandleForReading

    self.readerTask = Task.detached(priority: .userInitiated) { [weak self] in
      var buffer = Data()
      let newline = Data([0x0A])
      while true {
        let chunk = (try? stdoutHandle.read(upToCount: 8192)) ?? Data()
        if chunk.isEmpty { break }
        buffer.append(chunk)
        while let range = buffer.range(of: newline) {
          let line = buffer.subdata(in: buffer.startIndex..<range.lowerBound)
          buffer.removeSubrange(buffer.startIndex..<range.upperBound)
          await self?.deliverLine(line)
        }
      }
      if !buffer.isEmpty {
        await self?.deliverLine(buffer)
      }
      await self?.handleWorkerTermination()
    }
  }

  private func deliverLine(_ line: Data) {
    guard !line.isEmpty,
      let obj = try? JSONSerialization.jsonObject(with: line) as? [String: Any],
      let reqId = obj["id"] as? String
    else { return }
    timeoutTasks.removeValue(forKey: reqId)?.cancel()
    guard let continuation = pending.removeValue(forKey: reqId) else { return }
    continuation.resume(returning: line)
  }

  private func handleWorkerTermination() {
    readerTask?.cancel()
    readerTask = nil
    try? stdinHandle?.close()
    stdinHandle = nil
    stderrBuffer?.detach()
    let stderrTail = stderrBuffer?.snapshotText()
    stderrBuffer = nil
    if let process, process.isRunning {
      process.terminate()
    }
    process = nil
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
