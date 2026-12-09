import XCTest
@testable import ForgeExtensionHost

final class ForgeExtensionHostTests: XCTestCase {
  func testCoordinatorTracksTier2PendingRestartAndFallback() {
    let coordinator = ForgeExtensionHostCoordinator()
    let entry = ForgeExtensionRegistryEntry(
      kind: .subsystem,
      id: "investment-tracker",
      title: "Investment Tracker",
      activeVersion: 2,
      enabled: true,
      tier: .tier2Restart,
      pendingRestart: true,
      updatedAt: "2026-12-10T00:00:00.000Z"
    )
    let subsystem = ForgeSubsystemManifest(
      id: "investment-tracker",
      version: 2,
      enabled: true,
      tier: .tier2Restart,
      title: "Investment Tracker",
      description: "Portfolio subsystem",
      ui: ForgeSubsystemUISpec(mode: .nativeBundle, entry: "main", nativeBundleId: "com.forge.invest"),
      updatedAt: "2026-12-10T00:00:00.000Z"
    )
    coordinator.applyCatalog(entries: [entry], components: [], subsystems: [subsystem])

    XCTAssertEqual(coordinator.pendingRestartIDs, ["investment-tracker"])
    XCTAssertThrowsError(try coordinator.resolveSubsystemForDisplay(id: "investment-tracker")) { error in
      XCTAssertEqual(error as? ForgeExtensionDispatchError, .pendingRestartRequired("investment-tracker"))
    }

    XCTAssertEqual(coordinator.recordRenderFailure(id: "mail-summary", failedVersion: 2), 1)
    XCTAssertEqual(coordinator.failedVersionFallbacks["mail-summary"], 1)
  }

  func testSandboxedWebPolicyBlocksFileAndHttpNavigations() {
    XCTAssertTrue(ForgeSandboxedWebPolicy.isAllowedNavigationURL(URL(string: "about:blank")))
    XCTAssertFalse(ForgeSandboxedWebPolicy.isAllowedNavigationURL(URL(string: "file:///etc/passwd")))
    XCTAssertFalse(ForgeSandboxedWebPolicy.isAllowedNavigationURL(URL(string: "https://example.com")))
    let html = ForgeSandboxedWebPolicy.wrapHTMLDocument(body: "<p>OK</p>", styleTokens: ["accent": "#6366f1"])
    XCTAssertTrue(html.contains("--forge-accent: #6366f1;"))
    XCTAssertTrue(html.contains("Content-Security-Policy"))
  }

  func testComponentPayloadParserHandlesValidAndInvalidInputs() {
    let parsed = ForgeComponentPayload.parse(#"{"componentId":"mail-summary-card","payload":{"count":12}}"#)
    XCTAssertEqual(parsed?.componentId, "mail-summary-card")
    XCTAssertEqual(parsed?.payloadJSON, #"{"count":12}"#)
    XCTAssertNil(ForgeComponentPayload.parse("not json"))
    XCTAssertNil(ForgeComponentPayload.parse(#"{"componentId":""}"#))
  }
}
