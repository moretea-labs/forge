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

    let safeWord = NativeWorkspace.agentTurnFailure("PREPIPE check completed.", language: .en)
    XCTAssertEqual(safeWord.message, "PREPIPE check completed.")
    XCTAssertTrue(safeWord.effectReviewRequired)
  }

  func testPosixSocketAndPathErrorsFallBackToGenericCopy() {
    let genericEn = L10n.t("bridge.error.generic", language: .en)
    let genericZh = L10n.t("bridge.error.generic", language: .zhHans)

    for raw in [
      "ENOENT: no such file or directory, open '/tmp/internal/session.json'",
      "connect ECONNREFUSED 127.0.0.1:4318",
      "read ECONNRESET from local socket",
      "request failed (ETIMEDOUT)",
      "EADDRINUSE: address already in use :::4318",
      "EACCES: permission denied '/tmp/internal/session.json'",
      "EPERM: operation not permitted",
    ] {
      let en = NativeWorkspace.agentTurnFailure(raw, language: .en)
      XCTAssertEqual(en.message, genericEn, "Expected generic EN for: \(raw)")
      XCTAssertTrue(en.effectReviewRequired)
      XCTAssertFalse(en.message.contains("/tmp/internal/session.json"))
      XCTAssertFalse(en.message.contains("127.0.0.1"))
      XCTAssertFalse(en.message.contains("ENOENT"))
      XCTAssertFalse(en.message.contains("ECONNREFUSED"))

      let zh = NativeWorkspace.agentTurnFailure(raw, language: .zhHans)
      XCTAssertEqual(zh.message, genericZh, "Expected generic ZH for: \(raw)")
      XCTAssertTrue(zh.effectReviewRequired)
    }
  }

  func testFoundationDomainsAndBlankInputFallBackToGenericCopy() {
    let genericEn = L10n.t("bridge.error.generic", language: .en)
    let genericZh = L10n.t("bridge.error.generic", language: .zhHans)

    for raw in [
      "Error Domain=NSCocoaErrorDomain Code=260 \"The file couldn't be opened.\"",
      "Error Domain=NSPOSIXErrorDomain Code=13 \"Permission denied\"",
      "NSURLErrorDomain error -1004",
      "NSOSStatusErrorDomain Code=-50",
      "kCFErrorDomainCFNetwork Code=-1009",
      "WKErrorDomain error 4: TypeError: undefined is not an object",
      "EPIPE: broken pipe",
      "ENETUNREACH: network is unreachable",
      "ECONNABORTED: software caused connection abort",
      "EWOULDBLOCK: operation would block",
      "EADDRNOTAVAIL: can't assign requested address",
      "   \n\t  ",
    ] {
      let en = NativeWorkspace.agentTurnFailure(raw, language: .en)
      XCTAssertEqual(en.message, genericEn, "Expected generic EN for: \(raw)")
      XCTAssertTrue(en.effectReviewRequired)
      XCTAssertFalse(en.message.contains("Error Domain="))
      XCTAssertFalse(en.message.contains("NSURLErrorDomain"))

      let zh = NativeWorkspace.agentTurnFailure(raw, language: .zhHans)
      XCTAssertEqual(zh.message, genericZh, "Expected generic ZH for: \(raw)")
      XCTAssertTrue(zh.effectReviewRequired)
    }
  }

  func testCodexPrefixedErrorsDekernelizePosixAndFoundationPayloads() {
    let genericEn = L10n.t("bridge.error.generic", language: .en)
    let genericZh = L10n.t("bridge.error.generic", language: .zhHans)

    for payload in [
      "connect ECONNREFUSED 127.0.0.1:4318",
      "Error Domain=NSURLErrorDomain Code=-1009",
      "FORGE_DESKTOP_INTERNAL_FAKE_CODE_777",
      "   ",
    ] {
      let usageEn = NativeWorkspace.agentTurnFailure(
        "FORGE_DESKTOP_CODEX_USAGE_LIMIT_EXCEEDED:\(payload)", language: .en
      )
      XCTAssertFalse(usageEn.effectReviewRequired)
      XCTAssertEqual(
        usageEn.message,
        L10n.t("workspace.turn.codexUsageLimitExceeded", language: .en, genericEn)
      )
      XCTAssertFalse(usageEn.message.contains("ECONNREFUSED"))
      XCTAssertFalse(usageEn.message.contains("NSURLErrorDomain"))
      XCTAssertFalse(usageEn.message.contains("FORGE_DESKTOP_INTERNAL_FAKE_CODE_777"))

      let turnZh = NativeWorkspace.agentTurnFailure(
        "FORGE_DESKTOP_CODEX_TURN_FAILED:\(payload)", language: .zhHans
      )
      XCTAssertTrue(turnZh.effectReviewRequired)
      XCTAssertEqual(
        turnZh.message,
        L10n.t("workspace.turn.codexTurnFailed", language: .zhHans, genericZh)
      )
    }
  }

  func testExtendedPosixSocketAndAppleDomainsFallBackToGenericCopy() {
    let genericEn = L10n.t("bridge.error.generic", language: .en)
    let genericZh = L10n.t("bridge.error.generic", language: .zhHans)

    for raw in [
      "EIO: input/output error",
      "EPIPE: broken pipe",
      "EAGAIN: resource temporarily unavailable",
      "EWOULDBLOCK: operation would block",
      "ECONNABORTED: connection aborted",
      "EADDRNOTAVAIL: cannot assign requested address",
      "NSOSStatusErrorDomain error -50",
      "kCFErrorDomainCFNetwork error 2",
      "WKErrorDomain error 4",
    ] {
      let en = NativeWorkspace.agentTurnFailure(raw, language: .en)
      XCTAssertEqual(en.message, genericEn, "Expected generic EN for: \(raw)")
      XCTAssertTrue(en.effectReviewRequired)

      let zh = NativeWorkspace.agentTurnFailure(raw, language: .zhHans)
      XCTAssertEqual(zh.message, genericZh, "Expected generic ZH for: \(raw)")
      XCTAssertTrue(zh.effectReviewRequired)

      let codexEn = NativeWorkspace.agentTurnFailure(
        "FORGE_DESKTOP_CODEX_TURN_FAILED:\(raw)", language: .en
      )
      XCTAssertEqual(
        codexEn.message,
        L10n.t("workspace.turn.codexTurnFailed", language: .en, genericEn)
      )
    }

    // Short POSIX tokens must not false-positive inside ordinary words.
    let safe = NativeWorkspace.agentTurnFailure("REGION unavailable", language: .en)
    XCTAssertEqual(safe.message, "REGION unavailable")
  }

  func testExplicitLanguageIsRespectedForKnownBridgeCodes() {
    let cancelledEn = NativeWorkspace.agentTurnFailure(
      "FORGE_DESKTOP_API_TURN_CANCELLED", language: .en
    )
    XCTAssertEqual(cancelledEn.message, L10n.t("workspace.turn.requestCancelled", language: .en))
    XCTAssertFalse(cancelledEn.effectReviewRequired)

    let cancelledZh = NativeWorkspace.agentTurnFailure(
      "FORGE_DESKTOP_API_TURN_CANCELLED", language: .zhHans
    )
    XCTAssertEqual(cancelledZh.message, L10n.t("workspace.turn.requestCancelled", language: .zhHans))
    XCTAssertFalse(cancelledZh.effectReviewRequired)

    let failedAfterToolEn = NativeWorkspace.agentTurnFailure(
      "FORGE_DESKTOP_API_TURN_FAILED_AFTER_TOOL:req-42:FORGE_DESKTOP_API_STREAM_INTERRUPTED",
      language: .en
    )
    let expectedBaseEn = L10n.t("workspace.turn.incompleteAfterWrite", language: .en, "req-42")
    let expectedReasonEn = L10n.t("workspace.turn.reason.streamInterrupted", language: .en)
    XCTAssertEqual(failedAfterToolEn.message, "\(expectedBaseEn)（\(expectedReasonEn)）")
    XCTAssertTrue(failedAfterToolEn.effectReviewRequired)

    let failedAfterToolZh = NativeWorkspace.agentTurnFailure(
      "FORGE_DESKTOP_API_TURN_FAILED_AFTER_TOOL:req-42:FORGE_DESKTOP_API_STREAM_INTERRUPTED",
      language: .zhHans
    )
    let expectedBaseZh = L10n.t("workspace.turn.incompleteAfterWrite", language: .zhHans, "req-42")
    let expectedReasonZh = L10n.t("workspace.turn.reason.streamInterrupted", language: .zhHans)
    XCTAssertEqual(failedAfterToolZh.message, "\(expectedBaseZh)（\(expectedReasonZh)）")
    XCTAssertTrue(failedAfterToolZh.effectReviewRequired)
  }
}
