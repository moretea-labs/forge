import XCTest

@testable import ForgeNative

final class ForgeDesignSystemTests: XCTestCase {
  func testPrecisionGraphiteAndPorcelainThemesEnforceSymmetricCanvasOnGlassHierarchy() {
    let dark = ForgeTheme.precisionGraphite
    XCTAssertTrue(dark.isDark)
    XCTAssertEqual(dark.surfaces.canvasOpaque.alpha, 1.0, accuracy: 0.001)
    XCTAssertLessThan(dark.surfaces.sidebarGlassTint.alpha, 0.30)
    XCTAssertGreaterThan(
      dark.ink.primary.relativeLuminance, dark.surfaces.canvasOpaque.relativeLuminance + 0.5)
    XCTAssertEqual(dark.radii.shell, 16)
    XCTAssertEqual(dark.radii.card, 12)
    XCTAssertEqual(dark.radii.control, 8)

    let light = ForgeTheme.precisionPorcelain
    XCTAssertFalse(light.isDark)
    XCTAssertEqual(light.surfaces.canvasOpaque.alpha, 1.0, accuracy: 0.001)
    XCTAssertLessThan(light.surfaces.sidebarGlassTint.alpha, 0.35)
    // Pure luminous porcelain canvas (#FFFFFF) with crisp hairline & micro-shadow separation.
    XCTAssertLessThanOrEqual(light.surfaces.canvasOpaque.relativeLuminance, 1.0)
    XCTAssertGreaterThanOrEqual(
      light.surfaces.card.relativeLuminance, light.surfaces.canvasOpaque.relativeLuminance)
    XCTAssertGreaterThan(
      light.surfaces.canvasOpaque.relativeLuminance, light.ink.primary.relativeLuminance + 0.5)
    XCTAssertEqual(light.radii.shell, 16)
    XCTAssertEqual(light.radii.card, 12)
    XCTAssertEqual(light.radii.control, 8)
  }

  func testDetaillessNavigationPromotesLibraryOutOfSettings() {
    XCTAssertEqual(DetaillessDestination.primaryCases, [.bot, .activity, .workflows, .inbox])
    XCTAssertEqual(DetaillessDestination.libraryCases, [.project, .knowledge, .plugins, .usage])
    XCTAssertEqual(DetaillessDestination.utilityCases, [.settings])
  }

  func testTaskStatusDistinguishesRunningFromIdleRequirement() {
    XCTAssertTrue(ForgeTaskStatus.running.isActuallyRunning)
    XCTAssertFalse(ForgeTaskStatus.idleRequirement.isActuallyRunning)
    XCTAssertFalse(ForgeTaskStatus.waitingDecision.isActuallyRunning)
    XCTAssertFalse(ForgeTaskStatus.delivered.isActuallyRunning)
    XCTAssertNotEqual(
      ForgeTaskStatus.running.color(in: .precisionGraphite),
      ForgeTaskStatus.idleRequirement.color(in: .precisionGraphite)
    )
    XCTAssertNotEqual(
      ForgeTaskStatus.running.color(in: .precisionPorcelain),
      ForgeTaskStatus.idleRequirement.color(in: .precisionPorcelain)
    )
  }
}
