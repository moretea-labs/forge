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
}
