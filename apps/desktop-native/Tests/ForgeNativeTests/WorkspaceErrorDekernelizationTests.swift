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
}
