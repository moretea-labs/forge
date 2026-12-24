import XCTest

@testable import ForgeNative

final class BrowserDownloadErrorLocalizationTests: XCTestCase {
  func testFailureSubtitleFallsBackWhenErrorMissingOrWhitespace() {
    XCTAssertEqual(
      BrowserDownloadsPopoverContent.failureSubtitle(for: nil, language: .en),
      L10n.t("extension.renderer.downloadFailed", language: .en)
    )
    XCTAssertEqual(
      BrowserDownloadsPopoverContent.failureSubtitle(for: "   \n ", language: .zhHans),
      L10n.t("extension.renderer.downloadFailed", language: .zhHans)
    )
  }

  func testFailureSubtitleHidesRawUnmappedSystemErrorText() {
    let raw = "The operation couldn’t be completed. (NSURLErrorDomain error -1009.)"
    XCTAssertEqual(
      BrowserDownloadsPopoverContent.failureSubtitle(for: raw, language: .en),
      L10n.t("extension.renderer.downloadFailed", language: .en)
    )
    XCTAssertEqual(
      BrowserDownloadsPopoverContent.failureSubtitle(for: raw, language: .zhHans),
      L10n.t("extension.renderer.downloadFailed", language: .zhHans)
    )
  }

  func testFailureSubtitleLocalizesKnownBridgeErrorCode() {
    let raw = "FORGE_DESKTOP_TIMEOUT"
    let localized = BrowserDownloadsPopoverContent.failureSubtitle(for: raw, language: .zhHans)
    let expected = ForgeBridgeErrorLocalizer.contextualNotice(
      raw,
      fallbackKey: "extension.renderer.downloadFailed",
      language: .zhHans
    ).message
    XCTAssertEqual(localized, expected)
    XCTAssertFalse(localized.contains("FORGE_DESKTOP_TIMEOUT"))
  }
}
