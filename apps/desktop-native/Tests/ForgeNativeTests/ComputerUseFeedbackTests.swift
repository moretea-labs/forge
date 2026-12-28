import XCTest
@testable import ForgeNative

final class ComputerUseFeedbackTests: XCTestCase {
  private func makeEvent(
    label: String,
    phase: String = "tool",
    status: String = "completed",
    detail: String? = nil,
    output: String? = nil,
    eventSeq: Int? = nil,
    durationMs: Double? = nil
  ) -> AgentLiveActivityEvent {
    AgentLiveActivityEvent(
      phase: phase,
      label: label,
      detail: detail,
      status: status,
      startedAt: "2026-12-28T03:00:00Z",
      completedAt: (status == "running" || status == "output") ? nil : "2026-12-28T03:00:01Z",
      toolCallId: UUID().uuidString,
      eventId: UUID().uuidString,
      eventSeq: eventSeq,
      output: output,
      outputTruncated: false,
      durationMs: durationMs
    )
  }

  func testIgnoresNonComputerEvents() {
    let events = [
      makeEvent(label: "read_repository_file"),
      makeEvent(label: "execute_command", detail: "proc_123"),
      makeEvent(label: "model", phase: "thinking"),
    ]
    let snap = ComputerUseFeedbackProjection.snapshot(from: events)
    XCTAssertFalse(snap.hasSteps)
    XCTAssertEqual(snap.totalCount, 0)
    XCTAssertNil(ComputerUseFeedbackProjection.compactLiveLabel(from: events))
  }

  func testDetectsComputerActionsAndExtractsMetadata() {
    let png1x1 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
    let pressOutput = """
    {"result":{"actionId":"desktop_press","appName":"Xcode","x":640,"y":360,"width":1280,"height":720,"screenshotDataUrl":"\(png1x1)"}}
    """
    let events = [
      makeEvent(label: "desktop_observe", status: "completed", output: #"{"appName":"Safari"}"#, eventSeq: 1, durationMs: 240),
      makeEvent(label: "plugin_action_execute", status: "running", detail: "plugin.computer.desktop_press", output: pressOutput, eventSeq: 2),
    ]

    let snap = ComputerUseFeedbackProjection.snapshot(from: events)
    XCTAssertTrue(snap.hasSteps)
    XCTAssertTrue(snap.isActive)
    XCTAssertEqual(snap.totalCount, 2)
    XCTAssertEqual(snap.completedCount, 1)
    XCTAssertEqual(snap.failedCount, 0)
    XCTAssertEqual(snap.activeStep?.kind, .press)
    XCTAssertEqual(snap.activeTarget, "Xcode")
    XCTAssertEqual(snap.activeStep?.coordinate?.x ?? -1, 0.5, accuracy: 0.001)
    XCTAssertEqual(snap.activeStep?.coordinate?.y ?? -1, 0.5, accuracy: 0.001)
    XCTAssertNotNil(ComputerUseFeedbackProjection.loadPreviewImage(from: snap.latestPreviewSource))

    let liveLabel = ComputerUseFeedbackProjection.compactLiveLabel(from: events)
    XCTAssertNotNil(liveLabel)
    XCTAssertTrue(liveLabel?.contains("Xcode") == true)
  }

  func testRejectsInvalidDataURLs() {
    XCTAssertNil(ComputerUseFeedbackProjection.loadPreviewImage(from: .dataURL("data:text/plain;base64,SGVsbG8=")))
    XCTAssertNil(ComputerUseFeedbackProjection.loadPreviewImage(from: .dataURL("data:image/png,notbase64")))
  }

  func testBoundsDisplayedStepsWhilePreservingCounts() {
    let events = (1...9).map { seq in
      makeEvent(
        label: seq == 5 ? "desktop_screenshot" : "desktop_press",
        status: seq == 4 ? "failed" : "completed",
        eventSeq: seq
      )
    }
    let snap = ComputerUseFeedbackProjection.snapshot(from: events)
    XCTAssertEqual(snap.totalCount, 9)
    XCTAssertEqual(snap.steps.count, 6)
    XCTAssertEqual(snap.completedCount, 8)
    XCTAssertEqual(snap.failedCount, 1)
    XCTAssertFalse(snap.isActive)
    XCTAssertNil(ComputerUseFeedbackProjection.compactLiveLabel(from: events))
  }
}
