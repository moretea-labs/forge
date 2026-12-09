import XCTest

@testable import ForgeNative

final class ForgeUnifiedShellTests: XCTestCase {
  func testUnifiedHubTabsFocusSettingsOnSystemAndKeepLibraryFirstClass() {
    XCTAssertEqual(
      ForgeSettingsHubTab.allCases,
      [.appearanceAndPreferences, .routingAndRuntime]
    )
    XCTAssertEqual(
      ForgeKnowledgeMode.allCases,
      [.memory, .assets]
    )
    XCTAssertEqual(
      ForgeProjectHubTab.allCases,
      [.overview, .board]
    )
    XCTAssertEqual(
      DetaillessActivityMode.allCases,
      [.live, .schedules]
    )
  }

  func testUnifiedShellRoutesAllWorkspaceAndLibraryHubsCleanly() throws {
    let testFile = URL(fileURLWithPath: #filePath)
    let packageRoot = testFile
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
    let shellSource = try String(
      contentsOf: packageRoot.appendingPathComponent("Sources/ForgeNative/ForgeClientShell.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(shellSource.contains("forge.unified.sidebar"))
    XCTAssertTrue(shellSource.contains(".forgeWorkspaceCanvas("))
    XCTAssertTrue(shellSource.contains("ForgeUnifiedProjectHubView"))
    XCTAssertTrue(shellSource.contains("ForgeUnifiedKnowledgeHubView"))
    XCTAssertTrue(shellSource.contains("ForgeUnifiedPluginsHubView"))
    XCTAssertTrue(shellSource.contains("ForgeUnifiedUsageHubView"))
    XCTAssertTrue(shellSource.contains("ForgeUnifiedSettingsHubView"))
    XCTAssertTrue(shellSource.contains("DetaillessActivityView"))
    XCTAssertTrue(shellSource.contains("DetaillessInboxView"))
  }
}
