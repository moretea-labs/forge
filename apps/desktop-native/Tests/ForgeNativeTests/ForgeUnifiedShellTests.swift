import XCTest

@testable import ForgeNative

final class ForgeUnifiedShellTests: XCTestCase {
  func testUnifiedHubTabsFocusSettingsOnSystemAndKeepLibraryFirstClass() {
    XCTAssertEqual(
      ForgeSettingsHubTab.allCases,
      [
        .appearanceAndPreferences,
        .routingAndModels,
        .computerAndPermissions,
        .credentials,
        .authorizations,
        .runtimeAndConnections,
      ]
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
      [.live, .workflows, .schedules]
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
    XCTAssertTrue(shellSource.contains("ForgeCommandPaletteOverlay"))
    XCTAssertTrue(shellSource.contains(".forgeOpenSettingsTab"))
    XCTAssertTrue(shellSource.contains(".forgeOpenActivityMode"))
  }

  func testCommandPaletteEngineCoversNavigationSettingsAndKeywordSearch() {
    let allItems = ForgeCommandPaletteEngine.buildItems(threads: [], projects: [], query: "")
    XCTAssertTrue(allItems.contains(where: { $0.action == .newThread }))
    XCTAssertTrue(allItems.contains(where: { $0.action == .openActivityMode(.workflows) }))
    XCTAssertTrue(allItems.contains(where: { $0.action == .openSettingsTab(.credentials) }))
    XCTAssertTrue(allItems.contains(where: { $0.action == .openSettingsTab(.authorizations) }))

    let workflowMatches = ForgeCommandPaletteEngine.buildItems(threads: [], projects: [], query: "小红书")
    XCTAssertTrue(workflowMatches.contains(where: { $0.action == .openActivityMode(.workflows) }))

    let vaultMatches = ForgeCommandPaletteEngine.buildItems(threads: [], projects: [], query: "凭据")
    XCTAssertTrue(vaultMatches.contains(where: { $0.action == .openSettingsTab(.credentials) }))

    let permissionMatches = ForgeCommandPaletteEngine.buildItems(threads: [], projects: [], query: "权限")
    XCTAssertTrue(permissionMatches.contains(where: { $0.action == .openSettingsTab(.computerAndPermissions) }))

    let securityMatches = ForgeCommandPaletteEngine.buildItems(threads: [], projects: [], query: "安全")
    XCTAssertTrue(securityMatches.contains(where: { $0.action == .runSecurityScan }))
    XCTAssertTrue(securityMatches.contains(where: { $0.action == .openSettingsTab(.authorizations) }))
  }
}
