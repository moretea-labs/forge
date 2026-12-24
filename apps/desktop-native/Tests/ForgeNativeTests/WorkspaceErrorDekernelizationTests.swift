import ForgeBrowserHost
import XCTest

@testable import ForgeNative

final class WorkspaceErrorDekernelizationTests: XCTestCase {
  private struct RawTestError: LocalizedError {
    let message: String
    var errorDescription: String? { message }
  }

  func testWorkflowGovernanceLocalizedOperationErrorHidesRawSystemErrors() {
    let error = RawTestError(
      message: "ENOENT: no such file or directory, open '/tmp/internal/workflow.json'"
    )
    let enExpectedReason = L10n.t("bridge.error.generic", language: .en)
    let enMessage = WorkflowGovernanceStore.localizedOperationError(
      error,
      templateKey: "workflow.governance.catalogUnavailable",
      language: .en
    )
    XCTAssertEqual(
      enMessage,
      L10n.t("workflow.governance.catalogUnavailable", language: .en, enExpectedReason)
    )
    XCTAssertFalse(enMessage.contains("ENOENT"))
    XCTAssertFalse(enMessage.contains("/tmp/internal/workflow.json"))

    let zhExpectedReason = L10n.t("bridge.error.generic", language: .zhHans)
    let zhMessage = WorkflowGovernanceStore.localizedOperationError(
      error,
      templateKey: "workflow.governance.executionFailed",
      language: .zhHans
    )
    XCTAssertEqual(
      zhMessage,
      L10n.t("workflow.governance.executionFailed", language: .zhHans, zhExpectedReason)
    )
    XCTAssertFalse(zhMessage.contains("ENOENT"))
  }

  func testWorkflowGovernanceLocalizedOperationErrorMapsKnownAndUnknownBridgeCodes() {
    let timeoutError = RawTestError(message: "FORGE_DESKTOP_TIMEOUT")
    let expectedTimeout = ForgeBridgeErrorLocalizer.contextualNotice(
      "FORGE_DESKTOP_TIMEOUT",
      fallbackKey: "bridge.error.generic",
      language: .en
    ).message
    let timeoutMessage = WorkflowGovernanceStore.localizedOperationError(
      timeoutError,
      templateKey: "workflow.governance.saveConfigFailed",
      language: .en
    )
    XCTAssertEqual(
      timeoutMessage,
      L10n.t("workflow.governance.saveConfigFailed", language: .en, expectedTimeout)
    )
    XCTAssertFalse(timeoutMessage.contains("FORGE_DESKTOP_TIMEOUT"))

    let unknownError = RawTestError(message: "FORGE_DESKTOP_INTERNAL_FAKE_CODE_999")
    let unknownMessage = WorkflowGovernanceStore.localizedOperationError(
      unknownError,
      templateKey: "workflow.governance.saveConfigFailed",
      language: .zhHans
    )
    let genericZh = L10n.t("bridge.error.generic", language: .zhHans)
    XCTAssertEqual(
      unknownMessage,
      L10n.t("workflow.governance.saveConfigFailed", language: .zhHans, genericZh)
    )
    XCTAssertFalse(unknownMessage.contains("FORGE_DESKTOP_INTERNAL_FAKE_CODE_999"))
  }

  func testContextualNoticeProtectsInboxFallbackAndPreservesDiagnosticDetail() {
    let raw = "EACCES: permission denied '/Users/example/.forge/inbox.db'"
    let notice = ForgeBridgeErrorLocalizer.contextualNotice(
      raw,
      fallbackKey: "workspace.inbox.loadFailed",
      language: .en
    )
    XCTAssertEqual(notice.message, L10n.t("workspace.inbox.loadFailed", language: .en))
    XCTAssertEqual(notice.diagnosticDetail, raw)
    XCTAssertFalse(notice.message.contains("EACCES"))
    XCTAssertFalse(notice.message.contains("inbox.db"))
  }

  func testPresentableNoticeExtractsEmbeddedBridgeCodeWithoutLeakingToken() {
    let wrapped = "Request failed (FORGE_DESKTOP_TIMEOUT)"
    let notice = ForgeBridgeErrorLocalizer.presentableNotice(wrapped, language: .en)
    XCTAssertFalse(notice.message.contains("FORGE_DESKTOP_TIMEOUT"))
    XCTAssertEqual(notice.diagnosticDetail, wrapped)
  }

  func testPresentableNoticePreservesPlainUserFacingMessage() {
    let plain = "No changes found in the selected workspace."
    let notice = ForgeBridgeErrorLocalizer.presentableNotice(plain, language: .en)
    XCTAssertEqual(notice.message, plain)
    XCTAssertNil(notice.diagnosticDetail)
  }

  func testPluginManagementLoadErrorMessageDekernelizesSystemAndBridgeCodes() {
    let enExpected = L10n.t("workspace.extensions.loadListFailed", language: .en)
    let zhExpected = L10n.t("workspace.extensions.loadListFailed", language: .zhHans)
    XCTAssertEqual(
      NativeWorkspace.pluginManagementLoadErrorMessage(
        "ENOENT: no such file or directory, open '/tmp/plugins.json'",
        language: .en
      ),
      enExpected
    )
    XCTAssertEqual(
      NativeWorkspace.pluginManagementLoadErrorMessage(
        "EACCES: permission denied '/tmp/plugins.json'",
        language: .zhHans
      ),
      zhExpected
    )
    let timeoutMsg = NativeWorkspace.pluginManagementLoadErrorMessage(
      "FORGE_DESKTOP_TIMEOUT",
      language: .en
    )
    XCTAssertFalse(timeoutMsg.contains("FORGE_DESKTOP_TIMEOUT"))
    XCTAssertEqual(
      NativeWorkspace.pluginManagementLoadErrorMessage("network unavailable", language: .en),
      "network unavailable"
    )
    XCTAssertEqual(
      NativeWorkspace.pluginManagementLoadErrorMessage("   ", language: .en),
      enExpected
    )
  }

  func testAgentTurnFailureDekernelizesNestedCodexErrorDetails() {
    let usage = NativeWorkspace.agentTurnFailure(
      "FORGE_DESKTOP_CODEX_USAGE_LIMIT_EXCEEDED: FORGE_DESKTOP_TIMEOUT",
      language: .en
    )
    XCTAssertFalse(usage.effectReviewRequired)
    XCTAssertFalse(usage.message.contains("FORGE_DESKTOP_"))

    let turnFailed = NativeWorkspace.agentTurnFailure(
      "FORGE_DESKTOP_CODEX_TURN_FAILED:   ",
      language: .zhHans
    )
    XCTAssertTrue(turnFailed.effectReviewRequired)
    XCTAssertTrue(
      turnFailed.message.contains(L10n.t("bridge.error.generic", language: .zhHans))
    )
  }

  func testAutopilotActionErrorDekernelizesSystemAndBridgeCodes() {
    let uncertain = NativeWorkspace.autopilotActionError(
      "DELIVERY_UNKNOWN: transport closed",
      requirementId: "REQ-123",
      language: .en
    )
    XCTAssertTrue(uncertain.outcomeUnknown)
    XCTAssertEqual(
      uncertain.message,
      L10n.t("workspace.autopilot.submissionUncertain", language: .en, "REQ-123")
    )

    let systemErr = NativeWorkspace.autopilotActionError(
      "ENOENT: no such file or directory, open '/tmp/autopilot.json'",
      requirementId: "REQ-123",
      language: .en
    )
    XCTAssertFalse(systemErr.outcomeUnknown)
    XCTAssertEqual(systemErr.message, L10n.t("bridge.error.generic", language: .en))
    XCTAssertFalse(systemErr.message.contains("ENOENT"))
    XCTAssertFalse(systemErr.message.contains("/tmp/autopilot.json"))

    let timeoutErr = NativeWorkspace.autopilotActionError(
      "FORGE_DESKTOP_TIMEOUT",
      requirementId: "REQ-123",
      language: .zhHans
    )
    XCTAssertFalse(timeoutErr.outcomeUnknown)
    XCTAssertFalse(timeoutErr.message.contains("FORGE_DESKTOP_TIMEOUT"))
    XCTAssertFalse(timeoutErr.message.isEmpty)

    let unmappedErr = NativeWorkspace.autopilotActionError(
      "Repository is currently locked by another task.",
      requirementId: "REQ-123",
      language: .en
    )
    XCTAssertFalse(unmappedErr.outcomeUnknown)
    XCTAssertEqual(unmappedErr.message, L10n.t("bridge.error.generic", language: .en))
  }

  func testExtendedPosixSocketAppleDomainsAndWordBoundaryParity() {
    let extendedSamples = [
      "EPIPE: broken pipe",
      "ENETUNREACH: network is unreachable",
      "ECONNABORTED: software caused connection abort",
      "EWOULDBLOCK: resource temporarily unavailable",
      "EADDRNOTAVAIL: cannot assign requested address",
      "NSOSStatusErrorDomain Code=-50",
      "kCFErrorDomainCFNetwork Code=-1009",
      "WKErrorDomain error 4: TypeError: undefined is not an object",
    ]

    let pluginEn = L10n.t("workspace.extensions.loadListFailed", language: .en)
    let pluginZh = L10n.t("workspace.extensions.loadListFailed", language: .zhHans)
    let genericEn = L10n.t("bridge.error.generic", language: .en)
    let genericZh = L10n.t("bridge.error.generic", language: .zhHans)

    for raw in extendedSamples {
      XCTAssertEqual(
        NativeWorkspace.pluginManagementLoadErrorMessage(raw, language: .en),
        pluginEn,
        "Expected EN fallback for plugin load error: \(raw)"
      )
      XCTAssertEqual(
        NativeWorkspace.pluginManagementLoadErrorMessage(raw, language: .zhHans),
        pluginZh,
        "Expected ZH fallback for plugin load error: \(raw)"
      )
      let actionEn = NativeWorkspace.autopilotActionError(
        raw, requirementId: "REQ-EXT", language: .en
      )
      XCTAssertFalse(actionEn.outcomeUnknown)
      XCTAssertEqual(actionEn.message, genericEn)
      let workflowZh = WorkflowGovernanceStore.localizedOperationError(
        RawTestError(message: raw),
        templateKey: "workflow.governance.executionFailed",
        language: .zhHans
      )
      XCTAssertEqual(
        workflowZh,
        L10n.t("workflow.governance.executionFailed", language: .zhHans, genericZh)
      )
    }

    // Word-boundary parity: benign words containing POSIX tokens must not be rewritten.
    for safeWord in [
      "PREPIPE check completed.",
      "REPERMISSION request approved.",
      "NODEBUSY monitor idle.",
      "NOENOENT marker ignored.",
    ] {
      XCTAssertEqual(
        NativeWorkspace.pluginManagementLoadErrorMessage(safeWord, language: .en),
        safeWord
      )
      let safeNotice = ForgeBridgeErrorLocalizer.presentableNotice(safeWord, language: .en)
      XCTAssertEqual(safeNotice.message, safeWord)
      XCTAssertNil(safeNotice.diagnosticDetail)
    }

    // Real standalone POSIX tokens remain dekernelized.
    for posixSample in [
      "EPERM: operation not permitted",
      "EBUSY: resource busy",
      "ENOENT: no such file or directory",
      "EACCES: permission denied",
    ] {
      XCTAssertEqual(
        NativeWorkspace.pluginManagementLoadErrorMessage(posixSample, language: .en),
        pluginEn
      )
      let notice = ForgeBridgeErrorLocalizer.presentableNotice(posixSample, language: .en)
      XCTAssertEqual(notice.message, genericEn)
      XCTAssertEqual(notice.diagnosticDetail, posixSample)
    }
  }

  func testInvalidBrowserURLNoticeDekernelizesTokensAndPreservesSafeIdentifiers() {
    let genericEn = L10n.t("bridge.error.generic", language: .en)
    for token in [
      "EPIPE",
      "WKErrorDomain",
      "NSOSStatusErrorDomain",
      "kCFErrorDomainCFNetwork",
    ] {
      let rawInput = "bad://\(token)"
      let rawDescription = ForgeBrowserError.invalidURL(rawInput).localizedDescription
      let notice = ForgeBridgeErrorLocalizer.presentableNotice(rawDescription, language: .en)
      XCTAssertEqual(notice.message, genericEn)
      XCTAssertEqual(notice.diagnosticDetail, rawDescription)
      XCTAssertFalse(notice.message.contains(token))
    }

    for safeToken in ["PREPIPE", "MEIO", "MYEEXIST"] {
      let rawInput = "not-a-url/\(safeToken)"
      let rawDescription = ForgeBrowserError.invalidURL(rawInput).localizedDescription
      let notice = ForgeBridgeErrorLocalizer.presentableNotice(rawDescription, language: .en)
      XCTAssertEqual(notice.message, rawDescription)
      XCTAssertNil(notice.diagnosticDetail)
    }
  }

  func testUserRequestResolutionFailureMessageDekernelizesAndUnwrapsBridgeCodes() {
    let genericEn = L10n.t("workspace.inbox.resultUnconfirmedGeneric", language: .en)
    let genericZh = L10n.t("workspace.inbox.resultUnconfirmedGeneric", language: .zhHans)

    // Wrapped structured bridge error codes still surface their localized message
    // instead of losing specificity through localizeWithDiagnostics.
    let wrappedBridgeEn = NativeWorkspace.userRequestResolutionFailureMessage(
      "Request failed (FORGE_DESKTOP_API_HTTP_503)",
      language: .en
    )
    let directBridgeEn = NativeWorkspace.userRequestResolutionFailureMessage(
      "FORGE_DESKTOP_API_HTTP_503",
      language: .en
    )
    XCTAssertEqual(wrappedBridgeEn, directBridgeEn)
    XCTAssertNotEqual(wrappedBridgeEn, genericEn)
    XCTAssertFalse(wrappedBridgeEn.contains("FORGE_DESKTOP_"))

    let wrappedBridgeZh = NativeWorkspace.userRequestResolutionFailureMessage(
      "请求失败（FORGE_DESKTOP_API_HTTP_503）",
      language: .zhHans
    )
    let directBridgeZh = NativeWorkspace.userRequestResolutionFailureMessage(
      "FORGE_DESKTOP_API_HTTP_503",
      language: .zhHans
    )
    XCTAssertEqual(wrappedBridgeZh, directBridgeZh)
    XCTAssertNotEqual(wrappedBridgeZh, genericZh)
    XCTAssertFalse(wrappedBridgeZh.contains("FORGE_DESKTOP_"))

    // Raw kernel/POSIX/SQLite/Apple-domain tokens fall back cleanly to generic unconfirmed copy.
    for rawSample in [
      "EPIPE: broken pipe",
      "SQLITE_BUSY: database is locked",
      "Error Domain=NSCocoaErrorDomain Code=513",
      "Error Domain=WKErrorDomain Code=1",
    ] {
      XCTAssertEqual(
        NativeWorkspace.userRequestResolutionFailureMessage(rawSample, language: .en),
        genericEn
      )
      XCTAssertEqual(
        NativeWorkspace.userRequestResolutionFailureMessage(rawSample, language: .zhHans),
        genericZh
      )
    }

    // Plain unknown errors keep the safe generic unconfirmed fallback.
    XCTAssertEqual(
      NativeWorkspace.userRequestResolutionFailureMessage("socket closed unexpectedly", language: .en),
      genericEn
    )
  }

  func testReadableModelFailureReasonDekernelizesAndUnwrapsBridgeCodes() {
    let genericEn = L10n.t("bridge.error.generic", language: .en)
    let genericZh = L10n.t("bridge.error.generic", language: .zhHans)

    // Wrapped structured bridge codes still resolve to their specific localized message.
    let wrappedEn = NativeWorkspace.readableModelFailureReason(
      "Request failed (FORGE_DESKTOP_TIMEOUT)",
      language: .en
    )
    let directEn = NativeWorkspace.readableModelFailureReason(
      "FORGE_DESKTOP_TIMEOUT",
      language: .en
    )
    XCTAssertEqual(wrappedEn, directEn)
    XCTAssertNotNil(wrappedEn)
    XCTAssertFalse(wrappedEn?.contains("FORGE_DESKTOP_") ?? true)

    let wrappedZh = NativeWorkspace.readableModelFailureReason(
      "请求失败（FORGE_DESKTOP_TIMEOUT）",
      language: .zhHans
    )
    let directZh = NativeWorkspace.readableModelFailureReason(
      "FORGE_DESKTOP_TIMEOUT",
      language: .zhHans
    )
    XCTAssertEqual(wrappedZh, directZh)
    XCTAssertNotNil(wrappedZh)
    XCTAssertFalse(wrappedZh?.contains("FORGE_DESKTOP_") ?? true)

    // Raw kernel/POSIX/SQLite/Apple-domain tokens are sanitized to the generic localized copy.
    for rawSample in [
      "EPIPE: broken pipe",
      "SQLITE_BUSY: database is locked",
      "Error Domain=NSCocoaErrorDomain Code=513",
      "Error Domain=WKErrorDomain Code=1",
    ] {
      XCTAssertEqual(
        NativeWorkspace.readableModelFailureReason(rawSample, language: .en),
        genericEn
      )
      XCTAssertEqual(
        NativeWorkspace.readableModelFailureReason(rawSample, language: .zhHans),
        genericZh
      )
    }

    // Plain unknown non-diagnostic strings still return nil.
    XCTAssertNil(
      NativeWorkspace.readableModelFailureReason("some unrecognized plain text", language: .en)
    )
    XCTAssertNil(
      NativeWorkspace.readableModelFailureReason("   ", language: .en)
    )

    // Integration through agentTurnFailure for FORGE_DESKTOP_API_TURN_FAILED_AFTER_TOOL.
    let afterToolWrapped = NativeWorkspace.agentTurnFailure(
      "FORGE_DESKTOP_API_TURN_FAILED_AFTER_TOOL:req-1:Request failed (FORGE_DESKTOP_TIMEOUT)",
      language: .en
    )
    XCTAssertTrue(afterToolWrapped.effectReviewRequired)
    XCTAssertFalse(afterToolWrapped.message.contains("FORGE_DESKTOP_"))
    if let reason = directEn {
      XCTAssertTrue(afterToolWrapped.message.contains(reason))
    }
  }
}
