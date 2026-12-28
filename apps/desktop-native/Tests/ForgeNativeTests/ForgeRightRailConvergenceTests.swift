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
}
