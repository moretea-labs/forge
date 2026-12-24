import Foundation
import XCTest

@testable import ForgeNative

final class WorkflowGovernanceErrorLocalizationTests: XCTestCase {
  private func makeError(_ message: String) -> NSError {
    NSError(
      domain: "WorkflowGovernanceErrorLocalizationTests",
      code: 1,
      userInfo: [NSLocalizedDescriptionKey: message]
    )
  }

  func testLocalizedOperationErrorMapsKnownBridgeCodeWithoutRawToken() {
    let error = makeError("FORGE_DESKTOP_TIMEOUT")
    let expectedReason = ForgeBridgeErrorLocalizer.contextualNotice(
      "FORGE_DESKTOP_TIMEOUT",
      fallbackKey: "bridge.error.generic",
      language: .en
    ).message
    let en = WorkflowGovernanceStore.localizedOperationError(
      error,
      templateKey: "workflow.governance.catalogUnavailable",
      language: .en
    )
    XCTAssertEqual(en, L10n.t("workflow.governance.catalogUnavailable", language: .en, expectedReason))
    XCTAssertFalse(en.contains("FORGE_DESKTOP_TIMEOUT"))

    let expectedZhReason = ForgeBridgeErrorLocalizer.contextualNotice(
      "FORGE_DESKTOP_TIMEOUT",
      fallbackKey: "bridge.error.generic",
      language: .zhHans
    ).message
    let zh = WorkflowGovernanceStore.localizedOperationError(
      error,
      templateKey: "workflow.governance.executionFailed",
      language: .zhHans
    )
    XCTAssertEqual(zh, L10n.t("workflow.governance.executionFailed", language: .zhHans, expectedZhReason))
    XCTAssertFalse(zh.contains("FORGE_DESKTOP_TIMEOUT"))
  }

  func testLocalizedOperationErrorDekernelizesPosixSocketAndPathErrors() {
    let genericEn = L10n.t("bridge.error.generic", language: .en)
    let genericZh = L10n.t("bridge.error.generic", language: .zhHans)

    for raw in [
      "ENOENT: no such file or directory, open '/tmp/internal/workflow.json'",
      "connect ECONNREFUSED 127.0.0.1:4318",
      "read ECONNRESET from local socket",
      "request failed (ETIMEDOUT)",
      "EADDRINUSE: address already in use :::4318",
      "EACCES: permission denied '/tmp/internal/workflow.json'",
      "EPERM: operation not permitted",
    ] {
      let err = makeError(raw)
      let msgEn = WorkflowGovernanceStore.localizedOperationError(
        err,
        templateKey: "workflow.governance.catalogUnavailable",
        language: .en
      )
      XCTAssertEqual(
        msgEn,
        L10n.t("workflow.governance.catalogUnavailable", language: .en, genericEn),
        "Expected generic EN for: \(raw)"
      )
      XCTAssertFalse(msgEn.contains("/tmp/internal/workflow.json"))
      XCTAssertFalse(msgEn.contains("127.0.0.1"))
      XCTAssertFalse(msgEn.contains("ENOENT"))
      XCTAssertFalse(msgEn.contains("ECONNREFUSED"))

      let msgZh = WorkflowGovernanceStore.localizedOperationError(
        err,
        templateKey: "workflow.governance.toggleStatusFailed",
        language: .zhHans
      )
      XCTAssertEqual(
        msgZh,
        L10n.t("workflow.governance.toggleStatusFailed", language: .zhHans, genericZh),
        "Expected generic ZH for: \(raw)"
      )
    }
  }

  func testLocalizedOperationErrorDekernelizesFoundationDomainsUnknownCodesAndBlankInput() {
    let genericEn = L10n.t("bridge.error.generic", language: .en)
    let genericZh = L10n.t("bridge.error.generic", language: .zhHans)

    for raw in [
      "Error Domain=NSCocoaErrorDomain Code=260 \"The file couldn't be opened.\"",
      "Error Domain=NSPOSIXErrorDomain Code=13 \"Permission denied\"",
      "NSURLErrorDomain error -1004",
      "write EPIPE broken pipe",
      "connect ENETUNREACH 192.0.2.1",
      "socket ECONNABORTED during governance request",
      "resource temporarily unavailable (EWOULDBLOCK)",
      "bind EADDRNOTAVAIL 127.0.0.1:4318",
      "Error Domain=NSOSStatusErrorDomain Code=-50",
      "kCFErrorDomainCFNetwork error -1001",
      "WKErrorDomain error 102",
      "Request failed (FORGE_DESKTOP_INTERNAL_FAKE_CODE_909)",
      "   \n\t  ",
    ] {
      let err = makeError(raw)
      let msgEn = WorkflowGovernanceStore.localizedOperationError(
        err,
        templateKey: "workflow.governance.eventRulesUnavailable",
        language: .en
      )
      XCTAssertEqual(
        msgEn,
        L10n.t("workflow.governance.eventRulesUnavailable", language: .en, genericEn),
        "Expected generic EN for: \(raw)"
      )
      XCTAssertFalse(msgEn.contains("Error Domain="))
      XCTAssertFalse(msgEn.contains("NSURLErrorDomain"))
      XCTAssertFalse(msgEn.contains("FORGE_DESKTOP_INTERNAL_FAKE_CODE_909"))

      let msgZh = WorkflowGovernanceStore.localizedOperationError(
        err,
        templateKey: "workflow.governance.executionFailed",
        language: .zhHans
      )
      XCTAssertEqual(
        msgZh,
        L10n.t("workflow.governance.executionFailed", language: .zhHans, genericZh),
        "Expected generic ZH for: \(raw)"
      )
    }
  }

  func testLocalizedOperationErrorFallsBackOnUnmappedPlainStringWhilePresentableNoticePreservesWordBoundary() {
    let message = "PREPIPE check completed."
    let err = makeError(message)
    XCTAssertEqual(
      WorkflowGovernanceStore.localizedOperationError(
        err,
        templateKey: "workflow.governance.eventRulesUnavailable",
        language: .en
      ),
      L10n.t("workflow.governance.eventRulesUnavailable", language: .en, L10n.t("bridge.error.generic", language: .en))
    )
    XCTAssertEqual(
      WorkflowGovernanceStore.localizedOperationError(
        err,
        templateKey: "workflow.governance.executionFailed",
        language: .zhHans
      ),
      L10n.t("workflow.governance.executionFailed", language: .zhHans, L10n.t("bridge.error.generic", language: .zhHans))
    )
    XCTAssertEqual(
      ForgeBridgeErrorLocalizer.presentableNotice(message, language: .en).message,
      message
    )
  }
}
