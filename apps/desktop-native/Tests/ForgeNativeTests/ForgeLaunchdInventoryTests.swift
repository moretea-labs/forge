import Foundation
import XCTest

@testable import ForgeNative

final class ForgeLaunchdInventoryTests: XCTestCase {
  func testClassifyMatchesServiceInventoryOwnershipBoundary() {
    XCTAssertEqual(
      ForgeLaunchdInventory.classify(label: "com.moretea.forge.runtime.0eb21203824c").owner,
      .forgeCore
    )
    XCTAssertEqual(
      ForgeLaunchdInventory.classify(label: "com.moretea.forge.runtime.0eb21203824c").inventoryState,
      .current
    )
    XCTAssertEqual(
      ForgeLaunchdInventory.classify(label: "com.moretea.forge.mcp-gateway.0eb21203824c").inventoryState,
      .current
    )
    XCTAssertEqual(
      ForgeLaunchdInventory.classify(label: "com.moretea.forge-recovery").inventoryState,
      .current
    )
    XCTAssertEqual(
      ForgeLaunchdInventory.classify(label: "com.moretea.forge-bootstrap-supervisor").inventoryState,
      .retired
    )
    XCTAssertEqual(
      ForgeLaunchdInventory.classify(label: "com.moretea.forge.desktop-operator").owner,
      .provider
    )
    XCTAssertEqual(
      ForgeLaunchdInventory.classify(label: "com.moretea.forge.desktop-operator").inventoryState,
      .providerOwned
    )
    XCTAssertEqual(
      ForgeLaunchdInventory.classify(label: "com.moretea.forge.dispatch-server").owner,
      .external
    )
    XCTAssertEqual(
      ForgeLaunchdInventory.classify(label: "com.moretea.forge.dispatch-server").inventoryState,
      .auxiliary
    )
  }

  func testIsRelevantActivePlistExcludesBackupsAndUnrelatedAgents() {
    XCTAssertTrue(ForgeLaunchdInventory.isRelevantActivePlist("com.moretea.forge.runtime.abc.plist"))
    XCTAssertTrue(ForgeLaunchdInventory.isRelevantActivePlist("com.greyson.Forge-Helper.plist"))
    XCTAssertFalse(ForgeLaunchdInventory.isRelevantActivePlist("com.moretea.forge.runtime.abc.plist.bak-123"))
    XCTAssertFalse(ForgeLaunchdInventory.isRelevantActivePlist("com.moretea.forge-unified-supervisor.plist.disabled-20261126"))
    XCTAssertFalse(ForgeLaunchdInventory.isRelevantActivePlist("com.apple.spotlight.plist"))
  }

  func testParseLaunchctlListParsesRunningIdleAndFailedRows() {
    let stdout = """
    PID\tStatus\tLabel
    1234\t0\tcom.moretea.forge.runtime.0eb21203824c
    -\t0\tcom.moretea.forge.sync-main
    -\t78\tcom.moretea.forge.dispatch-guard
    malformed-line
    """
    let parsed = ForgeLaunchdInventory.parseLaunchctlList(stdout)
    XCTAssertEqual(parsed["com.moretea.forge.runtime.0eb21203824c"]?.pid, 1234)
    XCTAssertEqual(parsed["com.moretea.forge.runtime.0eb21203824c"]?.lastExitStatus, 0)
    XCTAssertNil(parsed["com.moretea.forge.sync-main"]?.pid)
    XCTAssertEqual(parsed["com.moretea.forge.sync-main"]?.lastExitStatus, 0)
    XCTAssertNil(parsed["com.moretea.forge.dispatch-guard"]?.pid)
    XCTAssertEqual(parsed["com.moretea.forge.dispatch-guard"]?.lastExitStatus, 78)
    XCTAssertNil(parsed["malformed-line"])
  }

  func testLoadSnapshotFreshStaleAndUnknownStates() throws {
    let fm = FileManager.default
    let tempDir = fm.temporaryDirectory.appendingPathComponent("forge-launchd-inv-\(UUID().uuidString)")
    try fm.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? fm.removeItem(at: tempDir) }

    for file in [
      "com.moretea.forge.runtime.0eb21203824c.plist",
      "com.moretea.forge.desktop-operator.plist",
      "com.moretea.forge.sync-main.plist",
      "com.moretea.forge.runtime.old.plist.disabled-20261101",
      "com.unrelated.app.plist",
    ] {
      try Data().write(to: tempDir.appendingPathComponent(file))
    }

    let fresh = ForgeLaunchdInventory.loadSnapshot(
      launchAgentsDir: tempDir,
      launchctlRunner: {
        (0, "PID\tStatus\tLabel\n4321\t0\tcom.moretea.forge.runtime.0eb21203824c\n-\t1\tcom.moretea.forge.sync-main\n", "")
      },
      now: "2027-01-01T00:00:00Z"
    )
    XCTAssertEqual(fresh.status, .fresh)
    XCTAssertEqual(fresh.observedAt, "2027-01-01T00:00:00Z")
    XCTAssertEqual(fresh.services.count, 3)
    XCTAssertEqual(fresh.services.map(\.label), [
      "com.moretea.forge.runtime.0eb21203824c",
      "com.moretea.forge.desktop-operator",
      "com.moretea.forge.sync-main",
    ])
    XCTAssertEqual(fresh.services[0].runtimeState, .running(pid: 4321))
    XCTAssertEqual(fresh.services[1].runtimeState, .idle)
    XCTAssertEqual(fresh.services[2].runtimeState, .loaded(lastExitStatus: 1))

    let stale = ForgeLaunchdInventory.loadSnapshot(
      launchAgentsDir: tempDir,
      launchctlRunner: {
        (1, "", "permission denied token=secret12345")
      },
      now: "2027-01-01T00:01:00Z"
    )
    XCTAssertEqual(stale.status, .stale)
    XCTAssertTrue(stale.services.allSatisfy { $0.runtimeState == .unknown })
    XCTAssertFalse(stale.diagnosticDetail?.contains("secret12345") ?? false)
    XCTAssertTrue(stale.diagnosticDetail?.contains("REDACTED") ?? false)

    let missingDir = tempDir.appendingPathComponent("does-not-exist")
    let unknown = ForgeLaunchdInventory.loadSnapshot(
      launchAgentsDir: missingDir,
      launchctlRunner: { (0, "", "") },
      now: "2027-01-01T00:02:00Z"
    )
    XCTAssertEqual(unknown.status, .unknown)
    XCTAssertTrue(unknown.services.isEmpty)
    XCTAssertNotNil(unknown.diagnosticDetail)
  }
}
