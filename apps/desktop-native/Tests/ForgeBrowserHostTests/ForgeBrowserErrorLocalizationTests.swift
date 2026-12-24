import Foundation
import XCTest

@testable import ForgeBrowserHost

final class ForgeBrowserErrorLocalizationTests: XCTestCase {
  func testScriptFailedHidesRawSystemAndWebKitErrorDetails() {
    let raw = "WKErrorDomain error 4: TypeError: undefined is not an object"
    let description = ForgeBrowserError.scriptFailed(raw).errorDescription
    XCTAssertEqual(description, L10n.t("browser.error.scriptFailed"))
    XCTAssertFalse(description?.contains("WKErrorDomain") ?? true)
    XCTAssertFalse(description?.contains("TypeError") ?? true)
  }

  func testTabNotFoundHidesInternalTabIdentifier() {
    let internalTabId = "tab-internal-uuid-9f8e7d6c"
    let description = ForgeBrowserError.tabNotFound(internalTabId).errorDescription
    XCTAssertEqual(description, L10n.t("browser.error.tabNotFound"))
    XCTAssertFalse(description?.contains(internalTabId) ?? true)
  }

  func testInterpolatedBrowserErrorsMatchLocalizedTemplates() {
    let badURL = "file:///etc/passwd"
    XCTAssertEqual(
      ForgeBrowserError.invalidURL(badURL).errorDescription,
      L10n.t("browser.error.invalidURL", badURL)
    )

    let targetURL = "https://example.com/slow"
    XCTAssertEqual(
      ForgeBrowserError.navigationTimeout(targetURL).errorDescription,
      L10n.t("browser.error.navigationTimeout", targetURL)
    )

    let action = "custom_unsupported_op"
    XCTAssertEqual(
      ForgeBrowserError.unsupportedAction(action).errorDescription,
      L10n.t("browser.error.unsupportedAction", action)
    )
  }

  func testAllBrowserErrorKeysResolveInEnglishAndSimplifiedChinese() {
    let keys = [
      "browser.error.invalidURL",
      "browser.error.tabNotFound",
      "browser.error.scriptFailed",
      "browser.error.navigationTimeout",
      "browser.error.unsupportedAction",
    ]
    for key in keys {
      let en = L10n.t(key, language: .en, "sample")
      let zh = L10n.t(key, language: .zhHans, "sample")
      XCTAssertNotEqual(en, key, "Missing en localization for \(key)")
      XCTAssertNotEqual(zh, key, "Missing zh-Hans localization for \(key)")
      XCTAssertFalse(en.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
      XCTAssertFalse(zh.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
    }
  }

  func testScriptFailedAndTabNotFoundSuppressExtendedPosixAndAppleDomainTokens() {
    let rawTokens = [
      "EPIPE",
      "ENETUNREACH",
      "ECONNABORTED",
      "EWOULDBLOCK",
      "EADDRNOTAVAIL",
      "NSOSStatusErrorDomain",
      "kCFErrorDomainCFNetwork",
      "WKErrorDomain",
    ]

    for token in rawTokens {
      let raw = "Browser bridge failure (\(token)): internal socket detail"
      let scriptDescription = ForgeBrowserError.scriptFailed(raw).errorDescription
      XCTAssertEqual(scriptDescription, L10n.t("browser.error.scriptFailed"))
      XCTAssertFalse(scriptDescription?.contains(token) ?? true)

      let tabDescription = ForgeBrowserError.tabNotFound(raw).errorDescription
      XCTAssertEqual(tabDescription, L10n.t("browser.error.tabNotFound"))
      XCTAssertFalse(tabDescription?.contains(token) ?? true)
    }
  }

  func testInterpolatedBrowserErrorsPreserveShortPosixSubstringsInIdentifiers() {
    let safeTokens = [
      "PREPIPE",
      "MEIO",
      "MYEEXIST",
    ]

    for token in safeTokens {
      let url = "https://example.com/\(token)"
      XCTAssertEqual(
        ForgeBrowserError.invalidURL(url).errorDescription,
        L10n.t("browser.error.invalidURL", url)
      )
      XCTAssertEqual(
        ForgeBrowserError.navigationTimeout(url).errorDescription,
        L10n.t("browser.error.navigationTimeout", url)
      )
      XCTAssertEqual(
        ForgeBrowserError.unsupportedAction(token).errorDescription,
        L10n.t("browser.error.unsupportedAction", token)
      )
    }
  }
}
