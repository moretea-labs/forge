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
}
