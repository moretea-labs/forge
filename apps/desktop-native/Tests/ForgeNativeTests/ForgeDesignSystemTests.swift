import XCTest

@testable import ForgeNative

final class ForgeDesignSystemTests: XCTestCase {
  func testPrecisionGraphiteThemeEnforcesCanvasOnGlassHierarchy() {
    let theme = ForgeTheme.precisionGraphite

    // Main workspace canvas must be fully opaque deep graphite (#14171C)
    XCTAssertEqual(theme.surfaces.canvasOpaque.alpha, 1.0, accuracy: 0.001)
    XCTAssertEqual(theme.surfaces.card.alpha, 1.0, accuracy: 0.001)
    XCTAssertEqual(theme.surfaces.cardElevated.alpha, 1.0, accuracy: 0.001)

    // Sidebar stays translucent glass while canvas -> card -> elevated card steps cleanly upward
    XCTAssertLessThan(theme.surfaces.sidebarGlassTint.alpha, 0.5)
    XCTAssertLessThan(
      theme.surfaces.canvasRecessed.relativeLuminance,
      theme.surfaces.canvasOpaque.relativeLuminance
    )
    XCTAssertLessThan(
      theme.surfaces.canvasOpaque.relativeLuminance,
      theme.surfaces.card.relativeLuminance
    )
    XCTAssertLessThan(
      theme.surfaces.card.relativeLuminance,
      theme.surfaces.cardElevated.relativeLuminance
    )

    // Concentric radii invariant: shell > card > control
    XCTAssertGreaterThan(theme.radii.shell, theme.radii.card)
    XCTAssertGreaterThan(theme.radii.card, theme.radii.control)

    // 1px top highlight is brighter than general hairline stroke
    XCTAssertGreaterThan(theme.strokes.topHighlight.alpha, theme.strokes.hairline.alpha)
  }

  func testTaskStatusDistinguishesRunningFromIdleRequirement() {
    XCTAssertTrue(ForgeTaskStatus.running.isActuallyRunning)
    XCTAssertFalse(ForgeTaskStatus.idleRequirement.isActuallyRunning)
    XCTAssertFalse(ForgeTaskStatus.waitingDecision.isActuallyRunning)
    XCTAssertFalse(ForgeTaskStatus.delivered.isActuallyRunning)
    XCTAssertNotEqual(ForgeTaskStatus.running.label, ForgeTaskStatus.idleRequirement.label)
  }

  func testDetaillessNavigationMatches743PrimaryIA() {
    XCTAssertEqual(
      DetaillessDestination.primaryCases,
      [.bot, .activity, .project, .inbox]
    )
    XCTAssertEqual(DetaillessDestination.utilityCases, [.settings])
    XCTAssertEqual(DetaillessDestination.from(legacy: .agent), .bot)
    XCTAssertEqual(DetaillessDestination.from(legacy: .projects), .project)
    XCTAssertEqual(DetaillessDestination.from(legacy: .settings), .settings)
  }
}
