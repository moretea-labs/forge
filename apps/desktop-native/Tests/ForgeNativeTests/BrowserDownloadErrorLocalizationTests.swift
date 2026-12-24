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

  func testFailureSubtitleDekernelizesSocketPosixFoundationAndWrappedUnknownCodes() {
    let enFallback = L10n.t("extension.renderer.downloadFailed", language: .en)
    let zhFallback = L10n.t("extension.renderer.downloadFailed", language: .zhHans)

    for raw in [
      "connect ECONNREFUSED 127.0.0.1:4318",
      "read ECONNRESET from local socket",
      "request failed (ETIMEDOUT)",
      "EADDRINUSE: address already in use :::4318",
      "ENOENT: no such file or directory, open '/tmp/internal/download.bin'",
      "EACCES: permission denied '/tmp/internal/download.bin'",
      "EPERM: operation not permitted",
      "Error Domain=NSCocoaErrorDomain Code=260 \"The file couldn't be opened.\"",
      "Error Domain=NSPOSIXErrorDomain Code=13 \"Permission denied\"",
      "NSURLErrorDomain error -1004",
      "write EPIPE broken pipe",
      "connect ENETUNREACH 192.0.2.1",
      "socket ECONNABORTED during download",
      "resource temporarily unavailable (EWOULDBLOCK)",
      "bind EADDRNOTAVAIL 127.0.0.1:4318",
      "Error Domain=NSOSStatusErrorDomain Code=-50",
      "kCFErrorDomainCFNetwork error -1001",
      "WKErrorDomain error 102",
    ] {
      let en = BrowserDownloadsPopoverContent.failureSubtitle(for: raw, language: .en)
      XCTAssertEqual(en, enFallback, "Expected EN fallback for: \(raw)")
      XCTAssertFalse(en.contains("Error Domain="))
      XCTAssertFalse(en.contains("ECONNREFUSED"))
      XCTAssertFalse(en.contains("127.0.0.1"))
      XCTAssertFalse(en.contains("download.bin"))

      let zh = BrowserDownloadsPopoverContent.failureSubtitle(for: raw, language: .zhHans)
      XCTAssertEqual(zh, zhFallback, "Expected ZH fallback for: \(raw)")
    }

    let wrappedUnknownEn = BrowserDownloadsPopoverContent.failureSubtitle(
      for: "Download failed (FORGE_DESKTOP_INTERNAL_FAKE_CODE_909)",
      language: .en
    )
    XCTAssertEqual(wrappedUnknownEn, L10n.t("bridge.error.generic", language: .en))
    XCTAssertFalse(wrappedUnknownEn.contains("FORGE_DESKTOP_INTERNAL_FAKE_CODE_909"))

    let wrappedUnknownZh = BrowserDownloadsPopoverContent.failureSubtitle(
      for: "下载失败（FORGE_DESKTOP_INTERNAL_FAKE_CODE_909）",
      language: .zhHans
    )
    XCTAssertEqual(wrappedUnknownZh, L10n.t("bridge.error.generic", language: .zhHans))
    XCTAssertFalse(wrappedUnknownZh.contains("FORGE_DESKTOP_INTERNAL_FAKE_CODE_909"))
  }

  func testFailureSubtitleHidesUnmappedPlainStringWhilePresentableNoticePreservesWordBoundary() {
    let message = "PREPIPE check completed."
    XCTAssertEqual(
      BrowserDownloadsPopoverContent.failureSubtitle(for: message, language: .en),
      L10n.t("extension.renderer.downloadFailed", language: .en)
    )
    XCTAssertEqual(
      BrowserDownloadsPopoverContent.failureSubtitle(for: message, language: .zhHans),
      L10n.t("extension.renderer.downloadFailed", language: .zhHans)
    )
    XCTAssertEqual(
      ForgeBridgeErrorLocalizer.presentableNotice(message, language: .en).message,
      message
    )
  }
}
