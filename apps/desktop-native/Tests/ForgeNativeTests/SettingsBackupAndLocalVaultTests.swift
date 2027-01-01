import XCTest
@testable import ForgeNative

final class SettingsBackupAndLocalVaultTests: XCTestCase {
  func testResolveSelectedBackupDomainsPreservesExplicitEmptySelectionAfterInit() {
    let supported: Set<String> = ["settings", "extensions", "knowledge"]

    let initial = SettingsBackupSection.resolveSelectedBackupDomains(
      current: [],
      supported: supported,
      hasInitialized: false
    )
    XCTAssertEqual(initial.selection, supported)
    XCTAssertTrue(initial.hasInitialized)

    let afterUserCleared = SettingsBackupSection.resolveSelectedBackupDomains(
      current: [],
      supported: supported,
      hasInitialized: initial.hasInitialized
    )
    XCTAssertTrue(afterUserCleared.selection.isEmpty)
    XCTAssertTrue(afterUserCleared.hasInitialized)

    let intersected = SettingsBackupSection.resolveSelectedBackupDomains(
      current: ["settings", "removed_domain"],
      supported: supported,
      hasInitialized: true
    )
    XCTAssertEqual(intersected.selection, ["settings"])
  }

  func testRequiresOverwriteConfirmationOnlyWhenOverwriteCountPositive() {
    XCTAssertFalse(SettingsBackupSection.requiresOverwriteConfirmation(overwriteCounts: []))
    XCTAssertFalse(SettingsBackupSection.requiresOverwriteConfirmation(overwriteCounts: [0, 0]))
    XCTAssertTrue(SettingsBackupSection.requiresOverwriteConfirmation(overwriteCounts: [0, 2]))
  }

  @MainActor
  func testLocalVaultLoadingRefCountStaysTrueUntilAllRequestsFinish() {
    let store = SettingsWorkspaceStore()
    XCTAssertFalse(store.localVaultLoading)

    store.beginLocalVaultRequest()
    store.beginLocalVaultRequest()
    XCTAssertTrue(store.localVaultLoading)

    store.endLocalVaultRequest()
    XCTAssertTrue(store.localVaultLoading)

    store.endLocalVaultRequest()
    XCTAssertFalse(store.localVaultLoading)

    store.endLocalVaultRequest()
    XCTAssertFalse(store.localVaultLoading)
  }

  func testApplyGlobalBackupRestoreRefreshesSettingsPageAndRelatedStores() throws {
    let sourceURL = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent("Sources/ForgeNative/UI/SettingsBackupSection.swift")
    let source = try String(contentsOf: sourceURL, encoding: .utf8)
    XCTAssertTrue(source.contains("await model.loadSettingsPage()"))
    XCTAssertTrue(source.contains("await model.refreshExtensionCatalog()"))
    XCTAssertTrue(source.contains("await model.loadLocalVaultState()"))
    XCTAssertTrue(source.contains("await model.loadBrokeredCredentials()"))
    XCTAssertTrue(source.contains("await model.refreshProjects()"))
    XCTAssertTrue(source.contains("await loadBackupSnapshot()"))
  }
}
