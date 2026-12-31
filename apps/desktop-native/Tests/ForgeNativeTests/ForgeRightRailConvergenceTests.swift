import XCTest
@testable import ForgeNative

final class ForgeRightRailConvergenceTests: XCTestCase {
  func testInspectorWidthClampsToProtectCenterMinWidth() {
    let narrow = ForgePaneLayoutState.clampedWidth(
      raw: 540,
      spec: .inspector,
      containerWidth: 640,
      reservedOtherWidth: 0
    )
    XCTAssertEqual(narrow, 280, accuracy: 0.5)

    let wide = ForgePaneLayoutState.clampedWidth(
      raw: 700,
      spec: .inspector,
      containerWidth: 1400,
      reservedOtherWidth: 236
    )
    XCTAssertEqual(wide, ForgePaneWidthSpec.inspector.maxWidth, accuracy: 0.5)
  }

  func testRightRailReservedWidthUsesPersistedInspectorWidth() {
    let reserved = ForgePaneLayoutState.rightRailReservedWidth(
      pane: .inspector,
      isSettingsSurface: false,
      destination: .bot,
      containerWidth: 1400,
      sidebarWidth: 236,
      browserWidth: 520,
      documentWidth: 480,
      documentExpanded: false,
      activityWidth: 368,
      inspectorWidth: 460
    )
    XCTAssertEqual(reserved, 460, accuracy: 0.5)

    let nonBot = ForgePaneLayoutState.rightRailReservedWidth(
      pane: .inspector,
      isSettingsSurface: false,
      destination: .requirements,
      containerWidth: 1400,
      sidebarWidth: 236,
      browserWidth: 520,
      documentWidth: 480,
      documentExpanded: false,
      activityWidth: 368,
      inspectorWidth: 460
    )
    XCTAssertEqual(nonBot, 0, accuracy: 0.5)
  }

  func testNormalizedRightRailPaneClearsDestinationScopedPanes() {
    XCTAssertEqual(
      ForgePaneLayoutState.normalizedRightRailPane(current: .inspector, nextDestination: .settings),
      .none
    )
    XCTAssertEqual(
      ForgePaneLayoutState.normalizedRightRailPane(current: .activity, nextDestination: .settings),
      .none
    )
    XCTAssertEqual(
      ForgePaneLayoutState.normalizedRightRailPane(current: .inspector, nextDestination: .requirements),
      .none
    )
    XCTAssertEqual(
      ForgePaneLayoutState.normalizedRightRailPane(current: .browser, nextDestination: .browser),
      .none
    )
    XCTAssertEqual(
      ForgePaneLayoutState.normalizedRightRailPane(current: .inspector, nextDestination: .bot),
      .inspector
    )
    XCTAssertEqual(
      ForgePaneLayoutState.normalizedRightRailPane(current: .activity, nextDestination: .requirements),
      .activity
    )
  }

  func testReconciledBotReturnAnchorInvalidatesOnBotOrThreadChange() {
    let anchor = BotReturnAnchor(
      botId: "bot-a",
      botName: "Builder",
      threadId: "thread-1",
      messageId: "msg-9",
      sourceLabel: "src"
    )
    XCTAssertEqual(
      ForgePaneLayoutState.reconciledBotReturnAnchor(anchor, selectedBotId: "bot-a", selectedThreadId: "thread-1")?.messageId,
      "msg-9"
    )
    XCTAssertNil(
      ForgePaneLayoutState.reconciledBotReturnAnchor(anchor, selectedBotId: "bot-b", selectedThreadId: "thread-1")
    )
    XCTAssertNil(
      ForgePaneLayoutState.reconciledBotReturnAnchor(anchor, selectedBotId: "bot-a", selectedThreadId: "thread-2")
    )
  }

  func testResolvedInspectorToggleMatrix() {
    XCTAssertEqual(ForgePaneLayoutState.resolvedInspectorToggle(currentPane: .none), .inspector)
    XCTAssertEqual(ForgePaneLayoutState.resolvedInspectorToggle(currentPane: .inspector), .none)
    XCTAssertEqual(ForgePaneLayoutState.resolvedInspectorToggle(currentPane: .activity), .inspector)
    XCTAssertEqual(ForgePaneLayoutState.resolvedInspectorToggle(currentPane: .browser), .inspector)
  }

  func testInspectorWidthSpecProvidesBreathableDefaults() {
    XCTAssertEqual(ForgePaneWidthSpec.inspector.defaultWidth, 400, accuracy: 0.5)
    XCTAssertEqual(ForgePaneWidthSpec.inspector.minWidth, 320, accuracy: 0.5)
    XCTAssertEqual(ForgePaneWidthSpec.inspector.maxWidth, 560, accuracy: 0.5)
  }

  func testBotInspectorTabBadgeAndHeaderIndicatorLogic() {
    XCTAssertTrue(BotInspectorTabBadgeLogic.showsRunningDot(for: .progress, isThreadBusy: true))
    XCTAssertFalse(BotInspectorTabBadgeLogic.showsRunningDot(for: .progress, isThreadBusy: false))
    XCTAssertFalse(BotInspectorTabBadgeLogic.showsRunningDot(for: .changes, isThreadBusy: true))

    XCTAssertEqual(
      BotInspectorTabBadgeLogic.badgeCount(for: .attachments, pendingAttachmentsCount: 3, changedFilesCount: 5),
      3
    )
    XCTAssertEqual(
      BotInspectorTabBadgeLogic.badgeCount(for: .changes, pendingAttachmentsCount: 3, changedFilesCount: 5),
      5
    )
    XCTAssertNil(
      BotInspectorTabBadgeLogic.badgeCount(for: .attachments, pendingAttachmentsCount: 0, changedFilesCount: 5)
    )
    XCTAssertNil(
      BotInspectorTabBadgeLogic.badgeCount(for: .knowledge, pendingAttachmentsCount: 3, changedFilesCount: 5)
    )
    XCTAssertEqual(
      BotInspectorTabBadgeLogic.badgeCount(
        for: .knowledge, pendingAttachmentsCount: 0, changedFilesCount: 0, pendingFlywheelCount: 4
      ),
      4
    )

    XCTAssertEqual(
      BotInspectorTabBadgeLogic.headerIndicator(isThreadBusy: true, pendingAttachmentsCount: 0, changedFilesCount: 0),
      .running
    )
    XCTAssertEqual(
      BotInspectorTabBadgeLogic.headerIndicator(isThreadBusy: false, pendingAttachmentsCount: 0, changedFilesCount: 2),
      .attention
    )
    XCTAssertEqual(
      BotInspectorTabBadgeLogic.headerIndicator(isThreadBusy: false, pendingAttachmentsCount: 1, changedFilesCount: 0),
      .attention
    )
    XCTAssertEqual(
      BotInspectorTabBadgeLogic.headerIndicator(
        isThreadBusy: false, pendingAttachmentsCount: 0, changedFilesCount: 0, pendingFlywheelCount: 2
      ),
      .attention
    )
    XCTAssertEqual(
      BotInspectorTabBadgeLogic.headerIndicator(isThreadBusy: false, pendingAttachmentsCount: 0, changedFilesCount: 0),
      .none
    )
  }

  func testInspectorFlywheelClosureAndRightRailSwitcherParity() throws {
    let uiDir = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent("Sources/ForgeNative/UI")

    let inspectorSrc = try String(contentsOf: uiDir.appendingPathComponent("BotInspectorPanel.swift"), encoding: .utf8)
    let knowledgeSrc = try String(contentsOf: uiDir.appendingPathComponent("BotInspectorPanel+Knowledge.swift"), encoding: .utf8)
    let missionSrc = try String(contentsOf: uiDir.appendingPathComponent("MissionCommandStripView.swift"), encoding: .utf8)

    XCTAssertTrue(inspectorSrc.contains("bot.inspector.switchToActivity"))
    XCTAssertTrue(inspectorSrc.contains("bot.inspector.switchToBrowser"))
    XCTAssertTrue(inspectorSrc.contains("workflowPromotionSheet(for:"))
    XCTAssertTrue(knowledgeSrc.contains("WorkflowPromotionSheet("))
    XCTAssertTrue(knowledgeSrc.contains("FlywheelPromotionBannerView("))
    XCTAssertTrue(knowledgeSrc.contains("promotingWorkflowDraft = .fromWorkflowMemory(item)"))
    XCTAssertTrue(knowledgeSrc.contains("ForgeWindowRouter.shared.navigate(to: .knowledge)"))
    XCTAssertFalse(knowledgeSrc.contains("model.page = .knowledge"))
    XCTAssertFalse(missionSrc.contains("mission.quick.inspector"))
  }

  @MainActor
  func testWindowRouterTracksActiveRightRailPane() {
    let router = ForgeWindowRouter()
    XCTAssertEqual(router.activeRightRailPane, .none)
    router.activeRightRailPane = .inspector
    XCTAssertEqual(router.activeRightRailPane, .inspector)
    router.activeRightRailPane = .browser
    XCTAssertEqual(router.activeRightRailPane, .browser)
  }
}
