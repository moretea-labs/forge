import ForgeBrowserHost
import XCTest

@testable import ForgeNative

final class BrowserSplitDrawerSlotErrorTests: XCTestCase {
  func testLocalizedNavigationErrorFormatsKnownBridgeCodeWithoutRawToken() {
    let error = NSError(
      domain: "ForgeBrowserHostTest",
      code: 1,
      userInfo: [NSLocalizedDescriptionKey: "FORGE_DESKTOP_TIMEOUT"]
    )
    let zh = BrowserSplitDrawerSlot.localizedNavigationError(error, language: .zhHans)
    let expected = ForgeBridgeErrorLocalizer.presentableNotice(
      "FORGE_DESKTOP_TIMEOUT",
      language: .zhHans
    ).message
    XCTAssertEqual(zh, expected)
    XCTAssertFalse(zh.contains("FORGE_DESKTOP_TIMEOUT"))
  }

  func testLocalizedNavigationErrorHidesRawInternalFoundationError() {
    let error = NSError(
      domain: "NSURLErrorDomain",
      code: -1009,
      userInfo: [NSLocalizedDescriptionKey: "NSURLErrorDomain error -1009"]
    )
    let en = BrowserSplitDrawerSlot.localizedNavigationError(error, language: .en)
    XCTAssertEqual(en, L10n.t("bridge.error.generic", language: .en))
    XCTAssertFalse(en.contains("NSURLErrorDomain"))

    let zh = BrowserSplitDrawerSlot.localizedNavigationError(error, language: .zhHans)
    XCTAssertEqual(zh, L10n.t("bridge.error.generic", language: .zhHans))
    XCTAssertFalse(zh.contains("NSURLErrorDomain"))
  }

  func testLocalizedNavigationErrorPreservesInvalidURLMessage() {
    let error = ForgeBrowserError.invalidURL("http://[bad")
    let message = BrowserSplitDrawerSlot.localizedNavigationError(error, language: .en)
    let expected = ForgeBridgeErrorLocalizer.presentableNotice(
      error.localizedDescription,
      language: .en
    ).message
    XCTAssertEqual(message, expected)
    XCTAssertFalse(message.isEmpty)
  }

  @MainActor
  func testWindowRouterPendingBrowserErrorNoticeCanBeSetAndCleared() {
    let router = ForgeWindowRouter()
    XCTAssertNil(router.pendingBrowserErrorNotice)
    router.pendingBrowserErrorNotice = "Navigation failed"
    XCTAssertEqual(router.pendingBrowserErrorNotice, "Navigation failed")
    router.pendingBrowserErrorNotice = nil
    XCTAssertNil(router.pendingBrowserErrorNotice)
  }
}
