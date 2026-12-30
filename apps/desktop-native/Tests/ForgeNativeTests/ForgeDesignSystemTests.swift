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
    // Luminous porcelain canvas (#F6F7F9) with pure-white lifted cards (#FFFFFF) & recessed trays (#EEF1F5).
    XCTAssertLessThan(light.surfaces.canvasOpaque.relativeLuminance, 1.0)
    XCTAssertGreaterThan(
      light.surfaces.card.relativeLuminance, light.surfaces.canvasOpaque.relativeLuminance)
    XCTAssertGreaterThan(
      light.surfaces.canvasOpaque.relativeLuminance, light.surfaces.canvasRecessed.relativeLuminance
    )
    XCTAssertGreaterThan(
      light.surfaces.canvasOpaque.relativeLuminance, light.ink.primary.relativeLuminance + 0.5)
    XCTAssertEqual(light.radii.shell, 16)
    XCTAssertEqual(light.radii.card, 12)
    XCTAssertEqual(light.radii.control, 8)
  }

  func testTactileElevationWarmCanvasAndGlassOverlayTokensCalibratedForBothThemes() {
    for theme in [ForgeTheme.precisionGraphite, ForgeTheme.precisionPorcelain] {
      XCTAssertEqual(theme.surfaces.warmCanvas.alpha, 1.0, accuracy: 0.001)
      XCTAssertGreaterThan(theme.surfaces.glassOverlay.alpha, 0.5)
      XCTAssertLessThan(theme.surfaces.glassOverlay.alpha, 0.95)
      XCTAssertEqual(theme.strokes.innerHighlight, theme.strokes.topHighlight)
      XCTAssertGreaterThan(theme.elevatedShadow.ambient.radius, theme.elevatedShadow.key.radius)
      XCTAssertGreaterThan(theme.elevatedShadow.focusGlow.alpha, 0.05)
    }
    XCTAssertGreaterThan(
      ForgeTheme.precisionGraphite.elevatedShadow.ambient.color.alpha,
      ForgeTheme.precisionPorcelain.elevatedShadow.ambient.color.alpha
    )
  }

  func testMascotStylesPreserveClassicBotAndRenderSyncedIcons() {
    XCTAssertTrue(ForgeBotMascotStyle.allCases.contains(.classicBot))
    XCTAssertGreaterThanOrEqual(ForgeBotMascotStyle.allCases.count, 5)
    for style in ForgeBotMascotStyle.allCases {
      let dockIcon = ForgeMascotIconRenderer.renderDockIcon(style: style, isDark: true)
      XCTAssertEqual(dockIcon.size, NSSize(width: 256, height: 256))
      let idleMenu = ForgeMascotIconRenderer.renderMenuBarIcon(
        style: style, running: false, frame: 0)
      XCTAssertTrue(idleMenu.isTemplate)
      XCTAssertEqual(idleMenu.size, NSSize(width: 18, height: 18))
      let activeMenu = ForgeMascotIconRenderer.renderMenuBarIcon(
        style: style, running: true, frame: 3)
      XCTAssertTrue(activeMenu.isTemplate)
    }
  }

  func testLucideIconSystemMapsAllDestinationsAndCalibratesProportions() {
    // Leafspan-calibrated icon-to-text proportion: icon ~1.04x label size (never oversized 15pt vs 13pt)
    XCTAssertLessThanOrEqual(ForgeRhythm.navIconSize / ForgeRhythm.navTextSize, 1.08)
    XCTAssertLessThanOrEqual(ForgeRhythm.compactIconSize / ForgeRhythm.compactTextSize, 1.08)
    XCTAssertEqual(ForgeLucideIconCache.snappedPointSize(13.4), 13.5)
    XCTAssertEqual(ForgeLucideIconCache.snappedPointSize(13.5), 13.5)

    for destination in DetaillessDestination.allCases {
      let mapped = ForgeLucideIcon.fromSystemName(destination.systemSymbol)
      XCTAssertNotNil(
        mapped,
        "Missing Lucide icon mapping for \(destination.rawValue) (\(destination.systemSymbol))")
    }

    for icon in ForgeLucideIcon.allCases {
      let optical = ForgeLucideIcon.opticalSize(for: icon, base: ForgeRhythm.navIconSize)
      let image = ForgeLucideIconCache.shared.templateImage(for: icon, pointSize: optical)
      XCTAssertTrue(image.isTemplate)
      XCTAssertEqual(image.size, NSSize(width: optical, height: optical))
    }
  }

  func testThreeSpaceInformationArchitectureAndSecondaryConvergence() {
    XCTAssertEqual(
      DetaillessDestination.primaryCases, [.bot, .requirements, .workflows])
    XCTAssertTrue(
      DetaillessDestination.libraryCases.isEmpty,
      "Primary sidebar must stay converged to 3 core spaces (Mission, Goals, Flywheel)")
    XCTAssertEqual(
      DetaillessDestination.secondaryCases, [.project, .browser, .knowledge, .plugins])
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

  func testSVGPathParserTerminatesOnMalformedNonCommandBytes() {
    let path = CGMutablePath()
    ForgeSVGPathParser.append(d: "M 0 0 ? 10 10 ; L 20 20", to: path)
    XCTAssertFalse(path.isEmpty)
    XCTAssertEqual(path.boundingBoxOfPath, CGRect(x: 0, y: 0, width: 20, height: 20))
  }
}
