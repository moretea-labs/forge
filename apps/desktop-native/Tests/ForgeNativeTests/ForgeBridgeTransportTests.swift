import XCTest

@testable import ForgeNative

final class ForgeBridgeTransportTests: XCTestCase {
  func testStderrBufferCapsAtMaxBytesAndRetainsTail() {
    let buffer = ForgeBridgeStderrBuffer(maxBytes: 16)
    buffer.append(Data("0123456789".utf8))
    buffer.append(Data("ABCDEFGHIJ".utf8))
    let snapshot = buffer.snapshotText()
    XCTAssertEqual(snapshot, "456789ABCDEFGHIJ")
    XCTAssertEqual(snapshot?.count, 16)
  }

  func testPersistentWorkerTimesOutHungRequestWithoutCrashing() async throws {
    let worker = ForgeBridgePersistentWorker(arguments: ["-c", "sleep 2"])
    let shell = URL(fileURLWithPath: "/bin/sh")
    do {
      _ = try await worker.send(
        executable: shell,
        operation: "read_projects",
        argumentsJSON: Data("{}".utf8),
        timeoutSeconds: 0.1
      )
      XCTFail("Expected FORGE_NATIVE_BRIDGE_TIMEOUT")
    } catch let error as ForgeBridgeError {
      if case .remote(let code) = error {
        XCTAssertEqual(code, "FORGE_NATIVE_BRIDGE_TIMEOUT")
      } else {
        XCTFail("Unexpected ForgeBridgeError: \(error)")
      }
    }
    await worker.shutdown()
  }

  func testReadCoalescerCachesWithinTTLAndInvalidatesOnMutation() async throws {
    let coalescer = ForgeBridgeReadCoalescer()
    let counter = LockedCounter()
    let first = try await coalescer.run(key: "read_projects:{}", ttlSeconds: 5) {
      let n = counter.increment()
      return Data("{\"n\":\(n)}".utf8)
    }
    let second = try await coalescer.run(key: "read_projects:{}", ttlSeconds: 5) {
      let n = counter.increment()
      return Data("{\"n\":\(n)}".utf8)
    }
    XCTAssertEqual(first, second)
    XCTAssertEqual(counter.value, 1)

    await coalescer.invalidateAll()
    let third = try await coalescer.run(key: "read_projects:{}", ttlSeconds: 5) {
      let n = counter.increment()
      return Data("{\"n\":\(n)}".utf8)
    }
    XCTAssertNotEqual(first, third)
    XCTAssertEqual(counter.value, 2)
  }

  func testCoalescerClassificationPreservesCacheAcrossSubsystemInvokes() {
    XCTAssertTrue(ForgeBridgeReadCoalescer.isCoalesceable("ext_subsystem_ui"))
    XCTAssertTrue(ForgeBridgeReadCoalescer.isCoalesceable("ext_catalog"))
    XCTAssertFalse(ForgeBridgeReadCoalescer.shouldInvalidateReadCache("ext_invoke"))
    XCTAssertFalse(ForgeBridgeReadCoalescer.shouldInvalidateReadCache("ext_mcp_read"))
    XCTAssertTrue(ForgeBridgeReadCoalescer.shouldInvalidateReadCache("ext_mcp_mutate"))
    XCTAssertFalse(
      ForgeBridgeReadCoalescer.shouldInvalidateReadCache(
        "managed_api_credential_control", arguments: ["operation": "list"]))
    XCTAssertTrue(
      ForgeBridgeReadCoalescer.shouldInvalidateReadCache(
        "managed_api_credential_control", arguments: ["operation": "create"]))
    XCTAssertFalse(
      ForgeBridgeReadCoalescer.shouldInvalidateReadCache(
        "autopilot_control", arguments: ["action": "status"]))
    XCTAssertGreaterThanOrEqual(
      ForgeBridgeReadCoalescer.timeoutSeconds(for: "login_codex_chatgpt"), 135)
    XCTAssertTrue(ForgeBridgeReadCoalescer.shouldInvalidateReadCache("ext_mutate_def"))
    XCTAssertTrue(ForgeBridgeReadCoalescer.shouldInvalidateReadCache("create_requirement"))
    XCTAssertTrue(NativeWorkspace.isReadOnlySubsystemAction("get_settings"))
    XCTAssertTrue(NativeWorkspace.isReadOnlySubsystemAction("get_output"))
    XCTAssertTrue(NativeWorkspace.isReadOnlySubsystemAction("list_runtime_presets"))
    XCTAssertFalse(NativeWorkspace.isReadOnlySubsystemAction("set_settings"))
    XCTAssertFalse(NativeWorkspace.isReadOnlySubsystemAction("update_item"))
  }

  func testReadCoalescerDoesNotCacheErrorsAndPreventsStaleCachePoisoningAcrossInvalidation()
    async throws
  {
    let coalescer = ForgeBridgeReadCoalescer()
    let attempts = LockedCounter()

    // 1. Thrown errors must never be cached.
    do {
      _ = try await coalescer.run(key: "read_fail:{}", ttlSeconds: 5) {
        _ = attempts.increment()
        throw ForgeBridgeError.remote("TRANSIENT_FAILURE")
      }
      XCTFail("Expected error")
    } catch {}
    let recovered = try await coalescer.run(key: "read_fail:{}", ttlSeconds: 5) {
      let n = attempts.increment()
      return Data("{\"ok\":true,\"attempt\":\(n)}".utf8)
    }
    XCTAssertEqual(attempts.value, 2)
    XCTAssertEqual(String(data: recovered, encoding: .utf8), "{\"ok\":true,\"attempt\":2}")

    // 2. An in-flight read started before invalidateAll() must NOT populate recentCache.
    let started = expectation(description: "slow read started")
    let slowTask = Task {
      try await coalescer.run(key: "read_items:{}", ttlSeconds: 5) {
        started.fulfill()
        try await Task.sleep(nanoseconds: 120_000_000)
        return Data("{\"version\":1}".utf8)
      }
    }
    await fulfillment(of: [started], timeout: 1.0)
    await coalescer.invalidateAll()
    let staleValue = try await slowTask.value
    XCTAssertEqual(String(data: staleValue, encoding: .utf8), "{\"version\":1}")

    // Next read must execute fresh instead of seeing stale version 1.
    let freshValue = try await coalescer.run(key: "read_items:{}", ttlSeconds: 5) {
      Data("{\"version\":2}".utf8)
    }
    XCTAssertEqual(String(data: freshValue, encoding: .utf8), "{\"version\":2}")

    // 3. bypassCache skips recentCache and refreshes the entry.
    let bypassed = try await coalescer.run(key: "read_items:{}", ttlSeconds: 5, bypassCache: true) {
      Data("{\"version\":3}".utf8)
    }
    XCTAssertEqual(String(data: bypassed, encoding: .utf8), "{\"version\":3}")
  }

  func testPersistentWorkerRespondsPromptlyToSwiftTaskCancellation() async throws {
    let worker = ForgeBridgePersistentWorker(arguments: ["-c", "sleep 5"])
    let shell = URL(fileURLWithPath: "/bin/sh")
    let start = Date()
    let task = Task {
      try await worker.send(
        executable: shell,
        operation: "read_projects",
        argumentsJSON: Data("{}".utf8),
        timeoutSeconds: 5.0,
        cancellable: true
      )
    }
    try await Task.sleep(nanoseconds: 60_000_000)
    task.cancel()
    do {
      _ = try await task.value
      XCTFail("Expected CancellationError")
    } catch is CancellationError {
      XCTAssertLessThan(Date().timeIntervalSince(start), 1.5)
    }
    await worker.shutdown()
  }

  func testPersistentWorkerDeliversShortLineWithoutWaitingForEOF() async throws {
    // Persistent worker writes a small NDJSON line (< 64KB) and keeps stdout open.
    let script = """
      while IFS= read -r line; do
        id=$(printf '%s' "$line" | sed -n 's/.*"id":"\\([^"]*\\)".*/\\1/p')
        printf '{"id":"%s","ok":true,"data":{"pong":true}}\\n' "$id"
      done
      """
    let worker = ForgeBridgePersistentWorker(arguments: ["-c", script])
    let shell = URL(fileURLWithPath: "/bin/sh")
    let start = Date()
    let raw = try await worker.send(
      executable: shell,
      operation: "read_codex_chatgpt_status",
      argumentsJSON: Data("{}".utf8),
      timeoutSeconds: 3.0
    )
    XCTAssertLessThan(Date().timeIntervalSince(start), 2.0)
    let json = try XCTUnwrap(JSONSerialization.jsonObject(with: raw) as? [String: Any])
    XCTAssertEqual(json["ok"] as? Bool, true)
    let data = try XCTUnwrap(json["data"] as? [String: Any])
    XCTAssertEqual(data["pong"] as? Bool, true)
    await worker.shutdown()
  }

  func testStderrBufferRetainsLast200LinesAcrossChunks() {
    let buffer = ForgeBridgeStderrBuffer(maxBytes: 65_536, maxLines: 200)
    let all = (1...250).map { "line-\($0)" }.joined(separator: "\n") + "\n"
    buffer.append(Data(all.utf8))
    let lines = buffer.snapshotLines()
    XCTAssertEqual(lines.count, 200)
    XCTAssertEqual(lines.first, "line-51")
    XCTAssertEqual(lines.last, "line-250")
  }

  func testPersistentWorkerBroadcastsPushEventFramesAndIgnoresUnknownEvents() async throws {
    let script = #"""
      while IFS= read -r line; do
        id=$(printf '%s' "$line" | sed -n 's/.*"id":"\([^"]*\)".*/\1/p')
        if [ -n "$id" ]; then
          printf '{"event":"unknown.ignored","payload":{}}\n'
          printf '{"event":"task.updated","payload":{"operation":"create_requirement"}}\n'
          printf '{"event":"decision.created","payload":{"operation":"control_user_request"}}\n'
          printf '{"event":"autopilot.changed","payload":{"operation":"autopilot_control"}}\n'
          printf '{"id":"%s","ok":true,"data":{"done":true}}\n' "$id"
        fi
      done
      """#
    let worker = ForgeBridgePersistentWorker(arguments: ["-c", script])
    let stream = await worker.serverEvents()
    let collector = Task { () -> [String] in
      var names: [String] = []
      for await event in stream {
        names.append(event.name)
        if names.count == 3 { break }
      }
      return names
    }
    let shell = URL(fileURLWithPath: "/bin/sh")
    _ = try await worker.send(
      executable: shell,
      operation: "read_projects",
      argumentsJSON: Data("{}".utf8),
      timeoutSeconds: 3.0
    )
    let received = await collector.value
    XCTAssertEqual(received, ["task.updated", "decision.created", "autopilot.changed"])
    await worker.shutdown()
  }
}

private final class LockedCounter: @unchecked Sendable {
  private let lock = NSLock()
  private var count = 0
  var value: Int {
    lock.lock()
    defer { lock.unlock() }
    return count
  }
  func increment() -> Int {
    lock.lock()
    defer { lock.unlock() }
    count += 1
    return count
  }
}
