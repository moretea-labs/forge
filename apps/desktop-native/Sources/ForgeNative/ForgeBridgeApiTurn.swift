import Darwin
import Foundation

enum ForgeBridgePipeIO {
  /// Reads a single available chunk from a pipe/file descriptor without waiting
  /// for `maxBytes` to fill (unlike `FileHandle.read(upToCount:)`, which loops
  /// until `maxBytes` or EOF and stalls line-delimited streaming IPC).
  /// Returns `Data()` on EOF.
  static func readAvailableChunk(from handle: FileHandle, maxBytes: Int) throws -> Data {
    let fd = handle.fileDescriptor
    var buffer = [UInt8](repeating: 0, count: maxBytes)
    while true {
      let count = Darwin.read(fd, &buffer, maxBytes)
      if count > 0 {
        return Data(buffer[0..<count])
      }
      if count == 0 {
        return Data()
      }
      if errno == EINTR {
        continue
      }
      throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
    }
  }
}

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
  static let defaultMaxLines = 200
  private let lock = NSLock()
  private let maxBytes: Int
  private let maxLines: Int
  private var storage = Data()
  private var lineStorage: [String] = []
  private var partialLine: String = ""
  private var handle: FileHandle?

  init(maxBytes: Int = 16_384, maxLines: Int = ForgeBridgeStderrBuffer.defaultMaxLines) {
    self.maxBytes = maxBytes
    self.maxLines = max(1, maxLines)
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
    let decoded = String(decoding: data, as: UTF8.self)
    lock.lock()
    storage.append(data)
    if storage.count > maxBytes {
      storage.removeFirst(storage.count - maxBytes)
    }
    let combined = partialLine + decoded
    let parts = combined.split(separator: "\n", omittingEmptySubsequences: false)
    if let last = parts.last {
      for segment in parts.dropLast() {
        let trimmed = segment.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
          lineStorage.append(trimmed)
        }
      }
      partialLine = String(last)
      if lineStorage.count > maxLines {
        lineStorage.removeFirst(lineStorage.count - maxLines)
      }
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

  func snapshotLines() -> [String] {
    lock.lock()
    var lines = lineStorage
    let tail = partialLine.trimmingCharacters(in: .whitespacesAndNewlines)
    lock.unlock()
    if !tail.isEmpty {
      lines.append(tail)
    }
    if lines.count > maxLines {
      return Array(lines.suffix(maxLines))
    }
    return lines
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
  static let maxLineBufferBytes = 4 * 1024 * 1024
  static let defaultIdleTimeoutSeconds: TimeInterval = 300
  static let defaultOverallTimeoutSeconds: TimeInterval = 1800

  private enum StreamEvent: Sendable {
    case line(Data)
    case lineOverflow
    case readError(String)
    case eof(exitCode: Int32)
  }

  private let child: Process
  private let input: FileHandle
  private let output: FileHandle
  private let stderrBuffer: ForgeBridgeStderrBuffer?
  private let writeLock = NSLock()
  private let ioQueue = DispatchQueue(
    label: "com.forge.native.api-turn.io",
    qos: .userInitiated
  )
  private var cancelSent = false
  private var inputClosed = false
  private var finalized = false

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

  private func isFinalized() -> Bool {
    writeLock.lock()
    defer { writeLock.unlock() }
    return finalized
  }

  func cancel() {
    writeLock.lock()
    let shouldCancel = !cancelSent && !finalized && child.isRunning
    if shouldCancel {
      cancelSent = true
      if !inputClosed, let data = "{\"action\":\"cancel\"}\n".data(using: .utf8) {
        try? input.write(contentsOf: data)
      }
    }
    writeLock.unlock()

    guard shouldCancel else { return }

    let process = child
    DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 2.0) { [weak self] in
      guard let self, !self.isFinalized(), process.isRunning else { return }
      process.terminate()
      DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 2.0) { [weak self] in
        guard let self, !self.isFinalized(), process.isRunning else { return }
        kill(process.processIdentifier, SIGKILL)
      }
    }
  }

  private func closeInputSafely() {
    writeLock.lock()
    let shouldClose = !inputClosed
    inputClosed = true
    writeLock.unlock()
    if shouldClose { try? input.close() }
  }

  private func finalizeChildProcess(forceTerminate: Bool) -> Int32 {
    writeLock.lock()
    let alreadyFinalized = finalized
    finalized = true
    writeLock.unlock()
    guard !alreadyFinalized else {
      return child.isRunning ? -1 : child.terminationStatus
    }
    closeInputSafely()
    try? output.close()
    if forceTerminate && child.isRunning {
      child.terminate()
    }
    child.waitUntilExit()
    stderrBuffer?.detach()
    return child.terminationStatus
  }

  static func decodeEvent(_ data: Data) -> [String: Any]? {
    guard !data.isEmpty,
      let value = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      value["type"] as? String != nil
    else { return nil }
    return value
  }

  func wait(
    idleTimeoutSeconds: TimeInterval = ForgeApiTurn.defaultIdleTimeoutSeconds,
    overallTimeoutSeconds: TimeInterval = ForgeApiTurn.defaultOverallTimeoutSeconds,
    onProgress: @escaping ([String: Any]) async -> Void
  ) async throws -> [String: Any] {
    let activityLock = NSLock()
    let startedAt = Date()
    var lastActivityAt = startedAt
    var watchdogTimedOut = false

    let stream = AsyncStream<StreamEvent> { continuation in
      self.ioQueue.async { [self] in
        var buffer = Data()
        let newline = Data([0x0A])
        var forceTerminate = false

        while true {
          let chunk: Data
          do {
            chunk = try ForgeBridgePipeIO.readAvailableChunk(from: self.output, maxBytes: 16_384)
          } catch {
            forceTerminate = true
            continuation.yield(.readError(error.localizedDescription))
            break
          }
          if chunk.isEmpty { break }
          activityLock.withLock { lastActivityAt = Date() }
          buffer.append(chunk)
          while let range = buffer.range(of: newline) {
            let line = buffer.subdata(in: buffer.startIndex..<range.lowerBound)
            buffer.removeSubrange(buffer.startIndex..<range.upperBound)
            if !line.isEmpty {
              continuation.yield(.line(line))
            }
          }
          if buffer.count > Self.maxLineBufferBytes {
            forceTerminate = true
            continuation.yield(.lineOverflow)
            break
          }
        }

        if !forceTerminate && !buffer.isEmpty {
          continuation.yield(.line(buffer))
        }
        let exitCode = self.finalizeChildProcess(forceTerminate: forceTerminate)
        continuation.yield(.eof(exitCode: exitCode))
        continuation.finish()
      }
    }

    let watchdogTask = Task.detached(priority: .utility) { [weak self] in
      while !Task.isCancelled {
        try? await Task.sleep(for: .seconds(1))
        guard !Task.isCancelled else { break }
        let now = Date()
        let expired = activityLock.withLock {
          let idleElapsed = now.timeIntervalSince(lastActivityAt)
          let overallElapsed = now.timeIntervalSince(startedAt)
          let didExpire = idleElapsed >= idleTimeoutSeconds || overallElapsed >= overallTimeoutSeconds
          if didExpire {
            watchdogTimedOut = true
          }
          return didExpire
        }
        if expired {
          self?.cancel()
          break
        }
      }
    }

    defer {
      watchdogTask.cancel()
    }

    return try await withTaskCancellationHandler {
      var result: [String: Any]?
      var remoteError: String?
      var exitCode: Int32 = -1

      for await event in stream {
        switch event {
        case .line(let line):
          guard let event = Self.decodeEvent(line), let type = event["type"] as? String else {
            continue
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
        case .lineOverflow:
          self.cancel()
          throw ForgeBridgeError.remote("FORGE_NATIVE_API_LINE_TOO_LONG")
        case .readError(let message):
          self.cancel()
          throw ForgeBridgeError.remote(message)
        case .eof(let code):
          exitCode = code
        }
      }

      let timedOut = activityLock.withLock { watchdogTimedOut }
      if timedOut {
        throw ForgeBridgeError.remote("FORGE_NATIVE_API_TIMEOUT")
      }
      guard exitCode == 0 else {
        if let stderrTail = self.stderrBuffer?.snapshotText(), !stderrTail.isEmpty {
          throw ForgeBridgeError.remote(String(stderrTail.suffix(600)))
        }
        throw ForgeBridgeError.invalidResponse
      }
      if let remoteError { throw ForgeBridgeError.remote(remoteError) }
      guard let result else { throw ForgeBridgeError.invalidResponse }
      return result
    } onCancel: {
      self.cancel()
    }
  }
}
