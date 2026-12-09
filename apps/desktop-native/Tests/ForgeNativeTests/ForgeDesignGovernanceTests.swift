import XCTest

@testable import ForgeNative

/// Automated sustainable-refactoring design governance gate:
/// - Prevents hardcoded dark-only appearance locks in app/window entrypoints
/// - Enforces ZERO legacy beveled `.bordered` / `.borderedProminent` buttons across the entire app
/// - Enforces ZERO native beveled `.pickerStyle(.segmented)` across the entire app
final class ForgeDesignGovernanceTests: XCTestCase {
  private var sourceRoot: URL {
    URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent("Sources/ForgeNative")
  }

  private func allSwiftFiles() throws -> [URL] {
    let enumerator = FileManager.default.enumerator(
      at: sourceRoot,
      includingPropertiesForKeys: nil
    )
    var files: [URL] = []
    while let url = enumerator?.nextObject() as? URL {
      if url.pathExtension == "swift" {
        files.append(url)
      }
    }
    return files.sorted { $0.path < $1.path }
  }

  func testAppAndWindowDoNotHardcodeDarkOnlyAppearance() throws {
    let appSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("ForgeNativeApp.swift"),
      encoding: .utf8
    )
    XCTAssertFalse(appSource.contains(".preferredColorScheme(.dark)"))
    XCTAssertTrue(appSource.contains("ForgeAppearanceStore"))

    let designSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("ForgeClientDesign.swift"),
      encoding: .utf8
    )
    XCTAssertFalse(designSource.contains("window.appearance = NSAppearance(named: .darkAqua)"))
  }

  func testEntireAppContainsZeroLegacyBeveledButtonsOrSegmentedPickers() throws {
    let forbiddenButtonStyles = [
      ".buttonStyle(.bordered)",
      ".buttonStyle(.borderedProminent)",
      ".buttonStyle(.borderless)",
      ".buttonStyle(.link)",
    ]
    for file in try allSwiftFiles() {
      let rel = file.path.replacingOccurrences(of: sourceRoot.path + "/", with: "")
      let text = try String(contentsOf: file, encoding: .utf8)
      for style in forbiddenButtonStyles {
        XCTAssertFalse(text.contains(style), "Legacy button style \(style) in \(rel)")
      }
      XCTAssertFalse(text.contains(".pickerStyle(.segmented)"), "Legacy segmented picker in \(rel)")
      XCTAssertFalse(text.contains(".toggleStyle(.checkbox)"), "Legacy beveled checkbox toggle in \(rel)")
      XCTAssertFalse(text.contains(".textFieldStyle(.roundedBorder)"), "Legacy roundedBorder TextField in \(rel)")
    }
  }

  func testUnifiedShellContainsNoDeadLegacyTwoColumnSidebarViews() throws {
    let shellSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("ForgeClientShell.swift"),
      encoding: .utf8
    )
    XCTAssertFalse(shellSource.contains("private var iconRail"))
    XCTAssertFalse(shellSource.contains("private var listColumn"))
    XCTAssertFalse(shellSource.contains("private var contextualSidebar"))
    XCTAssertFalse(shellSource.contains("private var settingsRailButton"))
  }

  func testEntireAppContainsZeroLegacySwiftUIMaterialsInCanvasViews() throws {
    let forbiddenMaterials = [
      ".ultraThinMaterial",
      ".thinMaterial",
      ".regularMaterial",
      ".thickMaterial",
      ".ultraThickMaterial",
    ]
    for file in try allSwiftFiles() {
      let rel = file.path.replacingOccurrences(of: sourceRoot.path + "/", with: "")
      let text = try String(contentsOf: file, encoding: .utf8)
      let codeLines = text.components(separatedBy: .newlines).filter {
        !$0.trimmingCharacters(in: .whitespaces).hasPrefix("//")
      }
      let code = codeLines.joined(separator: "\n")
      for material in forbiddenMaterials {
        XCTAssertFalse(code.contains(material), "Legacy SwiftUI material \(material) in \(rel)")
      }
    }
  }

  func testNoHardcodedRGBColorsOutsideDesignSystem() throws {
    for file in try allSwiftFiles() {
      let rel = file.path.replacingOccurrences(of: sourceRoot.path + "/", with: "")
      if rel.hasPrefix("DesignSystem/") { continue }
      let text = try String(contentsOf: file, encoding: .utf8)
      XCTAssertFalse(text.contains("Color(red:"), "Hardcoded RGB Color(red:) outside DesignSystem in \(rel)")
    }
  }

  func testAppNavigationMenuRoutesThroughUnifiedDetaillessDestinations() throws {
    let appSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("ForgeNativeApp.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(appSource.contains("forgeNavigateDestination"))
    for destination in DetaillessDestination.allCases {
      XCTAssertTrue(
        appSource.contains("DetaillessDestination.\(destination.rawValue)"),
        "ForgeNativeApp.swift missing navigation command for \(destination.rawValue)"
      )
    }
  }
}
