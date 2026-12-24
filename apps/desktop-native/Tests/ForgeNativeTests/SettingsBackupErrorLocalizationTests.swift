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

  func testPresentablePreviewErrorsDekernelizesSocketCodesFoundationDomainsAndUnknownCodes() {
    let systemRawInputs = [
      "connect ECONNREFUSED 127.0.0.1:4318",
      "read ECONNRESET from local socket",
      "request failed (ETIMEDOUT)",
      "EADDRINUSE: address already in use :::4318",
      "EACCES: permission denied '/tmp/internal/backup.json'",
      "EPERM: operation not permitted",
      "Error Domain=NSCocoaErrorDomain Code=260 \"The file couldn't be opened.\"",
      "Error Domain=NSPOSIXErrorDomain Code=13 \"Permission denied\"",
      "NSURLErrorDomain error -1004",
      "write EPIPE broken pipe",
      "connect ENETUNREACH 192.0.2.1",
      "socket ECONNABORTED during verification",
      "resource temporarily unavailable (EWOULDBLOCK)",
      "bind EADDRNOTAVAIL 127.0.0.1:4318",
      "Error Domain=NSOSStatusErrorDomain Code=-50",
      "kCFErrorDomainCFNetwork error -1001",
      "WKErrorDomain error 102",
    ]
    let unknownBridgeCode = "Request failed (FORGE_DESKTOP_INTERNAL_FAKE_CODE_909)"

    let expectedEn = L10n.t("settings.backup.verificationFailed", language: .en)
    let expectedZh = L10n.t("settings.backup.verificationFailed", language: .zhHans)
    let genericEn = L10n.t("bridge.error.generic", language: .en)
    let genericZh = L10n.t("bridge.error.generic", language: .zhHans)

    XCTAssertEqual(
      SettingsBackupSection.presentablePreviewErrors(systemRawInputs, language: .en),
      [expectedEn]
    )
    XCTAssertEqual(
      SettingsBackupSection.presentablePreviewErrors(systemRawInputs, language: .zhHans),
      [expectedZh]
    )

    for raw in systemRawInputs {
      let en = SettingsBackupSection.presentablePreviewErrors([raw], language: .en)
      XCTAssertEqual(en, [expectedEn], "Expected fallback EN for: \(raw)")
      XCTAssertFalse(en.joined().contains("Error Domain="))
      XCTAssertFalse(en.joined().contains("ECONNREFUSED"))
      XCTAssertFalse(en.joined().contains("127.0.0.1"))

      let zh = SettingsBackupSection.presentablePreviewErrors([raw], language: .zhHans)
      XCTAssertEqual(zh, [expectedZh], "Expected fallback ZH for: \(raw)")
    }

    let unknownEn = SettingsBackupSection.presentablePreviewErrors([unknownBridgeCode], language: .en)
    XCTAssertEqual(unknownEn, [genericEn])
    XCTAssertFalse(unknownEn.joined().contains("FORGE_DESKTOP_INTERNAL_FAKE_CODE_909"))

    let unknownZh = SettingsBackupSection.presentablePreviewErrors([unknownBridgeCode], language: .zhHans)
    XCTAssertEqual(unknownZh, [genericZh])
    XCTAssertFalse(unknownZh.joined().contains("FORGE_DESKTOP_INTERNAL_FAKE_CODE_909"))
  }

  func testPresentablePreviewErrorsFallsBackOnUnmappedPlainStringWhilePresentableNoticePreservesWordBoundary() {
    let message = "PREPIPE check completed."
    XCTAssertEqual(
      SettingsBackupSection.presentablePreviewErrors([message], language: .en),
      [L10n.t("settings.backup.verificationFailed", language: .en)]
    )
    XCTAssertEqual(
      SettingsBackupSection.presentablePreviewErrors([message], language: .zhHans),
      [L10n.t("settings.backup.verificationFailed", language: .zhHans)]
    )
    XCTAssertEqual(
      ForgeBridgeErrorLocalizer.presentableNotice(message, language: .en).message,
      message
    )
  }
}
