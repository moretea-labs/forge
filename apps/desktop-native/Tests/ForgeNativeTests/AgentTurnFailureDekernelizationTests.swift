import XCTest

@testable import ForgeNative

final class AgentTurnFailureDekernelizationTests: XCTestCase {
  func testEmbeddedBridgeCodeIsLocalizedWithoutLeakingRawToken() {
    let wrapped = "Turn transport failed (FORGE_DESKTOP_TIMEOUT)"

    let en = NativeWorkspace.agentTurnFailure(wrapped, language: .en)
    XCTAssertTrue(en.effectReviewRequired)
    XCTAssertFalse(en.message.contains("FORGE_DESKTOP_TIMEOUT"))
    XCTAssertEqual(
      en.message,
      ForgeBridgeErrorLocalizer.presentableNotice(wrapped, language: .en).message
    )

    let zh = NativeWorkspace.agentTurnFailure(wrapped, language: .zhHans)
    XCTAssertTrue(zh.effectReviewRequired)
    XCTAssertFalse(zh.message.contains("FORGE_DESKTOP_TIMEOUT"))
    XCTAssertEqual(
      zh.message,
      ForgeBridgeErrorLocalizer.presentableNotice(wrapped, language: .zhHans).message
    )
  }

  func testUnknownEmbeddedBridgeCodeFallsBackToGenericCopy() {
    let wrapped = "Wrapper error: FORGE_DESKTOP_INTERNAL_SYNTHETIC_999"

    let en = NativeWorkspace.agentTurnFailure(wrapped, language: .en)
    XCTAssertTrue(en.effectReviewRequired)
    XCTAssertFalse(en.message.contains("FORGE_DESKTOP_INTERNAL_SYNTHETIC_999"))
    XCTAssertEqual(en.message, L10n.t("bridge.error.generic", language: .en))

    let zh = NativeWorkspace.agentTurnFailure(wrapped, language: .zhHans)
    XCTAssertTrue(zh.effectReviewRequired)
    XCTAssertFalse(zh.message.contains("FORGE_DESKTOP_INTERNAL_SYNTHETIC_999"))
    XCTAssertEqual(zh.message, L10n.t("bridge.error.generic", language: .zhHans))
  }

  func testPlainCustomProviderErrorIsPreserved() {
    let result = NativeWorkspace.agentTurnFailure("CUSTOM_PROVIDER_ERROR", language: .en)
    XCTAssertEqual(result.message, "CUSTOM_PROVIDER_ERROR")
    XCTAssertTrue(result.effectReviewRequired)
  }
}
