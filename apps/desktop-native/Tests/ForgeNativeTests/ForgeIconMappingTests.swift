import AppKit
import XCTest

@testable import ForgeNative

final class ForgeIconMappingTests: XCTestCase {
  func testMigratedUISystemImageNamesMapToLucideIcons() {
    let expected: [String: ForgeLucideIcon] = [
      "sparkles": .sparkles,
      "arrow.triangle.2.circlepath": .rotateCw,
      "play": .play,
      "pencil": .pencil,
      "trash": .trash2,
      "checkmark": .check,
      "arrowshape.turn.up.left": .cornerUpLeft,
      "doc.on.doc": .copy,
      "doc.richtext": .fileText,
      "clock.arrow.circlepath": .clock,
      "info.circle": .info,
      "wand.and.stars": .sparkles,
      "square.and.arrow.up": .share,
      "xmark": .x,
      "checklist": .listChecks,
    ]

    for (symbol, icon) in expected {
      XCTAssertEqual(
        ForgeLucideIcon.fromSystemName(symbol),
        icon,
        "Expected \(symbol) to map to \(icon)"
      )
    }
  }

  func testNewLucideIconsRenderTemplateImages() {
    let icons: [ForgeLucideIcon] = [.share, .listChecks, .rotateCw, .cornerUpLeft, .fileText]
    for icon in icons {
      let image = ForgeLucideIconCache.shared.templateImage(
        for: icon,
        pointSize: ForgeRhythm.compactIconSize,
        filled: false
      )
      XCTAssertTrue(image.isTemplate, "\(icon) should render as template NSImage")
      XCTAssertGreaterThan(image.size.width, 0)
      XCTAssertGreaterThan(image.size.height, 0)
    }
  }
}
