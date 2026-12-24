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
}
