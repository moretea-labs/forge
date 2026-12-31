import ForgeBrowserHost
import XCTest

@testable import ForgeNative

final class BotEmptyHeroStartersTests: XCTestCase {
  private func makeDecisionCard(
    id: String,
    title: String,
    requirementId: String? = nil
  ) -> DetaillessInboxDedupeItem {
    let request = UserRequestDetail(
      requestId: id,
      kind: "user_decision_request",
      title: title,
      summary: "Summary for \(title)",
      actionRequired: "product_decision",
      status: "pending",
      targetRepoId: "repo-1",
      targetScopeKind: "requirement",
      updatedAt: "2026-12-31T10:00:00Z",
      targetScopeId: requirementId,
      targetRequirementId: requirementId
    )
    return DetaillessInboxDedupeItem(
      id: id,
      dedupeKey: id,
      category: .decision,
      primaryRequest: request,
      allRequestIds: [id],
      occurrenceCount: 1
    )
  }

  private func makeActivityItem(
    requirementId: String,
    title: String,
    status: ForgeTaskStatus
  ) -> DetaillessActivityItem {
    DetaillessActivityItem(
      id: requirementId,
      taskRef: requirementId,
      requirementId: requirementId,
      title: title,
      projectId: "proj-1",
      projectName: "Forge",
      repositoryId: "repo-1",
      priority: "high",
      assignee: "product-builder",
      reconcileRequired: false,
      status: status,
      requirementActive: true,
      actuallyRunning: status == .running,
      stageSummary: status == .running ? "Implementing" : "Waiting",
      blocker: nil,
      updatedAt: "2026-12-31T10:00:00Z",
      currentPlanId: nil,
      runId: nil,
      model: nil,
      turns: 1,
      evidenceCount: 0
    )
  }

  private func makeBrowserTab(
    id: String,
    title: String,
    url: String = "https://github.com/login"
  ) -> ForgeBrowserTabSnapshot {
    ForgeBrowserTabSnapshot(
      id: id,
      url: url,
      title: title,
      controlState: .awaitingHandoff,
      handoffReason: "Sign in required",
      createdAt: "2026-12-31T10:00:00Z",
      updatedAt: "2026-12-31T10:01:00Z"
    )
  }

  private func makeWorkflowMemory(
    id: String,
    workflowId: String?,
    botId: String = "product-builder"
  ) -> RuntimeBotWorkflowMemoryItem {
    let record = RuntimeBotWorkflowMemoryRecord(
      memoryId: id,
      botId: botId,
      repoId: "repo-1",
      workflowId: workflowId,
      stage: "build",
      focusScopes: ["ui"],
      triggerKeywords: ["hero"],
      checkpointSummaries: ["Verified empty hero"],
      lastRunId: "run-1",
      lastRequirementId: nil,
      lastSummary: "Summary",
      allowedPaths: [],
      successCount: 2,
      firstSucceededAt: "2026-12-30T00:00:00Z",
      lastSucceededAt: "2026-12-31T00:00:00Z"
    )
    let replay = RuntimeBotWorkflowReplayAction(
      capabilityId: "bot.control",
      action: "session_open",
      mode: .replay,
      label: "Replay",
      botId: botId,
      repoId: "repo-1",
      allowedPaths: [],
      newRun: true
    )
    let refine = RuntimeBotWorkflowReplayAction(
      capabilityId: "bot.control",
      action: "session_open",
      mode: .refine,
      label: "Refine",
      botId: botId,
      repoId: "repo-1",
      allowedPaths: [],
      newRun: true
    )
    return RuntimeBotWorkflowMemoryItem(
      memory: record,
      score: 0.9,
      matchReasons: ["recent"],
      replayAction: replay,
      refineAction: refine
    )
  }

  func testZeroSignalsReturnsEmptyWithoutGenericFillers() {
    let starters = BotEmptyHeroStarterBuilder.build(
      pendingDecisionCards: [],
      waitingDecisionTasks: [],
      browserHandoffTabs: [],
      unpromotedWorkflowMemories: [],
      runningGoals: [],
      recentThreadTitle: nil,
      recentThreadId: nil,
      activeContextName: nil
    )
    XCTAssertTrue(
      starters.isEmpty,
      "Empty hero must return 0 starters when no live Mission signals exist (no generic chatbot fillers)"
    )
  }

  func testPriorityOrderDecisionsBrowserMemoryRunningGoalThreadContext() {
    let starters = BotEmptyHeroStarterBuilder.build(
      pendingDecisionCards: [makeDecisionCard(id: "dec-1", title: "Approve release notes")],
      waitingDecisionTasks: [makeActivityItem(requirementId: "REQ-WAIT-1", title: "Confirm API scope", status: .waitingDecision)],
      browserHandoffTabs: [makeBrowserTab(id: "tab-1", title: "App Store Connect")],
      unpromotedWorkflowMemories: [makeWorkflowMemory(id: "mem-1", workflowId: "nightly-release")],
      runningGoals: [makeActivityItem(requirementId: "REQ-RUN-1", title: "Ship V4 convergence", status: .running)],
      recentThreadTitle: "Release triage",
      recentThreadId: "thread-1",
      activeContextName: "forge",
      maxCount: 7
    )

    XCTAssertEqual(
      starters.map(\.actionKind),
      [
        .quoteDecision(cardId: "dec-1"),
        .handleWaitingTask(requirementId: "REQ-WAIT-1"),
        .browserHandoff(tabId: "tab-1"),
        .promoteWorkflowMemory(memoryId: "mem-1"),
        .openRunningGoal(requirementId: "REQ-RUN-1"),
        .insertPrompt(starters[5].prompt),
        .sendPrompt(starters[6].prompt),
      ]
    )
    XCTAssertTrue(starters[0].isUrgentSignal)
    XCTAssertTrue(starters[1].isUrgentSignal)
    XCTAssertTrue(starters[2].isUrgentSignal)
    XCTAssertFalse(starters[3].isUrgentSignal)
  }

  func testCapEnforcesMaxVisibleStarters() {
    let starters = BotEmptyHeroStarterBuilder.build(
      pendingDecisionCards: [
        makeDecisionCard(id: "dec-1", title: "Decision 1"),
        makeDecisionCard(id: "dec-2", title: "Decision 2"),
      ],
      waitingDecisionTasks: [
        makeActivityItem(requirementId: "REQ-W1", title: "Wait 1", status: .waitingDecision)
      ],
      browserHandoffTabs: [
        makeBrowserTab(id: "tab-1", title: "GitHub Login"),
        makeBrowserTab(id: "tab-2", title: "Stripe 2FA"),
      ],
      unpromotedWorkflowMemories: [
        makeWorkflowMemory(id: "mem-1", workflowId: "deploy-flow")
      ],
      runningGoals: [
        makeActivityItem(requirementId: "REQ-R1", title: "Running goal", status: .running)
      ],
      recentThreadTitle: "Recent thread",
      recentThreadId: "t-1",
      activeContextName: "forge"
    )

    XCTAssertEqual(starters.count, BotEmptyHeroStarterBuilder.maxVisibleStarters)
    XCTAssertEqual(
      starters.map(\.actionKind),
      [
        .quoteDecision(cardId: "dec-1"),
        .quoteDecision(cardId: "dec-2"),
        .browserHandoff(tabId: "tab-1"),
        .browserHandoff(tabId: "tab-2"),
      ]
    )
  }

  func testBrowserHandoffFallsBackToHostWhenTitleEmpty() {
    let starters = BotEmptyHeroStarterBuilder.build(
      pendingDecisionCards: [],
      waitingDecisionTasks: [],
      browserHandoffTabs: [makeBrowserTab(id: "tab-auth", title: "   ", url: "https://appstoreconnect.apple.com/apps")],
      unpromotedWorkflowMemories: [],
      runningGoals: [],
      recentThreadTitle: nil,
      recentThreadId: nil,
      activeContextName: nil
    )

    XCTAssertEqual(starters.count, 1)
    XCTAssertEqual(starters[0].actionKind, .browserHandoff(tabId: "tab-auth"))
    XCTAssertTrue(starters[0].title.contains("appstoreconnect.apple.com"))
  }

  func testWaitingTaskExcludedFromRunningGoalDuplicates() {
    let starters = BotEmptyHeroStarterBuilder.build(
      pendingDecisionCards: [makeDecisionCard(id: "dec-1", title: "Approve", requirementId: "REQ-SHARED")],
      waitingDecisionTasks: [makeActivityItem(requirementId: "REQ-SHARED", title: "Approve", status: .waitingDecision)],
      browserHandoffTabs: [],
      unpromotedWorkflowMemories: [],
      runningGoals: [makeActivityItem(requirementId: "REQ-SHARED", title: "Approve", status: .running)],
      recentThreadTitle: nil,
      recentThreadId: nil,
      activeContextName: nil
    )

    XCTAssertEqual(starters.count, 1)
    XCTAssertEqual(starters[0].actionKind, .quoteDecision(cardId: "dec-1"))
  }
}
