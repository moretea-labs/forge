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
    for file in try allSwiftFiles() {
      let rel = file.path.replacingOccurrences(of: sourceRoot.path + "/", with: "")
      let text = try String(contentsOf: file, encoding: .utf8)
      XCTAssertFalse(text.contains(".buttonStyle(.bordered)"), "Legacy beveled button in \(rel)")
      XCTAssertFalse(text.contains(".buttonStyle(.borderedProminent)"), "Legacy beveled button in \(rel)")
      XCTAssertFalse(text.contains(".pickerStyle(.segmented)"), "Legacy segmented picker in \(rel)")
    }
  }
}
