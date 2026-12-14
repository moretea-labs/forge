import XCTest

@testable import ForgeNative

final class DetaillessProjectionTests: XCTestCase {
  func testActivityProjectionSeparatesRunningWorkFromIdleRequirementsAndSortsByPriority() {
    let runningRec = ForgeRecord(
      recordId: "req-run",
      title: "Ship Detailless UI",
      state: "in_progress",
      kind: .requirement,
      depth: 0,
      requirementId: nil,
      parentPlanId: nil
    )
    let idleRec = ForgeRecord(
      recordId: "req-idle",
      title: "Backlog requirement",
      state: "open",
      kind: .requirement,
      depth: 0,
      requirementId: nil,
      parentPlanId: nil
    )
    let doneRec = ForgeRecord(
      recordId: "req-done",
      title: "Delivered milestone",
      state: "done",
      kind: .requirement,
      depth: 0,
      requirementId: nil,
      parentPlanId: nil
    )
    let autopilot = AutopilotStatusDetail(
      authorized: true,
      providerReady: true,
      runtimeActive: true,
      requiresReapproval: false,
      requirementRevision: 1,
      approvedRevision: 1,
      runStatus: "running",
      runId: "run-99",
      pendingProcessId: nil,
      pendingCommandRequestId: nil,
      stopReason: nil,
      currentPlanId: "plan-1",
      lastSummary: "Compiling Scheme 1 UI",
      evidenceRefs: ["ev:1", "ev:2"],
      updatedAt: "2026-12-09T06:40:00Z",
      model: "claude-sonnet",
      promptTokens: 100,
      completionTokens: 50,
      totalTokens: 150,
      maxTotalTokens: nil,
      turns: 3,
      maxTurns: nil,
      toolCalls: 6,
      maxToolCalls: nil,
      checkpointPlanIds: []
    )

    let items = DetaillessActivityProjectionEngine.build(
      records: [doneRec, idleRec, runningRec],
      autopilotStatuses: ["req-run": autopilot],
      projectName: "Forge"
    )

    XCTAssertEqual(items.map(\.requirementId), ["req-run", "req-idle", "req-done"])
    XCTAssertTrue(items[0].actuallyRunning)
    XCTAssertEqual(items[0].status, .running)
    XCTAssertEqual(items[0].evidenceCount, 2)
    XCTAssertEqual(items[0].turns, 3)

    XCTAssertTrue(items[1].requirementActive)
    XCTAssertFalse(items[1].actuallyRunning)
    XCTAssertEqual(items[1].status, .idleRequirement)

    XCTAssertFalse(items[2].requirementActive)
    XCTAssertEqual(items[2].status, .delivered)
  }

  func testInboxProjectionDeduplicatesRepeatedPendingRequestsAndDropsResolved() {
    let r1 = UserRequestDetail(
      requestId: "ur-1",
      kind: "user_action_request",
      title: "Approve release cutover",
      summary: "First notice",
      actionRequired: "product_decision",
      status: "pending",
      targetRepoId: "repo-1",
      targetScopeKind: "repository",
      updatedAt: "2026-12-09T06:00:00Z"
    )
    let r2 = UserRequestDetail(
      requestId: "ur-2",
      kind: "user_action_request",
      title: "Approve release cutover",
      summary: "Latest reminder",
      actionRequired: "product_decision",
      status: "pending",
      targetRepoId: "repo-1",
      targetScopeKind: "repository",
      updatedAt: "2026-12-09T06:05:00Z"
    )
    let resolved = UserRequestDetail(
      requestId: "ur-3",
      kind: "user_action_request",
      title: "Already handled",
      summary: "Done",
      actionRequired: "product_decision",
      status: "resolved",
      targetRepoId: "repo-1",
      targetScopeKind: "repository",
      updatedAt: "2026-12-09T06:06:00Z"
    )

    let inbox = DetaillessInboxProjectionEngine.build(from: [r1, r2, resolved])
    XCTAssertEqual(inbox.count, 1)
    XCTAssertEqual(inbox[0].occurrenceCount, 2)
    XCTAssertEqual(inbox[0].primaryRequest.requestId, "ur-2")
    XCTAssertEqual(inbox[0].category, .decision)

    let allInbox = DetaillessInboxProjectionEngine.build(
      from: [r1, r2, resolved], includeResolved: true)
    XCTAssertEqual(allInbox.count, 2)
    XCTAssertEqual(allInbox.map(\.primaryRequest.requestId), ["ur-2", "ur-3"])
  }

  func testTruthfulStatusDistinguishesCancelledPausedQueuedAndUnacceptedRun() {
    let cancelled = ForgeRecord(
      recordId: "req-cancel", title: "Cancelled task", state: "cancelled",
      kind: .requirement, depth: 0, requirementId: nil, parentPlanId: nil)
    let paused = ForgeRecord(
      recordId: "req-pause", title: "Paused task", state: "paused",
      kind: .requirement, depth: 0, requirementId: nil, parentPlanId: nil)
    let queued = ForgeRecord(
      recordId: "req-queue", title: "Queued task", state: "queued",
      kind: .requirement, depth: 0, requirementId: nil, parentPlanId: nil)
    let unaccepted = ForgeRecord(
      recordId: "req-unaccepted", title: "Run stopped without evidence", state: "in_progress",
      kind: .requirement, depth: 0, requirementId: nil, parentPlanId: nil)

    for evidence in [[], ["run-evidence-not-acceptance"]] {
      let unacceptedRun = AutopilotStatusDetail(
        authorized: true, providerReady: true, runtimeActive: false, requiresReapproval: false,
        requirementRevision: 1, approvedRevision: 1, runStatus: "completed", runId: "run-1",
        pendingProcessId: nil, pendingCommandRequestId: nil, stopReason: nil, currentPlanId: nil,
        lastSummary: nil, evidenceRefs: evidence, updatedAt: "2026-12-12T03:00:00Z", model: nil,
        promptTokens: 0, completionTokens: 0, totalTokens: 0, maxTotalTokens: nil,
        turns: 1, maxTurns: nil, toolCalls: 0, maxToolCalls: nil, checkpointPlanIds: [])

      let items = DetaillessActivityProjectionEngine.build(
        records: [cancelled, paused, queued, unaccepted],
        autopilotStatuses: ["req-unaccepted": unacceptedRun],
        projectName: "Forge"
      )
      let byId = Dictionary(uniqueKeysWithValues: items.map { ($0.requirementId, $0) })
      XCTAssertEqual(byId["req-cancel"]?.status, .cancelled)
      XCTAssertEqual(byId["req-pause"]?.status, .paused)
      XCTAssertEqual(byId["req-queue"]?.status, .queued)
      XCTAssertEqual(byId["req-unaccepted"]?.status, .idleRequirement)
      XCTAssertNotEqual(byId["req-cancel"]?.status, .delivered)
      XCTAssertNotEqual(byId["req-unaccepted"]?.status, .delivered)
    }
  }
}
