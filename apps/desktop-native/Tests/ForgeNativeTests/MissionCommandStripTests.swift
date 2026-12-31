import XCTest

@testable import ForgeNative

final class MissionCommandStripTests: XCTestCase {
  private func makeActivityItem(
    requirementId: String,
    title: String,
    status: ForgeTaskStatus,
    stageSummary: String? = nil,
    blocker: String? = nil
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
      stageSummary: stageSummary ?? (status == .running ? "Implementing" : "Waiting"),
      blocker: blocker,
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

  func testMissionOutcomesPulseLogicPrioritizesSummarizesAndFormatsSubtitle() {
    let delivered = makeActivityItem(
      requirementId: "REQ-DELIV", title: "Shipped V4", status: .delivered,
      stageSummary: "Verified on macOS"
    )
    let running = makeActivityItem(
      requirementId: "REQ-RUN", title: "Build Flywheel", status: .running,
      stageSummary: "Running Swift tests"
    )
    let waiting = makeActivityItem(
      requirementId: "REQ-WAIT", title: "Approve Release", status: .waitingDecision,
      stageSummary: "Waiting", blocker: "Needs App Store confirmation"
    )
    let planned = makeActivityItem(
      requirementId: "REQ-PLAN", title: "Future Idea", status: .cancelled
    )
    let waiting2 = makeActivityItem(
      requirementId: "REQ-WAIT-2", title: "Same Title", status: .waitingDecision,
      stageSummary: "Same Title", blocker: nil
    )

    let all = [delivered, planned, running, waiting, waiting2]
    let prioritized = MissionOutcomesPulseLogic.prioritize(all, limit: 3)
    XCTAssertEqual(prioritized.map(\.requirementId), ["REQ-WAIT", "REQ-WAIT-2", "REQ-RUN"])

    let summary = MissionOutcomesPulseLogic.summarize(all)
    XCTAssertEqual(summary.waitingDecisionCount, 2)
    XCTAssertEqual(summary.runningCount, 1)
    XCTAssertEqual(summary.deliveredCount, 1)
    XCTAssertFalse(summary.isEmpty)
    XCTAssertTrue(summary.compactLabel.contains("2"))

    XCTAssertEqual(MissionOutcomesPulseLogic.subtitle(for: waiting), "Needs App Store confirmation")
    XCTAssertEqual(MissionOutcomesPulseLogic.subtitle(for: running), "Running Swift tests")
    XCTAssertNil(MissionOutcomesPulseLogic.subtitle(for: waiting2))
  }

  func testSidebarSpaceSignalLogicBadgeCountSurfacesMissionAndFlywheel() {
    XCTAssertEqual(
      ForgeSidebarSpaceSignalLogic.badgeCount(
        for: .bot, pendingDecisionCount: 3, pendingFlywheelCount: 5
      ),
      3
    )
    XCTAssertEqual(
      ForgeSidebarSpaceSignalLogic.badgeCount(
        for: .workflows, pendingDecisionCount: 3, pendingFlywheelCount: 5
      ),
      5
    )
    XCTAssertEqual(
      ForgeSidebarSpaceSignalLogic.badgeCount(
        for: .requirements, pendingDecisionCount: 3, pendingFlywheelCount: 5
      ),
      0
    )
    XCTAssertEqual(
      ForgeSidebarSpaceSignalLogic.badgeCount(
        for: .workflows, pendingDecisionCount: 0, pendingFlywheelCount: -2
      ),
      0
    )
  }

  func testWorkflowsWorkspaceViewWiresTopFlywheelPromotionBanner() throws {
    let sourceURL = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent("Sources/ForgeNative/UI/WorkflowsWorkspaceView.swift")
    let source = try String(contentsOf: sourceURL, encoding: .utf8)

    XCTAssertTrue(source.contains("FlywheelPromotionBannerView("))
    XCTAssertTrue(source.contains("MissionLiveStatusRibbonLogic.pendingFlywheelCandidates("))
  }
}
