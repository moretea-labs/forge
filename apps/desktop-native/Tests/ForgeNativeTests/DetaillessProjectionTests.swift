import XCTest

@testable import ForgeNative

final class DetaillessProjectionTests: XCTestCase {
  func testInboxReadbackDistinguishesEmptyFromMissingAndPartialResults() throws {
    XCTAssertTrue(try NativeWorkspace.validatedRequestRows(["data": ["items": []]]).isEmpty)
    XCTAssertThrowsError(try NativeWorkspace.validatedRequestRows(["data": [:]]))
    let row = ["requestId": "r1", "title": "确认", "summary": "范围"]
    XCTAssertThrowsError(
      try NativeWorkspace.validatedRequestRows(["items": [row, ["requestId": "r2"]]]))
    XCTAssertThrowsError(
      try NativeWorkspace.validatedRequestRows([
        "items": [["requestId": "", "title": "x", "summary": "y"]]
      ]))
    XCTAssertEqual(
      try NativeWorkspace.validatedRequestRows(["data": ["data": ["items": [row]]]]).first?
        .requestId, "r1")
  }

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

  func testInboxProjectionKeepsIndependentSameTitleRequestsAndDropsResolved() {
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
    XCTAssertEqual(inbox.count, 2)
    XCTAssertEqual(inbox[0].occurrenceCount, 1)
    XCTAssertEqual(inbox.map(\.primaryRequest.requestId), ["ur-1", "ur-2"])
    XCTAssertEqual(inbox[0].category, .decision)
    XCTAssertEqual(inbox[0].allRequestIds, ["ur-1"])
    XCTAssertEqual(inbox[1].allRequestIds, ["ur-2"])

    let allInbox = DetaillessInboxProjectionEngine.build(
      from: [r1, r2, resolved], includeResolved: true)
    XCTAssertEqual(allInbox.count, 3)
    XCTAssertEqual(allInbox.map(\.primaryRequest.requestId), ["ur-1", "ur-2", "ur-3"])
  }

  func testInboxUsesLatestCanonicalRequestBeforeFilteringPending() {
    let pending = UserRequestDetail(
      requestId: "same-id", kind: "user_action_request", title: "Approval",
      summary: "Pending", actionRequired: "product_decision", status: "pending",
      targetRepoId: "repo-1", targetScopeKind: "repository", updatedAt: "2026-12-09T06:00:00Z")
    let resolved = UserRequestDetail(
      requestId: "same-id", kind: "user_action_request", title: "Approval",
      summary: "Resolved", actionRequired: "product_decision", status: "resolved",
      targetRepoId: "repo-1", targetScopeKind: "repository", updatedAt: "2026-12-09T06:05:00Z")

    XCTAssertTrue(DetaillessInboxProjectionEngine.build(from: [resolved, pending]).isEmpty)
    let history = DetaillessInboxProjectionEngine.build(
      from: [pending, resolved, pending], includeResolved: true)
    XCTAssertEqual(history.count, 1)
    XCTAssertEqual(history.first?.primaryRequest.status, "resolved")
  }

  func testGenericDecisionCannotResolveAuthorizationOrLocalSubsystemRequests() {
    for (kind, action, id, expected) in [
      ("user_decision_request", "product_decision", "req-1", true),
      ("user_action_request", "login", "req-2", false),
      ("user_action_request", "grant_permission", "req-3", false),
      ("user_action_request", "confirm_destructive", "req-4", false),
      ("user_decision_request", "product_decision", "subsystem:local", false),
      ("unknown", "unknown", "req-5", false),
    ] {
      let request = UserRequestDetail(
        requestId: id, kind: kind, title: "Decision", summary: "",
        actionRequired: action, status: "pending", targetRepoId: nil,
        targetScopeKind: nil, updatedAt: nil)
      XCTAssertEqual(request.supportsGenericDecision, expected)
    }
  }

  func testResolutionReceiptMustMatchSubmittedDecision() {
    let receipt: [String: Any] = [
      "data": [
        "item": [
          "requestId": "req-1", "status": "resolved",
          "resolution": ["decision": "rejected"],
        ]
      ]
    ]
    XCTAssertTrue(
      NativeWorkspace.userRequestResolutionConfirmed(
        receipt, requestId: "req-1", expectedDecision: "rejected"))
    XCTAssertFalse(
      NativeWorkspace.userRequestResolutionConfirmed(
        receipt, requestId: "req-1", expectedDecision: "approved"))
    XCTAssertFalse(
      NativeWorkspace.userRequestResolutionConfirmed(
        receipt, requestId: "req-2", expectedDecision: "rejected"))
  }

  func testCanonicalWaitingForUserIsProjectedAsDecision() {
    let record = ForgeRecord(
      recordId: "req-wait", title: "Await user", state: "open",
      kind: .requirement, depth: 0, requirementId: nil, parentPlanId: nil,
      taskStatus: "waiting_for_user")
    XCTAssertEqual(
      DetaillessActivityProjectionEngine.deriveStatus(record: record, autopilot: nil).status,
      .waitingDecision)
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
      recordId: "req-unaccepted", title: "Run completed with unaccepted evidence",
      state: "in_progress",
      kind: .requirement, depth: 0, requirementId: nil, parentPlanId: nil)

    let unacceptedRun = AutopilotStatusDetail(
      authorized: true, providerReady: true, runtimeActive: false, requiresReapproval: false,
      requirementRevision: 1, approvedRevision: 1, runStatus: "completed", runId: "run-1",
      pendingProcessId: nil, pendingCommandRequestId: nil, stopReason: nil, currentPlanId: nil,
      lastSummary: nil, evidenceRefs: ["run-evidence-not-acceptance"],
      updatedAt: "2026-12-12T03:00:00Z", model: nil,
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

  func testRuntimeBotRunIOAndStandaloneBotRunProjectionResolveOpenRunJump() {
    let payload: [String: Any] = [
      "data": [
        "runs": [
          [
            "runId": "botrun-replay-1",
            "botId": "product-builder",
            "repoId": "repo-forge",
            "status": "active",
            "activePhaseId": "implement_slice",
            "totalTurns": 3,
            "updatedAt": "2026-12-27T07:00:00Z",
          ],
          [
            "runId": "botrun-linked-1",
            "botId": "product-builder",
            "repoId": "repo-forge",
            "status": "active",
            "activeRequirementId": "req-1",
            "totalTurns": 5,
          ],
          [
            "runId": "botrun-invalid-missing-bot",
            "status": "active",
          ],
        ]
      ]
    ]

    let parsed = RuntimeBotRunIO.parseRuns(fromListRunsResponse: payload)
    XCTAssertEqual(parsed.count, 2)
    XCTAssertEqual(parsed[0].runId, "botrun-replay-1")
    XCTAssertTrue(parsed[0].isActive)
    XCTAssertNil(parsed[0].activeRequirementId)

    let linkedReq = ForgeRecord(
      recordId: "req-1",
      title: "Linked Requirement",
      state: "in_progress",
      kind: .requirement,
      depth: 0,
      requirementId: "req-1",
      parentPlanId: nil
    )

    let items = DetaillessActivityProjectionEngine.build(
      records: [linkedReq],
      autopilotStatuses: [:],
      projectName: nil,
      projectNames: [:],
      repositoryNames: ["repo-forge": "Forge"],
      standaloneBotRuns: parsed,
      botNames: ["product-builder": "Product Builder"]
    )

    // Linked run is deduplicated against req-1; standalone replay run is projected.
    XCTAssertEqual(items.count, 2)
    let standalone = items.first { $0.runId == "botrun-replay-1" }
    XCTAssertNotNil(standalone)
    XCTAssertEqual(standalone?.id, "botrun:botrun-replay-1")
    XCTAssertEqual(standalone?.title, "Product Builder")
    XCTAssertEqual(standalone?.projectName, "Forge")
    XCTAssertEqual(standalone?.status, .running)
    XCTAssertTrue(standalone?.actuallyRunning == true)
    XCTAssertFalse(standalone?.requirementActive == true)
    XCTAssertEqual(standalone?.stageSummary, "implement_slice")
    XCTAssertEqual(standalone?.turns, 3)

    // ActivityPanelJumpResolver must match standalone bot run by runId without missing notice.
    XCTAssertEqual(
      ActivityPanelJumpResolver.resolve(
        targetId: "botrun-replay-1",
        in: items,
        currentFilter: .running
      ),
      .matched(itemId: "botrun:botrun-replay-1", needsFilterReset: false)
    )
    XCTAssertEqual(
      ActivityPanelJumpResolver.resolve(
        targetId: "botrun-replay-1",
        in: items,
        currentFilter: .ended
      ),
      .matched(itemId: "botrun:botrun-replay-1", needsFilterReset: true)
    )
  }
}
