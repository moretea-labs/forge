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
}
