import XCTest

@testable import ForgeNative

final class SettingsRuntimeErrorLocalizationTests: XCTestCase {
  func testCleanupErrorMessageMapsToolNotFoundToUnavailableCopy() {
    let raw = "TOOL_NOT_FOUND: runtime_cleanup_preview"
    XCTAssertEqual(
      SettingsRuntimeSection.cleanupErrorMessage(
        for: raw,
        unavailableKey: "settings.runtime.cleanupScanUnavailable",
        failedTemplateKey: "historyCleanup.scanFailed",
        language: .en
      ),
      L10n.t("settings.runtime.cleanupScanUnavailable", language: .en)
    )
    XCTAssertEqual(
      SettingsRuntimeSection.cleanupErrorMessage(
        for: raw,
        unavailableKey: "settings.runtime.cleanupExecuteUnavailable",
        failedTemplateKey: "settings.runtime.cleanupFailed",
        language: .zhHans
      ),
      L10n.t("settings.runtime.cleanupExecuteUnavailable", language: .zhHans)
    )
  }

  func testCleanupErrorMessageHidesRawUnmappedSystemErrors() {
    let raw = "ENOENT: no such file or directory, open '/tmp/internal/cleanup.json'"
    let expectedReason = L10n.t("bridge.error.generic", language: .en)
    let enMessage = SettingsRuntimeSection.cleanupErrorMessage(
      for: raw,
      unavailableKey: "settings.runtime.cleanupScanUnavailable",
      failedTemplateKey: "historyCleanup.scanFailed",
      language: .en
    )
    XCTAssertEqual(enMessage, L10n.t("historyCleanup.scanFailed", language: .en, expectedReason))
    XCTAssertFalse(enMessage.contains("ENOENT"))
    XCTAssertFalse(enMessage.contains("/tmp/internal/cleanup.json"))

    let zhReason = L10n.t("bridge.error.generic", language: .zhHans)
    let zhMessage = SettingsRuntimeSection.cleanupErrorMessage(
      for: raw,
      unavailableKey: "settings.runtime.cleanupExecuteUnavailable",
      failedTemplateKey: "settings.runtime.cleanupFailed",
      language: .zhHans
    )
    XCTAssertEqual(zhMessage, L10n.t("settings.runtime.cleanupFailed", language: .zhHans, zhReason))
    XCTAssertFalse(zhMessage.contains("ENOENT"))
  }

  func testCleanupErrorMessageLocalizesKnownBridgeErrorCodeWithoutRawToken() {
    let raw = "FORGE_DESKTOP_TIMEOUT"
    let expectedReason = ForgeBridgeErrorLocalizer.contextualNotice(
      raw,
      fallbackKey: "bridge.error.generic",
      language: .zhHans
    ).message
    let message = SettingsRuntimeSection.cleanupErrorMessage(
      for: raw,
      unavailableKey: "settings.runtime.cleanupScanUnavailable",
      failedTemplateKey: "historyCleanup.scanFailed",
      language: .zhHans
    )
    XCTAssertEqual(message, L10n.t("historyCleanup.scanFailed", language: .zhHans, expectedReason))
    XCTAssertFalse(message.contains("FORGE_DESKTOP_TIMEOUT"))
  }
}
