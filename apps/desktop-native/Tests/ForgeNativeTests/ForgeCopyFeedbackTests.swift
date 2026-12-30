import XCTest
@testable import ForgeNative

final class ForgeCopyFeedbackTests: XCTestCase {
  @MainActor
  private func waitUntil(
    timeoutNanoseconds: UInt64 = 500_000_000,
    _ condition: @MainActor () -> Bool
  ) async -> Bool {
    let deadline = DispatchTime.now().uptimeNanoseconds + timeoutNanoseconds
    while DispatchTime.now().uptimeNanoseconds < deadline {
      if condition() { return true }
      await Task.yield()
    }
    return condition()
  }

  @MainActor
  func testCopyWritesPayloadAndAutoResetsAfterDuration() async {
    var written: [String] = []
    var sleepContinuation: CheckedContinuation<Void, Error>?
    let controller = ForgeCopyFeedbackController(
      writer: { written.append($0) },
      sleep: { _ in
        try await withCheckedThrowingContinuation { cont in
          sleepContinuation = cont
        }
      }
    )

    controller.copy("hello-patch", key: "patch:a.swift")
    XCTAssertEqual(written, ["hello-patch"])
    XCTAssertTrue(controller.isCopied("patch:a.swift"))
    XCTAssertFalse(controller.isCopied("path:a.swift"))

    let started = await waitUntil { sleepContinuation != nil }
    XCTAssertTrue(started)
    sleepContinuation?.resume()

    let cleared = await waitUntil { controller.copiedKey == nil }
    XCTAssertTrue(cleared)
    XCTAssertNil(controller.copiedKey)
  }

  @MainActor
  func testRapidReCopyCancelsPreviousTimerSoNewKeyDoesNotFlicker() async {
    var written: [String] = []
    var continuations: [CheckedContinuation<Void, Error>] = []
    let controller = ForgeCopyFeedbackController(
      writer: { written.append($0) },
      sleep: { _ in
        try await withCheckedThrowingContinuation { cont in
          continuations.append(cont)
        }
      }
    )

    controller.copy("first", key: "k1")
    let firstStarted = await waitUntil { continuations.count == 1 }
    XCTAssertTrue(firstStarted)
    XCTAssertEqual(controller.copiedKey, "k1")

    controller.copy("second", key: "k2")
    let secondStarted = await waitUntil { continuations.count == 2 }
    XCTAssertTrue(secondStarted)
    XCTAssertEqual(controller.copiedKey, "k2")
    XCTAssertEqual(written, ["first", "second"])

    // Even if the first sleep resumes late, it must not clear k2.
    continuations[0].resume()
    await Task.yield()
    await Task.yield()
    XCTAssertEqual(controller.copiedKey, "k2")

    // Resolving the latest sleep clears k2.
    continuations[1].resume()
    let cleared = await waitUntil { controller.copiedKey == nil }
    XCTAssertTrue(cleared)
    XCTAssertNil(controller.copiedKey)
  }

  @MainActor
  func testResetClearsStateImmediatelyAndIgnoresLateTimer() async {
    var sleepContinuation: CheckedContinuation<Void, Error>?
    let controller = ForgeCopyFeedbackController(
      writer: { _ in },
      sleep: { _ in
        try await withCheckedThrowingContinuation { cont in
          sleepContinuation = cont
        }
      }
    )

    controller.copy("payload", key: "k1")
    let started = await waitUntil { sleepContinuation != nil }
    XCTAssertTrue(started)
    XCTAssertTrue(controller.isCopied("k1"))

    controller.reset()
    XCTAssertNil(controller.copiedKey)

    sleepContinuation?.resume()
    await Task.yield()
    await Task.yield()
    XCTAssertNil(controller.copiedKey)
  }

  func testWorkspaceNoticeDiagnosticsClipboardPrefersDiagnosticDetail() {
    let withDetail = ForgeBridgeErrorLocalizer.LocalizedNotice(
      message: "Friendly message",
      diagnosticDetail: "  ERR_TIMEOUT: gateway unreachable  "
    )
    XCTAssertEqual(
      WorkspaceNoticeButton.diagnosticsClipboardText(
        rawError: "raw fallback",
        notice: withDetail
      ),
      "ERR_TIMEOUT: gateway unreachable"
    )

    let emptyDetail = ForgeBridgeErrorLocalizer.LocalizedNotice(
      message: "Friendly message",
      diagnosticDetail: "   "
    )
    XCTAssertEqual(
      WorkspaceNoticeButton.diagnosticsClipboardText(
        rawError: "raw fallback",
        notice: emptyDetail
      ),
      "raw fallback"
    )

    let noDetail = ForgeBridgeErrorLocalizer.LocalizedNotice(
      message: "Friendly message",
      diagnosticDetail: nil
    )
    XCTAssertEqual(
      WorkspaceNoticeButton.diagnosticsClipboardText(
        rawError: "raw fallback",
        notice: noDetail
      ),
      "raw fallback"
    )
  }
}
