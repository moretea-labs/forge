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

  func testResolvedModeToggleAnchorIsSymmetric() {
    let captured = ForgePaneLayoutState.resolvedModeToggleAnchor(
      currentMode: .bot,
      nextMode: .agent,
      existingAnchor: nil,
      botId: "bot-a",
      botName: "Builder",
      threadId: "thread-1"
    )
    XCTAssertEqual(captured?.botId, "bot-a")
    XCTAssertEqual(captured?.threadId, "thread-1")
    XCTAssertNil(captured?.messageId)

    let existing = BotReturnAnchor(
      botId: "bot-a",
      botName: "Builder",
      threadId: "thread-1",
      messageId: "msg-42",
      sourceLabel: "card"
    )
    let preserved = ForgePaneLayoutState.resolvedModeToggleAnchor(
      currentMode: .bot,
      nextMode: .agent,
      existingAnchor: existing,
      botId: "bot-a",
      botName: "Builder",
      threadId: "thread-1"
    )
    XCTAssertEqual(preserved?.messageId, "msg-42")

    let cleared = ForgePaneLayoutState.resolvedModeToggleAnchor(
      currentMode: .agent,
      nextMode: .bot,
      existingAnchor: existing,
      botId: "bot-a",
      botName: "Builder",
      threadId: "thread-1"
    )
    XCTAssertNil(cleared)
  }

  func testRightRailPaneAfterModeSwitchPreservesParallelPanes() {
    let sharedPanes: [ForgeRightRailPane] = [.none, .activity, .browser, .document]
    for pane in sharedPanes {
      XCTAssertEqual(
        ForgePaneLayoutState.rightRailPaneAfterModeSwitch(current: pane, nextMode: .bot),
        pane
      )
      XCTAssertEqual(
        ForgePaneLayoutState.rightRailPaneAfterModeSwitch(current: pane, nextMode: .agent),
        pane
      )
    }
    XCTAssertEqual(
      ForgePaneLayoutState.rightRailPaneAfterModeSwitch(current: .inspector, nextMode: .bot),
      .inspector
    )
    XCTAssertEqual(
      ForgePaneLayoutState.rightRailPaneAfterModeSwitch(current: .inspector, nextMode: .agent),
      .inspector
    )
  }

  func testResolvedInspectorToggleMatrix() {
    let fromBot = ForgePaneLayoutState.resolvedInspectorToggle(currentMode: .bot, currentPane: .none)
    XCTAssertEqual(fromBot.nextMode, .bot)
    XCTAssertEqual(fromBot.nextPane, .inspector)
    XCTAssertFalse(fromBot.switchedFromBot)

    let closeBot = ForgePaneLayoutState.resolvedInspectorToggle(currentMode: .bot, currentPane: .inspector)
    XCTAssertEqual(closeBot.nextMode, .bot)
    XCTAssertEqual(closeBot.nextPane, .none)
    XCTAssertFalse(closeBot.switchedFromBot)

    let fromBotWithActivity = ForgePaneLayoutState.resolvedInspectorToggle(currentMode: .bot, currentPane: .activity)
    XCTAssertEqual(fromBotWithActivity.nextMode, .bot)
    XCTAssertEqual(fromBotWithActivity.nextPane, .inspector)
    XCTAssertFalse(fromBotWithActivity.switchedFromBot)

    let openAgent = ForgePaneLayoutState.resolvedInspectorToggle(currentMode: .agent, currentPane: .none)
    XCTAssertEqual(openAgent.nextMode, .agent)
    XCTAssertEqual(openAgent.nextPane, .inspector)
    XCTAssertFalse(openAgent.switchedFromBot)

    let closeAgent = ForgePaneLayoutState.resolvedInspectorToggle(currentMode: .agent, currentPane: .inspector)
    XCTAssertEqual(closeAgent.nextMode, .agent)
    XCTAssertEqual(closeAgent.nextPane, .none)
    XCTAssertFalse(closeAgent.switchedFromBot)
  }
}
