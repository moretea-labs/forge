import XCTest

@testable import ForgeNative

final class SettingsBackupErrorLocalizationTests: XCTestCase {
  func testPresentablePreviewErrorsDropsWhitespaceEntries() {
    XCTAssertEqual(
      SettingsBackupSection.presentablePreviewErrors([], language: .en),
      []
    )
    XCTAssertEqual(
      SettingsBackupSection.presentablePreviewErrors(["   ", "\n\t"], language: .zhHans),
      []
    )
  }

  func testPresentablePreviewErrorsHidesRawSystemErrorsAndDeduplicates() {
    let rawA = "ENOENT: no such file or directory, open '/tmp/secret/manifest.json'"
    let rawB = "The operation couldn’t be completed. (NSURLErrorDomain error -1009.)"

    XCTAssertEqual(
      SettingsBackupSection.presentablePreviewErrors([rawA, rawB], language: .en),
      [L10n.t("settings.backup.verificationFailed", language: .en)]
    )
    XCTAssertEqual(
      SettingsBackupSection.presentablePreviewErrors([rawA, rawB], language: .zhHans),
      [L10n.t("settings.backup.verificationFailed", language: .zhHans)]
    )
  }

  func testPresentablePreviewErrorsLocalizesKnownBridgeCodeWithoutRawToken() {
    let raw = "FORGE_DESKTOP_TIMEOUT"
    let result = SettingsBackupSection.presentablePreviewErrors([raw], language: .zhHans)
    let expected = ForgeBridgeErrorLocalizer.contextualNotice(
      raw,
      fallbackKey: "settings.backup.verificationFailed",
      language: .zhHans
    ).message
    XCTAssertEqual(result, [expected])
    XCTAssertFalse(expected.contains("FORGE_DESKTOP_TIMEOUT"))
  }
}
