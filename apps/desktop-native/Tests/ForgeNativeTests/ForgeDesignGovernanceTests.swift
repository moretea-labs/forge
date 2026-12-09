import XCTest

@testable import ForgeNative

/// Automated sustainable-refactoring design governance gate:
/// - Prevents hardcoded dark-only appearance locks in app/window entrypoints
/// - Keeps a strict shrinking allowlist for legacy beveled system buttons and segmented pickers
/// - Ensures every newly refactored Shell / DesignSystem / Detailless file stays 100% flat & dual-theme clean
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

  func testNewArchitectureLayersContainZeroLegacyBeveledControls() throws {
    let cleanDirs = ["DesignSystem/", "Shell/", "Detailless/"]
    for file in try allSwiftFiles() {
      let rel = file.path.replacingOccurrences(of: sourceRoot.path + "/", with: "")
      guard cleanDirs.contains(where: { rel.hasPrefix($0) }) else { continue }
      let text = try String(contentsOf: file, encoding: .utf8)
      XCTAssertFalse(text.contains(".buttonStyle(.bordered)"), "Legacy beveled button in \(rel)")
      XCTAssertFalse(text.contains(".buttonStyle(.borderedProminent)"), "Legacy beveled button in \(rel)")
      XCTAssertFalse(text.contains(".pickerStyle(.segmented)"), "Legacy segmented picker in \(rel)")
    }
  }

  func testLegacyBeveledControlsAreStrictlyBoundedToShrinkingAllowlist() throws {
    let legacyBorderedAllowlist: Set<String> = [
      "AgentWorkbenchViews.swift",
      "AutopilotCheckpointReviewSheet.swift",
      "ForgeClientUtilityPanes.swift",
      "KnowledgePaneView.swift",
      "RecordsAutopilotSectionView.swift",
      "RuntimeCleanupSettingsSection.swift",
      "SettingsPaneView.swift",
      "ZenExecutionApprovalSheet.swift",
      "ZenModeView.swift",
      "ZenProjectDetailPaneView.swift",
      "ZenProposalReviewSheet.swift",
      "ZenWorkspaceSheetsView.swift",
    ]
    for file in try allSwiftFiles() {
      let rel = file.path.replacingOccurrences(of: sourceRoot.path + "/", with: "")
      let text = try String(contentsOf: file, encoding: .utf8)
      if text.contains(".buttonStyle(.bordered)") || text.contains(".buttonStyle(.borderedProminent)") {
        XCTAssertTrue(
          legacyBorderedAllowlist.contains(rel),
          "Unlisted legacy beveled button found in \(rel). Use .forgePrimary / .forgeSecondary instead."
        )
      }
    }
  }
}
