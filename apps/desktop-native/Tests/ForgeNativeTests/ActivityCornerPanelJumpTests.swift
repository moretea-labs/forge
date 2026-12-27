import XCTest

@testable import ForgeNative

final class ActivityCornerPanelJumpTests: XCTestCase {
  private func makeItem(
    id: String,
    requirementId: String,
    runId: String? = nil,
    status: ForgeTaskStatus = .running,
    requirementActive: Bool = true,
    actuallyRunning: Bool = true,
    blocker: String? = nil
  ) -> DetaillessActivityItem {
    DetaillessActivityItem(
      id: id,
      taskRef: "#\(id)",
      requirementId: requirementId,
      title: "Task \(id)",
      projectId: "proj-1",
      projectName: "Forge",
      status: status,
      requirementActive: requirementActive,
      actuallyRunning: actuallyRunning,
      stageSummary: "Stage",
      blocker: blocker,
      updatedAt: "2026-12-27T06:00:00Z",
      currentPlanId: nil,
      runId: runId,
      model: nil,
      turns: 1,
      evidenceCount: 0
    )
  }

  func testMatchesByIdRunIdAndRequirementId() {
    let running = makeItem(id: "act-1", requirementId: "req-1", runId: "run-100")
    let items = [running]

    XCTAssertEqual(
      ActivityPanelJumpResolver.resolve(targetId: "act-1", in: items, currentFilter: .all),
      .matched(itemId: "act-1", needsFilterReset: false)
    )
    XCTAssertEqual(
      ActivityPanelJumpResolver.resolve(targetId: " run-100 ", in: items, currentFilter: .all),
      .matched(itemId: "act-1", needsFilterReset: false)
    )
    XCTAssertEqual(
      ActivityPanelJumpResolver.resolve(targetId: "req-1", in: items, currentFilter: .all),
      .matched(itemId: "act-1", needsFilterReset: false)
    )
  }

  func testMissingAndUnprojectedTargetReturnsMissing() {
    let items = [makeItem(id: "act-1", requirementId: "req-1", runId: "run-100")]

    XCTAssertEqual(
      ActivityPanelJumpResolver.resolve(targetId: "run-missing", in: items, currentFilter: .running),
      .missing(targetId: "run-missing")
    )
    XCTAssertEqual(
      ActivityPanelJumpResolver.resolve(targetId: "   ", in: items, currentFilter: .all),
      .missing(targetId: "")
    )
  }

  func testNeedsFilterResetCoversRunningAndEndedItemsAcrossFilters() {
    let running = makeItem(
      id: "act-run",
      requirementId: "req-run",
      runId: "run-active",
      status: .running,
      requirementActive: true,
      actuallyRunning: true
    )
    let ended = makeItem(
      id: "act-done",
      requirementId: "req-done",
      runId: "run-done",
      status: .delivered,
      requirementActive: false,
      actuallyRunning: false
    )
    let items = [running, ended]

    // Running item hidden under .needsMe / .ended must reset filter.
    XCTAssertEqual(
      ActivityPanelJumpResolver.resolve(targetId: "act-run", in: items, currentFilter: .ended),
      .matched(itemId: "act-run", needsFilterReset: true)
    )
    XCTAssertEqual(
      ActivityPanelJumpResolver.resolve(targetId: "act-run", in: items, currentFilter: .needsMe),
      .matched(itemId: "act-run", needsFilterReset: true)
    )
    XCTAssertEqual(
      ActivityPanelJumpResolver.resolve(targetId: "act-run", in: items, currentFilter: .running),
      .matched(itemId: "act-run", needsFilterReset: false)
    )

    // Ended item hidden under .running must reset filter, but stays put under .ended.
    XCTAssertEqual(
      ActivityPanelJumpResolver.resolve(targetId: "act-done", in: items, currentFilter: .running),
      .matched(itemId: "act-done", needsFilterReset: true)
    )
    XCTAssertEqual(
      ActivityPanelJumpResolver.resolve(targetId: "act-done", in: items, currentFilter: .ended),
      .matched(itemId: "act-done", needsFilterReset: false)
    )
  }
}
