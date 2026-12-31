import XCTest

@testable import ForgeNative

final class RequirementFunnelGovernanceTests: XCTestCase {
  func testFunnelFilterMatchesTriageVerificationAndDeferral() {
    let now = ISO8601DateFormatter().date(from: "2026-12-28T12:00:00Z")!
    let inboxRec = ForgeRecord(
      recordId: "r-inbox", title: "Inbox item", state: "open", kind: .requirement,
      depth: 0, requirementId: "r-inbox", parentPlanId: nil,
      origin: "bot_discovery", triageStage: "inbox", journeyTag: "browser"
    )
    let readyRec = ForgeRecord(
      recordId: "r-ready", title: "Ready item", state: "open", kind: .requirement,
      depth: 0, requirementId: "r-ready", parentPlanId: nil,
      verificationState: "awaiting_verification", deferredUntil: "2027-01-05T00:00:00Z"
    )
    let expiredDeferRec = ForgeRecord(
      recordId: "r-expired", title: "Expired defer", state: "open", kind: .requirement,
      depth: 0, requirementId: "r-expired", parentPlanId: nil,
      deferredUntil: "2026-12-01T00:00:00Z"
    )

    XCTAssertTrue(RequirementFunnelFilter.inbox.matches(inboxRec, now: now))
    XCTAssertFalse(RequirementFunnelFilter.ready.matches(inboxRec, now: now))
    XCTAssertTrue(RequirementFunnelFilter.ready.matches(readyRec, now: now))
    XCTAssertTrue(RequirementFunnelFilter.awaitingVerification.matches(readyRec, now: now))
    XCTAssertTrue(RequirementFunnelFilter.deferred.matches(readyRec, now: now))
    XCTAssertFalse(RequirementFunnelFilter.deferred.matches(expiredDeferRec, now: now))
  }

  func testFilterSnapshotComputesFunnelCountsAndFiltersJourneyTag() {
    let r1 = ForgeRecord(
      recordId: "1", title: "One", state: "open", kind: .requirement, depth: 0,
      requirementId: "1", parentPlanId: nil,
      origin: "bot_discovery", triageStage: "inbox", journeyTag: "onboarding"
    )
    let r2 = ForgeRecord(
      recordId: "2", title: "Two", state: "open", kind: .requirement, depth: 0,
      requirementId: "2", parentPlanId: nil,
      journeyTag: "tasks", verificationState: "awaiting_verification"
    )
    let items = [
      RequirementDisplayItem(
        id: "1", record: r1, activity: nil, status: .idleRequirement, childCount: 0, planCount: 0),
      RequirementDisplayItem(
        id: "2", record: r2, activity: nil, status: .idleRequirement, childCount: 0, planCount: 0),
    ]

    let snap = RequirementsWorkspaceView.filterSnapshot(
      allItems: items,
      statusFilter: .all,
      funnelFilter: .inbox,
      journeyTagFilter: "onboarding",
      query: ""
    )
    XCTAssertEqual(snap.funnelCounts[.all], 2)
    XCTAssertEqual(snap.funnelCounts[.inbox], 1)
    XCTAssertEqual(snap.funnelCounts[.ready], 1)
    XCTAssertEqual(snap.funnelCounts[.awaitingVerification], 1)
    XCTAssertEqual(snap.availableJourneyTags, ["onboarding", "tasks"])
    XCTAssertEqual(snap.currentItems.map(\.id), ["1"])
  }

  func testDecodesSixFunnelFieldsOnGlobalActivityAndDetail() {
    let row: [String: Any] = [
      "requirementId": "REQ-funnel-1",
      "state": "open",
      "status": "planned",
      "title": "Funnel test",
      "origin": "bot_discovery",
      "triageStage": "inbox",
      "journeyTag": "governance",
      "verificationState": "awaiting_verification",
      "deferredUntil": "2027-01-10T00:00:00Z",
      "deferReason": "host busy",
    ]
    let rec = NativeWorkspace.globalActivityRecord(row)
    XCTAssertEqual(rec?.origin, "bot_discovery")
    XCTAssertEqual(rec?.triageStage, "inbox")
    XCTAssertEqual(rec?.journeyTag, "governance")
    XCTAssertEqual(rec?.verificationState, "awaiting_verification")
    XCTAssertEqual(rec?.deferredUntil, "2027-01-10T00:00:00Z")
    XCTAssertEqual(rec?.deferReason, "host busy")

    let detail = NativeWorkspace.requirementDetail(["data": ["requirement": row]])
    XCTAssertEqual(detail?.origin, "bot_discovery")
    XCTAssertEqual(detail?.triageStage, "inbox")
    XCTAssertEqual(detail?.journeyTag, "governance")
    XCTAssertEqual(detail?.verificationState, "awaiting_verification")
    XCTAssertEqual(detail?.deferredUntil, "2027-01-10T00:00:00Z")
    XCTAssertEqual(detail?.deferReason, "host busy")
  }

  func testBotStagePolicySnapshotParsesLiveSchemaAndJourneyCoverage() {
    let payload: [String: Any] = [
      "policy": [
        "stage": "build",
        "enforcementMode": "strict",
        "wipCap": 4,
        "discoveryBacklogCap": 6,
        "focusScopes": ["client", "mcp"],
        "stageDirective": "Prioritize large UX closures.",
        "journeyCoverage": [
          [
            "journey": "tasks", "label": "Tasks Funnel", "lastAuditedAt": "2020-01-01T00:00:00Z",
            "lastDeliveredVersion": "0.1.107",
          ],
          ["journey": "browser", "lastAuditedAt": ISO8601DateFormatter().string(from: Date())],
        ],
      ],
      "stagePolicy": [
        "activeRequirementCount": 4,
        "inboxCount": 2,
        "readyCount": 89,
        "awaitingVerificationCount": 6,
        "acceptanceBlockerCount": 1,
        "doneRequirementCount": 101,
        "botDiscoveryOpenCount": 6,
        "wipCapReached": true,
        "discoveryBackpressureActive": true,
        "nextAuditJourney": "tasks",
      ],
    ]
    let snap = BotStagePolicySnapshot.parse(payload)
    XCTAssertEqual(snap?.stage, "build")
    XCTAssertEqual(snap?.enforcementMode, "strict")
    XCTAssertEqual(snap?.activeCount, 4)
    XCTAssertEqual(snap?.wipCap, 4)
    XCTAssertEqual(snap?.isWipAtCap, true)
    XCTAssertEqual(snap?.inboxCount, 2)
    XCTAssertEqual(snap?.readyCount, 89)
    XCTAssertEqual(snap?.awaitingVerificationCount, 6)
    XCTAssertEqual(snap?.acceptanceBlockerCount, 1)
    XCTAssertEqual(snap?.doneRequirementCount, 101)
    XCTAssertEqual(snap?.botDiscoveryOpenCount, 6)
    XCTAssertEqual(snap?.discoveryBacklogCap, 6)
    XCTAssertEqual(snap?.isDiscoveryBackpressured, true)
    XCTAssertEqual(snap?.hasAttention, true)
    XCTAssertEqual(snap?.stageDirective, "Prioritize large UX closures.")
    XCTAssertEqual(snap?.nextAuditJourney, "tasks")
    XCTAssertEqual(snap?.focusScopes, ["client", "mcp"])
    XCTAssertEqual(snap?.journeyCoverage.count, 2)
    XCTAssertEqual(snap?.journeyCoverage[0].displayName, "Tasks Funnel")
    XCTAssertEqual(snap?.journeyCoverage[0].isStale, true)
    XCTAssertEqual(snap?.journeyCoverage[1].isStale, false)
    XCTAssertEqual(snap?.staleJourneyCount, 1)
  }

  func testBotStagePolicySnapshotSupportsLegacyWrappedActiveCount() {
    let payload: [String: Any] = [
      "data": [
        "policy": ["stage": "harden", "wipCap": 3],
        "stagePolicy": ["activeCount": 2, "botDiscoveryOpenCount": 1],
      ]
    ]
    let snap = BotStagePolicySnapshot.parse(payload)
    XCTAssertEqual(snap?.stage, "harden")
    XCTAssertEqual(snap?.enforcementMode, "advisory")
    XCTAssertEqual(snap?.activeCount, 2)
    XCTAssertEqual(snap?.isWipAtCap, false)
    XCTAssertEqual(snap?.hasAttention, false)
  }

  func testBotStagePolicySnapshotParsesModelAutoEnvelopeAndConductorDecision() {
    let payload: [String: Any] = [
      "policy": [
        "enforcementMode": "advisory"
      ],
      "orchestrationSnapshot": [
        "orchestrationMode": "model_owned_auto",
        "funnelSummary": [
          "inbox": 1,
          "ready": 3,
          "active": 2,
          "awaitingVerification": 1,
          "acceptanceBlockers": 0,
          "done": 9,
        ],
        "delegationEnvelope": [
          "mode": "full_delegation",
          "effectiveMaxEffectClass": "remote_write",
          "effectiveMaxParallelUnits": 4,
          "effectiveReleasePolicy": "auto_testflight",
          "effectiveGrowthExternalPublish": true,
          "expired": false,
          "autopilotPolicy": [
            "enabled": true,
            "defaultModel": "gpt-5",
            "maxTurns": 20,
            "maxToolCalls": 48,
            "maxTotalTokens": 100_000,
            "minPriority": "high",
          ],
        ],
        "recentDecisions": [
          [
            "decisionId": "cond_123",
            "summary": "Implement feature while running growth learning in parallel.",
            "admittedUnits": [
              ["unitId": "u1", "playbookId": "implement", "status": "claimed", "claimedBy": "worker-1"],
              ["unitId": "u2", "playbookId": "grow.learn", "status": "pending"],
            ],
            "escalations": [
              [
                "unitId": "u3",
                "playbookId": "release",
                "code": "ENVELOPE_DENIED",
                "reason": "Requires user approval for remote write.",
                "escalationScope": "playbook:release",
                "requiresUserApproval": true,
              ]
            ],
            "escalationCount": 1,
            "outcome": [
              "verdict": "delivered",
              "userVisibleValue": true,
            ],
          ]
        ],
        "outcomeMetrics": [
          "totalDecisions": 5,
          "deliveredCount": 4,
          "userVisibleValueCount": 3,
        ],
      ],
    ]

    let snap = BotStagePolicySnapshot.parse(payload)
    XCTAssertEqual(snap?.isModelAuto, true)
    XCTAssertEqual(snap?.orchestrationMode, "model_owned_auto")
    XCTAssertEqual(snap?.displayStage, L10n.t("stageGovernance.mode.modelAuto"))
    XCTAssertEqual(snap?.readyCount, 3)
    XCTAssertEqual(snap?.doneRequirementCount, 9)
    XCTAssertEqual(snap?.delegationEnvelope?.mode, "full_delegation")
    XCTAssertEqual(snap?.delegationEnvelope?.effectiveMaxParallelUnits, 4)
    XCTAssertEqual(snap?.delegationEnvelope?.effectiveGrowthExternalPublish, true)
    XCTAssertEqual(snap?.delegationEnvelope?.autopilotModel, "gpt-5")
    XCTAssertEqual(snap?.latestConductorDecision?.admittedPlaybooks, ["implement", "grow.learn"])
    XCTAssertEqual(snap?.latestConductorDecision?.outcomeVerdict, "delivered")
    XCTAssertEqual(snap?.latestConductorDecision?.escalationCount, 1)
    XCTAssertEqual(snap?.latestConductorDecision?.admittedUnits.first?.status, "claimed")
    XCTAssertEqual(snap?.latestConductorDecision?.admittedUnits.first?.claimedBy, "worker-1")
    XCTAssertEqual(snap?.latestConductorDecision?.admittedUnits.first?.badgeText, "implement · claimed")
    XCTAssertEqual(snap?.latestConductorDecision?.escalations.first?.escalationScope, "playbook:release")
    XCTAssertEqual(snap?.outcomeMetrics?.deliveredCount, 4)
    XCTAssertEqual(snap?.hasAttention, true)
  }

  func testResolveHeaderCountRespectsFunnelAndJourneyFilters() {
    let globalCounts = ["all": 100, "needs_me": 12]
    XCTAssertEqual(
      RequirementsWorkspaceView.resolveHeaderCount(
        scope: .allTasks,
        statusFilter: .all,
        priorityFilter: "all",
        funnelFilter: .all,
        journeyTagFilter: "all",
        searchQuery: "",
        currentItemsCount: 20,
        globalTotalCount: 100,
        globalStatusCounts: globalCounts
      ),
      100
    )
    XCTAssertEqual(
      RequirementsWorkspaceView.resolveHeaderCount(
        scope: .allTasks,
        statusFilter: .all,
        priorityFilter: "all",
        funnelFilter: .inbox,
        journeyTagFilter: "all",
        searchQuery: "",
        currentItemsCount: 4,
        globalTotalCount: 100,
        globalStatusCounts: globalCounts
      ),
      4
    )
    XCTAssertEqual(
      RequirementsWorkspaceView.resolveHeaderCount(
        scope: .allTasks,
        statusFilter: .all,
        priorityFilter: "all",
        funnelFilter: .all,
        journeyTagFilter: "tasks",
        searchQuery: "",
        currentItemsCount: 7,
        globalTotalCount: 100,
        globalStatusCounts: globalCounts
      ),
      7
    )
  }

  func testCompletionRemainingWorkAndDisabledReasonGuards() {
    XCTAssertNil(
      RequirementDetailSheet.resolveCompletionRemainingWork(
        targetState: "completed", confirmClearRemaining: false
      )
    )
    XCTAssertEqual(
      RequirementDetailSheet.resolveCompletionRemainingWork(
        targetState: "completed", confirmClearRemaining: true
      ),
      []
    )
    XCTAssertNil(
      RequirementDetailSheet.resolveCompletionRemainingWork(
        targetState: "open", confirmClearRemaining: true
      )
    )
    XCTAssertNotNil(
      RequirementCompleteEvidenceBox.completionDisabledReason(
        hasEvidence: false, hasRemaining: false, confirmClearRemaining: false
      )
    )
    XCTAssertNotNil(
      RequirementCompleteEvidenceBox.completionDisabledReason(
        hasEvidence: true, hasRemaining: true, confirmClearRemaining: false
      )
    )
    XCTAssertNotNil(
      RequirementCompleteEvidenceBox.completionDisabledReason(
        hasEvidence: false, hasRemaining: true, confirmClearRemaining: false
      )
    )
    XCTAssertNil(
      RequirementCompleteEvidenceBox.completionDisabledReason(
        hasEvidence: true, hasRemaining: true, confirmClearRemaining: true
      )
    )
    XCTAssertNil(
      RequirementCompleteEvidenceBox.completionDisabledReason(
        hasEvidence: true, hasRemaining: false, confirmClearRemaining: false
      )
    )
  }

  func testFunnelFilterExcludesTerminalStatesAndUsesAuthoritativeCounts() {
    let now = ISO8601DateFormatter().date(from: "2026-12-28T12:00:00Z")!
    let doneRec = ForgeRecord(
      recordId: "r-done", title: "Done item", state: "completed", kind: .requirement,
      depth: 0, requirementId: "r-done", parentPlanId: nil, taskStatus: "done",
      priority: "high", triageStage: "ready", journeyTag: "old_journey",
      verificationState: "awaiting_verification", deferredUntil: "2027-01-05T00:00:00Z"
    )
    let cancelledRec = ForgeRecord(
      recordId: "r-cancel", title: "Cancelled item", state: "cancelled", kind: .requirement,
      depth: 0, requirementId: "r-cancel", parentPlanId: nil, taskStatus: "cancelled"
    )
    let deliveredRec = ForgeRecord(
      recordId: "r-deliv", title: "Delivered projected item", state: "delivered",
      kind: .requirement,
      depth: 0, requirementId: "r-deliv", parentPlanId: nil
    )
    let openHighRec = ForgeRecord(
      recordId: "r-open-high", title: "Open high", state: "open", kind: .requirement,
      depth: 0, requirementId: "r-open-high", parentPlanId: nil, taskStatus: "planned",
      priority: "high", triageStage: "ready", journeyTag: "tasks"
    )

    XCTAssertFalse(RequirementFunnelFilter.ready.matches(doneRec, now: now))
    XCTAssertFalse(RequirementFunnelFilter.awaitingVerification.matches(doneRec, now: now))
    XCTAssertFalse(RequirementFunnelFilter.deferred.matches(doneRec, now: now))
    XCTAssertFalse(RequirementFunnelFilter.ready.matches(cancelledRec, now: now))
    XCTAssertFalse(RequirementFunnelFilter.ready.matches(deliveredRec, now: now))
    XCTAssertTrue(RequirementFunnelFilter.ready.matches(openHighRec, now: now))

    let items = [
      RequirementDisplayItem(
        id: "r-done", record: doneRec, activity: nil, status: .delivered, childCount: 0,
        planCount: 0),
      RequirementDisplayItem(
        id: "r-cancel", record: cancelledRec, activity: nil, status: .cancelled, childCount: 0,
        planCount: 0),
      RequirementDisplayItem(
        id: "r-open-high", record: openHighRec, activity: nil, status: .idleRequirement,
        childCount: 0, planCount: 0),
    ]
    let snap = RequirementsWorkspaceView.filterSnapshot(
      allItems: items, statusFilter: .all, priorityFilter: "high", funnelFilter: .ready, query: ""
    )
    XCTAssertEqual(snap.funnelCounts[.ready], 1)
    XCTAssertEqual(snap.funnelCounts[.awaitingVerification], nil)
    XCTAssertEqual(snap.availableJourneyTags, ["tasks"])
    XCTAssertEqual(snap.currentItems.map(\.id), ["r-open-high"])

    let authSnap = RequirementsWorkspaceView.filterSnapshot(
      allItems: items, statusFilter: .all, query: "",
      authoritativeFunnelCounts: [
        .all: 42, .inbox: 5, .ready: 37, .awaitingVerification: 3, .deferred: 2,
      ],
      authoritativeJourneyTags: ["browser", "tasks"]
    )
    XCTAssertEqual(authSnap.funnelCounts[.ready], 37)
    XCTAssertEqual(authSnap.availableJourneyTags, ["browser", "tasks"])
  }
}
