import XCTest

@testable import ForgeNative

final class MissionCommandStripTests: XCTestCase {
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

  private func makeDesktopEvent(
    seq: Int,
    status: String,
    label: String = "desktop_press",
    detail: String? = "Click Save"
  ) -> AgentLiveActivityEvent {
    AgentLiveActivityEvent(
      phase: "tool",
      label: label,
      detail: detail,
      status: status,
      startedAt: "2026-12-31T10:00:0\(seq)Z",
      completedAt: (status == "running" || status == "output") ? nil : "2026-12-31T10:00:0\(seq + 1)Z",
      toolCallId: UUID().uuidString,
      eventId: UUID().uuidString,
      eventSeq: seq,
      output: #"{"appName":"TextEdit"}"#,
      outputTruncated: false,
      durationMs: 120
    )
  }

  func testTakeoverSignalResolverPrecedenceAcrossBrowserAndDesktopStates() {
    // 1. Idle when nothing is active
    let idle = MissionTakeoverSignalResolver.resolve(
      browserPendingHandoffCount: 0,
      browserAgentRunningCount: 0,
      browserTabCount: 0,
      desktopLockState: .idle
    )
    XCTAssertEqual(idle, .idle)
    XCTAssertFalse(idle.isUrgentTakeover)
    XCTAssertFalse(idle.routesToDesktopActivity)

    // 2. Open browser tabs only -> active (browser)
    let tabsOnly = MissionTakeoverSignalResolver.resolve(
      browserPendingHandoffCount: 0,
      browserAgentRunningCount: 0,
      browserTabCount: 2,
      desktopLockState: .idle
    )
    XCTAssertEqual(tabsOnly, .active(browserRunningCount: 0, browserTabCount: 2, desktopControlling: false))
    XCTAssertEqual(tabsOnly.icon, .globe)
    XCTAssertFalse(tabsOnly.routesToDesktopActivity)

    // 3. Browser agentRunning -> active (agent controlling label)
    let browserRunning = MissionTakeoverSignalResolver.resolve(
      browserPendingHandoffCount: 0,
      browserAgentRunningCount: 1,
      browserTabCount: 2,
      desktopLockState: .idle
    )
    XCTAssertEqual(browserRunning, .active(browserRunningCount: 1, browserTabCount: 2, desktopControlling: false))
    XCTAssertEqual(browserRunning.compactLabel, L10n.t("browser.splitDrawer.agentControlling", "1"))

    // 4. Desktop controlling -> active with desktop routing & cpu icon
    let desktopControlling = MissionTakeoverSignalResolver.resolve(
      browserPendingHandoffCount: 0,
      browserAgentRunningCount: 1,
      browserTabCount: 2,
      desktopLockState: .controlling
    )
    XCTAssertEqual(desktopControlling, .active(browserRunningCount: 1, browserTabCount: 2, desktopControlling: true))
    XCTAssertEqual(desktopControlling.icon, .cpu)
    XCTAssertTrue(desktopControlling.routesToDesktopActivity)
    XCTAssertEqual(desktopControlling.compactLabel, L10n.t("computerUse.hud.controllingTitle"))

    // 5. Desktop handedOff -> urgent needsTakeover routed to desktop activity
    let desktopHandedOff = MissionTakeoverSignalResolver.resolve(
      browserPendingHandoffCount: 0,
      browserAgentRunningCount: 0,
      browserTabCount: 1,
      desktopLockState: .handedOff
    )
    XCTAssertEqual(desktopHandedOff, .needsTakeover(browserHandoffCount: 0, desktopLockState: .handedOff))
    XCTAssertTrue(desktopHandedOff.isUrgentTakeover)
    XCTAssertTrue(desktopHandedOff.routesToDesktopActivity)
    XCTAssertEqual(desktopHandedOff.icon, .cpu)

    // 6. Browser handoff overrides desktop states for browser takeover routing
    let browserHandoff = MissionTakeoverSignalResolver.resolve(
      browserPendingHandoffCount: 2,
      browserAgentRunningCount: 1,
      browserTabCount: 3,
      desktopLockState: .controlling
    )
    XCTAssertEqual(browserHandoff, .needsTakeover(browserHandoffCount: 2, desktopLockState: .controlling))
    XCTAssertTrue(browserHandoff.isUrgentTakeover)
    XCTAssertFalse(browserHandoff.routesToDesktopActivity)
    XCTAssertEqual(browserHandoff.icon, .globe)
  }

  func testDeduplicateEmptyHeroRemovesPulseSurfacedItemsAndKeepsOverflow() {
    let run1 = makeActivityItem(requirementId: "REQ-1", title: "Goal 1", status: .running)
    let wait2 = makeActivityItem(requirementId: "REQ-2", title: "Goal 2", status: .waitingDecision)
    let deliv3 = makeActivityItem(requirementId: "REQ-3", title: "Goal 3", status: .delivered)
    let run4 = makeActivityItem(requirementId: "REQ-4", title: "Goal 4", status: .running)
    let wait5 = makeActivityItem(requirementId: "REQ-5", title: "Goal 5", status: .waitingDecision)

    let deduped = MissionLiveStatusRibbonLogic.deduplicateEmptyHero(
      pulseItems: [run1, wait2, deliv3, run4],
      runningGoals: [run1, run4],
      waitingDecisionTasks: [wait2, wait5]
    )

    XCTAssertEqual(deduped.runningGoals.map(\.requirementId), ["REQ-4"])
    XCTAssertEqual(deduped.waitingDecisionTasks.map(\.requirementId), ["REQ-5"])
  }

  @MainActor
  func testExecutionSessionRegistryAggregatesComputerUseLockState() {
    let registry = ExecutionSessionRegistry()
    XCTAssertEqual(registry.activeComputerUseLockState(), .idle)

    let sessionA = registry.beginSession(threadId: "t-a", botId: "bot-a")
    sessionA?.streamState.liveActivity = AgentLiveActivity(
      conversationId: "conv-a",
      status: "running",
      phase: "tool",
      toolActivityCount: 1,
      lastActivity: "Clicking",
      startedAt: "2026-12-31T10:00:00Z",
      updatedAt: "2026-12-31T10:00:01Z",
      events: [makeDesktopEvent(seq: 1, status: "running")]
    )
    XCTAssertEqual(registry.activeComputerUseLockState(), .controlling)

    let sessionB = registry.beginSession(threadId: "t-b", botId: "bot-b")
    sessionB?.cancelRequestedBeforeTurn = true
    sessionB?.streamState.liveActivity = AgentLiveActivity(
      conversationId: "conv-b",
      status: "running",
      phase: "tool",
      toolActivityCount: 1,
      lastActivity: "Returning control",
      startedAt: "2026-12-31T10:00:00Z",
      updatedAt: "2026-12-31T10:00:01Z",
      events: [makeDesktopEvent(seq: 1, status: "running")]
    )
    XCTAssertEqual(registry.activeComputerUseLockState(), .takingOver)

    sessionB?.streamState.liveActivity = AgentLiveActivity(
      conversationId: "conv-b",
      status: "completed",
      phase: "tool",
      toolActivityCount: 1,
      lastActivity: "Handed off",
      startedAt: "2026-12-31T10:00:00Z",
      updatedAt: "2026-12-31T10:00:02Z",
      events: [makeDesktopEvent(seq: 1, status: "completed")]
    )
    XCTAssertEqual(registry.activeComputerUseLockState(), .handedOff)
  }

  func testBotChatViewWiresInlineWorkflowPromotionSheetWithoutDroppingMemory() throws {
    let sourceURL = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent("Sources/ForgeNative/UI/BotChatView.swift")
    let source = try String(contentsOf: sourceURL, encoding: .utf8)

    XCTAssertTrue(source.contains("promotingWorkflowDraft = .fromWorkflowMemory(memory)"))
    XCTAssertTrue(source.contains("WorkflowPromotionSheet("))
    XCTAssertTrue(source.contains("MissionLiveStatusRibbonLogic.deduplicateEmptyHero("))
    XCTAssertFalse(source.contains("onOpenWorkflowMemory: { _ in"))
  }
}
