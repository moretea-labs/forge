import ForgeLocalization
import XCTest

final class NativeApiErrorLocalizerTests: XCTestCase {
  func testStreamCodesLocalizeWithoutLeakingRawCode() {
    let codes = [
      "FORGE_NATIVE_API_TIMEOUT",
      "FORGE_NATIVE_API_LINE_TOO_LONG",
      "FORGE_NATIVE_API_READ_FAILED",
    ]
    for code in codes {
      let en = ForgeBridgeErrorLocalizer.presentableNotice(code, language: .en)
      let zh = ForgeBridgeErrorLocalizer.presentableNotice(code, language: .zhHans)
      XCTAssertFalse(en.message.contains("FORGE_NATIVE_API_"), "en leaked \(code): \(en.message)")
      XCTAssertFalse(zh.message.contains("FORGE_NATIVE_API_"), "zh leaked \(code): \(zh.message)")
      XCTAssertEqual(en.message, L10n.t("bridge.error.category.apiStream", language: .en))
      XCTAssertEqual(zh.message, L10n.t("bridge.error.category.apiStream", language: .zhHans))
      XCTAssertEqual(en.diagnosticDetail, code)
      XCTAssertEqual(zh.diagnosticDetail, code)
    }
  }

  func testProfileAndValidationCodesLocalizeWithoutLeakingRawCode() {
    let codes = [
      "FORGE_NATIVE_API_PROVIDER_INVALID",
      "FORGE_NATIVE_API_EFFECTS_INVALID",
      "FORGE_NATIVE_API_MESSAGES_REQUIRED",
      "FORGE_NATIVE_API_REQUEST_INVALID",
      "FORGE_NATIVE_API_REQUEST_TOO_LARGE",
      "FORGE_NATIVE_API_INVALID_ARGUMENTS",
      "FORGE_NATIVE_API_JSON_INVALID",
    ]
    for code in codes {
      let en = ForgeBridgeErrorLocalizer.presentableNotice(code, language: .en)
      let zh = ForgeBridgeErrorLocalizer.presentableNotice(code, language: .zhHans)
      XCTAssertFalse(en.message.contains("FORGE_NATIVE_API_"), "en leaked \(code): \(en.message)")
      XCTAssertFalse(zh.message.contains("FORGE_NATIVE_API_"), "zh leaked \(code): \(zh.message)")
      XCTAssertEqual(en.message, L10n.t("bridge.error.category.apiProfile", language: .en))
      XCTAssertEqual(zh.message, L10n.t("bridge.error.category.apiProfile", language: .zhHans))
      XCTAssertEqual(en.diagnosticDetail, code)
      XCTAssertEqual(zh.diagnosticDetail, code)
    }
  }

  func testGenericAndFutureNativeApiCodesFallbackSafely() {
    for code in ["FORGE_NATIVE_API_ERROR", "FORGE_NATIVE_API_FUTURE_UNMAPPED"] {
      let en = ForgeBridgeErrorLocalizer.presentableNotice(code, language: .en)
      XCTAssertFalse(en.message.contains("FORGE_NATIVE_API_"))
      XCTAssertEqual(en.message, L10n.t("bridge.error.generic", language: .en))
      XCTAssertEqual(en.diagnosticDetail, code)
    }
  }

  func testEmbeddedNativeApiCodeIsExtractedIntoDiagnostics() {
    let wrapped = "Bridge call failed (FORGE_NATIVE_API_TIMEOUT: deadline exceeded)"
    let notice = ForgeBridgeErrorLocalizer.presentableNotice(wrapped, language: .en)
    XCTAssertFalse(notice.message.contains("FORGE_NATIVE_API_"))
    XCTAssertEqual(notice.message, L10n.t("bridge.error.category.apiStream", language: .en))
    XCTAssertEqual(notice.diagnosticDetail, wrapped)
  }

  func testContextualNoticePrefersLocalizedNativeApiMessageOverFallback() {
    let notice = ForgeBridgeErrorLocalizer.contextualNotice(
      "FORGE_NATIVE_API_PROVIDER_INVALID",
      fallbackKey: "bridge.error.generic",
      language: .en
    )
    XCTAssertEqual(notice.message, L10n.t("bridge.error.category.apiProfile", language: .en))
    XCTAssertEqual(notice.diagnosticDetail, "FORGE_NATIVE_API_PROVIDER_INVALID")
  }

  func testExtendedSystemTokensDekernelizeAndRespectWordBoundary() {
    let genericEn = L10n.t("bridge.error.generic", language: .en)
    let genericZh = L10n.t("bridge.error.generic", language: .zhHans)
    for raw in [
      "write EPIPE broken pipe",
      "connect ENETUNREACH 192.0.2.1",
      "socket ECONNABORTED during stream",
      "resource temporarily unavailable (EWOULDBLOCK)",
      "bind EADDRNOTAVAIL 127.0.0.1:4318",
      "Error Domain=NSOSStatusErrorDomain Code=-50",
      "kCFErrorDomainCFNetwork error -1001",
      "WKErrorDomain error 102",
    ] {
      let en = ForgeBridgeErrorLocalizer.presentableNotice(raw, language: .en)
      let zh = ForgeBridgeErrorLocalizer.presentableNotice(raw, language: .zhHans)
      XCTAssertEqual(en.message, genericEn, "en leaked \(raw): \(en.message)")
      XCTAssertEqual(en.diagnosticDetail, raw)
      XCTAssertEqual(zh.message, genericZh, "zh leaked \(raw): \(zh.message)")
      XCTAssertEqual(zh.diagnosticDetail, raw)
    }

    let boundary = "PREPIPE check completed."
    let contextualEn = ForgeBridgeErrorLocalizer.contextualNotice(
      boundary,
      fallbackKey: "bridge.error.generic",
      language: .en
    )
    let contextualZh = ForgeBridgeErrorLocalizer.contextualNotice(
      boundary,
      fallbackKey: "bridge.error.generic",
      language: .zhHans
    )
    XCTAssertEqual(contextualEn.message, genericEn)
    XCTAssertEqual(contextualEn.diagnosticDetail, boundary)
    XCTAssertEqual(contextualZh.message, genericZh)
    XCTAssertEqual(contextualZh.diagnosticDetail, boundary)

    let presentable = ForgeBridgeErrorLocalizer.presentableNotice(boundary, language: .en)
    XCTAssertEqual(presentable.message, boundary)
    XCTAssertNil(presentable.diagnosticDetail)
  }
}
