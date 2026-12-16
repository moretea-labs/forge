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
  private var inputClosed = false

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
    guard !cancelSent, !inputClosed, child.isRunning else { return }
    cancelSent = true
    guard let data = "{\"action\":\"cancel\"}\n".data(using: .utf8) else { return }
    try? input.write(contentsOf: data)
  }

  private func closeInputSafely() {
    writeLock.lock()
    let shouldClose = !inputClosed
    inputClosed = true
    writeLock.unlock()
    if shouldClose { try? input.close() }
  }

  static func decodeEvent(_ data: Data) -> [String: Any]? {
    guard !data.isEmpty,
      let value = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
      value["type"] as? String != nil
    else { return nil }
    return value
  }

  func wait(onProgress: @escaping ([String: Any]) async -> Void) async throws -> [String: Any] {
    try await withTaskCancellationHandler {
      try await Task.detached(priority: .userInitiated) { [self] in
        defer {
          self.closeInputSafely()
          if self.child.isRunning { self.child.terminate() }
          self.child.waitUntilExit()
          self.stderrBuffer?.detach()
        }
        var buffer = Data()
        var result: [String: Any]?
        var remoteError: String?
        let newline = Data([0x0A])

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
          let chunk = try self.output.read(upToCount: 16_384) ?? Data()
          if chunk.isEmpty { break }
          buffer.append(chunk)
          while let range = buffer.range(of: newline) {
            let line = buffer.subdata(in: buffer.startIndex..<range.lowerBound)
            buffer.removeSubrange(buffer.startIndex..<range.upperBound)
            await consume(line)
          }
        }
        if !buffer.isEmpty { await consume(buffer) }
        self.closeInputSafely()
        self.child.waitUntilExit()
        self.stderrBuffer?.detach()
        guard self.child.terminationStatus == 0 else {
          if let stderrTail = self.stderrBuffer?.snapshotText(), !stderrTail.isEmpty {
            throw ForgeBridgeError.remote(String(stderrTail.suffix(600)))
          }
          throw ForgeBridgeError.invalidResponse
        }
        if let remoteError { throw ForgeBridgeError.remote(remoteError) }
        guard let result else { throw ForgeBridgeError.invalidResponse }
        return result
      }.value
    } onCancel: {
      self.cancel()
    }
  }
}
