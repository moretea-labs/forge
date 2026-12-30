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

  func testLockStateAndTakeoverTransitions() {
    let runningDesktop = [
      makeEvent(
        label: "desktop_press",
        status: "running",
        detail: "Click Save",
        output: #"{"appName":"TextEdit"}"#,
        eventSeq: 1
      )
    ]
    let controlling = ComputerUseFeedbackProjection.snapshot(from: runningDesktop)
    XCTAssertEqual(controlling.lockState, .controlling)
    XCTAssertTrue(controlling.isExternalDesktop)
    XCTAssertEqual(controlling.activeAppName, "TextEdit")
    XCTAssertTrue(controlling.actionSummary?.contains("TextEdit") == true)
    XCTAssertTrue(ComputerUseScreenLockHUDPolicy.shouldShowHUD(snapshot: controlling))

    let takingOver = ComputerUseFeedbackProjection.snapshot(
      from: runningDesktop,
      takeoverRequested: true
    )
    XCTAssertEqual(takingOver.lockState, .takingOver)
    XCTAssertTrue(ComputerUseScreenLockHUDPolicy.shouldShowHUD(snapshot: takingOver))

    let stoppedDesktop = [
      makeEvent(
        label: "desktop_press",
        status: "completed",
        output: #"{"appName":"TextEdit"}"#,
        eventSeq: 1
      )
    ]
    let handedOff = ComputerUseFeedbackProjection.snapshot(
      from: stoppedDesktop,
      takeoverRequested: true
    )
    XCTAssertEqual(handedOff.lockState, .handedOff)
    XCTAssertTrue(ComputerUseScreenLockHUDPolicy.shouldShowHUD(snapshot: handedOff))

    let completed = ComputerUseFeedbackProjection.snapshot(from: stoppedDesktop)
    XCTAssertEqual(completed.lockState, .completed)
    XCTAssertFalse(ComputerUseScreenLockHUDPolicy.shouldShowHUD(snapshot: completed))

    let failed = ComputerUseFeedbackProjection.snapshot(from: [
      makeEvent(label: "desktop_type_text", status: "failed", eventSeq: 1)
    ])
    XCTAssertEqual(failed.lockState, .failed)
    XCTAssertFalse(ComputerUseScreenLockHUDPolicy.shouldShowHUD(snapshot: failed))
  }

  func testPureBrowserEventsDoNotTriggerExternalDesktopHUD() {
    let browserEvents = [
      makeEvent(label: "browser_click", status: "running", detail: "https://example.com", eventSeq: 1)
    ]
    let snap = ComputerUseFeedbackProjection.snapshot(from: browserEvents)
    XCTAssertTrue(snap.hasSteps)
    XCTAssertTrue(snap.isActive)
    XCTAssertFalse(snap.isExternalDesktop)
    XCTAssertFalse(ComputerUseScreenLockHUDPolicy.shouldShowHUD(snapshot: snap))
  }

  func testHUDTopCenterFrameClamping() {
    let visible = NSRect(x: 0, y: 0, width: 1440, height: 875)
    let frame = ComputerUseScreenLockHUDPolicy.topCenterFrame(
      size: NSSize(width: 460, height: 42),
      within: visible,
      topMargin: 14
    )
    XCTAssertEqual(frame.width, 460, accuracy: 0.1)
    XCTAssertEqual(frame.midX, visible.midX, accuracy: 0.1)
    XCTAssertEqual(frame.maxY, visible.maxY - 14, accuracy: 0.1)

    let narrow = NSRect(x: 0, y: 0, width: 360, height: 600)
    let clamped = ComputerUseScreenLockHUDPolicy.topCenterFrame(
      size: NSSize(width: 460, height: 42),
      within: narrow
    )
    XCTAssertLessThanOrEqual(clamped.width, narrow.width - 32 + 0.1)
  }

  func testFittedImageRectAndReticlePointAccountForLetterboxing() {
    // Wide 16:9 image inside a square 200x200 container -> letterboxed top/bottom.
    let letterboxed = ComputerUseFeedbackProjection.fittedImageRect(
      imageSize: CGSize(width: 1600, height: 800),
      in: CGSize(width: 200, height: 200)
    )
    XCTAssertNotNil(letterboxed)
    XCTAssertEqual(letterboxed!.minX, 0, accuracy: 0.1)
    XCTAssertEqual(letterboxed!.minY, 50, accuracy: 0.1)
    XCTAssertEqual(letterboxed!.width, 200, accuracy: 0.1)
    XCTAssertEqual(letterboxed!.height, 100, accuracy: 0.1)

    let topCenter = ComputerUseFeedbackProjection.reticlePoint(
      for: ComputerUseFeedbackProjection.NormalizedPoint(x: 0.5, y: 0.0),
      imageSize: CGSize(width: 1600, height: 800),
      in: CGSize(width: 200, height: 200)
    )
    XCTAssertEqual(topCenter.x, 100, accuracy: 0.1)
    // Clamped y=0.04 inside y=[50, 150] -> 54.0 (not 8.0 inside letterbox!).
    XCTAssertEqual(topCenter.y, 54, accuracy: 0.1)

    // Tall 1:2 image inside a wide 200x200 container -> pillarboxed left/right.
    let pillarboxed = ComputerUseFeedbackProjection.fittedImageRect(
      imageSize: CGSize(width: 400, height: 800),
      in: CGSize(width: 200, height: 200)
    )
    XCTAssertNotNil(pillarboxed)
    XCTAssertEqual(pillarboxed!.minX, 50, accuracy: 0.1)
    XCTAssertEqual(pillarboxed!.minY, 0, accuracy: 0.1)
    XCTAssertEqual(pillarboxed!.width, 100, accuracy: 0.1)
    XCTAssertEqual(pillarboxed!.height, 200, accuracy: 0.1)

    XCTAssertNil(
      ComputerUseFeedbackProjection.fittedImageRect(
        imageSize: CGSize(width: 0, height: 800),
        in: CGSize(width: 200, height: 200)
      )
    )
  }

  func testDisplaySelectionPinningCoordinateLabelAndProgress() {
    let png1 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
    let png2 = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAEBgIApD5fRAAAAABJRU5ErkJggg=="
    let step1 = makeEvent(
      label: "desktop_press",
      status: "completed",
      output: #"{"appName":"Safari","x":250,"y":750,"width":1000,"height":1000,"screenshotDataUrl":"\#(png1)"}"#,
      eventSeq: 1
    )
    let step2 = makeEvent(
      label: "desktop_screenshot",
      status: "running",
      output: #"{"appName":"Safari","screenshotDataUrl":"\#(png2)"}"#,
      eventSeq: 2
    )
    let snap = ComputerUseFeedbackProjection.snapshot(from: [step1, step2])
    XCTAssertEqual(snap.progressLabel, "2/2")
    XCTAssertEqual(snap.steps.first?.coordinateLabel, "25%, 75%")
    XCTAssertNil(snap.steps.last?.coordinateLabel)

    let liveSel = ComputerUseFeedbackProjection.resolveDisplaySelection(snapshot: snap, selectedStepId: nil)
    XCTAssertFalse(liveSel.isPinnedHistorical)
    XCTAssertEqual(liveSel.step?.id, step2.id)
    XCTAssertEqual(liveSel.previewSource, .dataURL(png2))

    let pinnedSel = ComputerUseFeedbackProjection.resolveDisplaySelection(snapshot: snap, selectedStepId: step1.id)
    XCTAssertTrue(pinnedSel.isPinnedHistorical)
    XCTAssertEqual(pinnedSel.step?.id, step1.id)
    XCTAssertEqual(pinnedSel.previewSource, .dataURL(png1))

    let missingSel = ComputerUseFeedbackProjection.resolveDisplaySelection(snapshot: snap, selectedStepId: "nonexistent")
    XCTAssertFalse(missingSel.isPinnedHistorical)
    XCTAssertEqual(missingSel.step?.id, step2.id)
  }

  func testHUDMultiMonitorSelectionAndExpandableSize() {
    let left = NSRect(x: 0, y: 0, width: 1440, height: 900)
    let right = NSRect(x: 1440, y: 0, width: 1920, height: 1080)
    XCTAssertEqual(
      ComputerUseScreenLockHUDPolicy.selectScreenFrame(for: NSPoint(x: 1800, y: 500), candidates: [left, right], fallback: left),
      right
    )
    XCTAssertEqual(
      ComputerUseScreenLockHUDPolicy.selectScreenFrame(for: NSPoint(x: -50, y: 500), candidates: [left, right], fallback: left),
      left
    )
    XCTAssertEqual(
      ComputerUseScreenLockHUDPolicy.preferredPanelSize(isPreviewExpanded: true, hasPreview: true).height,
      224
    )
    XCTAssertEqual(
      ComputerUseScreenLockHUDPolicy.preferredPanelSize(isPreviewExpanded: true, hasPreview: false).height,
      42
    )
  }

  func testHUDRepositionPreservesDraggedAnchorAndClampsMultiMonitor() {
    let left = NSRect(x: 0, y: 0, width: 1440, height: 900)
    let right = NSRect(x: 1440, y: 0, width: 1920, height: 1080)

    // Initial show places at top center.
    let initial = ComputerUseScreenLockHUDPolicy.repositionFrame(
      currentFrame: nil,
      preferredSize: NSSize(width: 460, height: 42),
      within: left
    )
    XCTAssertEqual(initial.midX, left.midX, accuracy: 0.1)
    XCTAssertEqual(initial.maxY, left.maxY - 14, accuracy: 0.1)

    // User drags HUD to the right side of the left monitor; live update must keep it there.
    let dragged = NSRect(x: 900, y: 760, width: 460, height: 42)
    let kept = ComputerUseScreenLockHUDPolicy.repositionFrame(
      currentFrame: dragged,
      preferredSize: NSSize(width: 460, height: 42),
      within: left
    )
    XCTAssertEqual(kept.origin.x, dragged.origin.x, accuracy: 0.1)
    XCTAssertEqual(kept.origin.y, dragged.origin.y, accuracy: 0.1)

    // Expanding preview grows downward while keeping the pill top edge (maxY) anchored.
    let expanded = ComputerUseScreenLockHUDPolicy.repositionFrame(
      currentFrame: dragged,
      preferredSize: NSSize(width: 460, height: 224),
      within: left
    )
    XCTAssertEqual(expanded.maxY, dragged.maxY, accuracy: 0.1)
    XCTAssertEqual(expanded.height, 224, accuracy: 0.1)
    XCTAssertEqual(expanded.midX, dragged.midX, accuracy: 0.1)

    // Existing panel prefers its own display even when mouse moves elsewhere.
    let onRight = NSRect(x: 2000, y: 800, width: 460, height: 42)
    XCTAssertEqual(
      ComputerUseScreenLockHUDPolicy.selectScreenFrameForExistingPanel(
        currentFrame: onRight,
        candidates: [left, right],
        fallback: left
      ),
      right
    )

    // Disconnected screen falls back cleanly.
    let orphaned = NSRect(x: -2000, y: 500, width: 460, height: 42)
    XCTAssertEqual(
      ComputerUseScreenLockHUDPolicy.selectScreenFrameForExistingPanel(
        currentFrame: orphaned,
        candidates: [left, right],
        fallback: left
      ),
      left
    )
  }
}
