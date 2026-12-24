import ForgeLocalization
import XCTest

final class ForgeNativeBridgeErrorLocalizerTests: XCTestCase {
  func testBotControlCodesLocalizeToBotTaskCategory() {
    let codes = [
      "FORGE_NATIVE_BRIDGE_BOT_CONTROL_ACTION_UNSUPPORTED",
      "FORGE_NATIVE_BRIDGE_BOT_CONTROL_ARGUMENTS_INVALID",
    ]
    assertLocalized(codes, expectedKey: "bridge.error.category.botTask")
  }

  func testRequirementValidationCodesLocalizeToRequirementCategory() {
    let codes = [
      "FORGE_NATIVE_BRIDGE_ACCEPTANCE_CRITERIA_INVALID",
      "FORGE_NATIVE_BRIDGE_DEPENDENCIES_INVALID",
      "FORGE_NATIVE_BRIDGE_EVIDENCE_REFS_INVALID",
      "FORGE_NATIVE_BRIDGE_EXPECTED_REQUIREMENT_REVISION_INVALID",
      "FORGE_NATIVE_BRIDGE_EXPECTED_REVISION_REQUIRED",
      "FORGE_NATIVE_BRIDGE_REMAINING_WORK_INVALID",
    ]
    assertLocalized(codes, expectedKey: "bridge.error.category.requirementCreate")
  }

  func testPolicyAndCleanupCodesLocalizeToWorkflowPoliciesCategory() {
    let codes = [
      "FORGE_NATIVE_BRIDGE_CHECKOUT_POLICY_INVALID",
      "FORGE_NATIVE_BRIDGE_CLEANUP_CONFIRMATION_REQUIRED",
      "FORGE_NATIVE_BRIDGE_CLEANUP_MAX_CANDIDATES_INVALID",
      "FORGE_NATIVE_BRIDGE_CLEANUP_MIN_AGE_INVALID",
      "FORGE_NATIVE_BRIDGE_PROJECT_ROOT_INVALID",
    ]
    assertLocalized(codes, expectedKey: "bridge.error.category.workflowPolicies")
  }

  func testPluginAuthorizationCodesLocalizeToAgentCategory() {
    let codes = [
      "FORGE_NATIVE_BRIDGE_PLUGIN_AUTHORIZATION_CURSOR_INVALID",
      "FORGE_NATIVE_BRIDGE_PLUGIN_AUTHORIZATION_PAGE_INVALID",
      "FORGE_NATIVE_BRIDGE_PLUGIN_AUTHORIZATION_RESPONSE_INVALID",
      "FORGE_NATIVE_BRIDGE_PLUGIN_AUTHORIZATION_RESULT_INVALID",
      "FORGE_NATIVE_BRIDGE_PLUGIN_AUTHORIZATION_RESULT_TOO_LARGE",
    ]
    assertLocalized(codes, expectedKey: "bridge.error.category.agent")
  }

  func testUnsupportedOperationsLocalizeToLocalSettingsCategory() {
    let codes = [
      "FORGE_NATIVE_BRIDGE_EXT_BACKUP_UNSUPPORTED",
      "FORGE_NATIVE_BRIDGE_EXT_MUTATION_UNSUPPORTED",
      "FORGE_NATIVE_BRIDGE_GLOBAL_BACKUP_UNSUPPORTED",
      "FORGE_NATIVE_BRIDGE_OPERATION_UNSUPPORTED",
    ]
    assertLocalized(codes, expectedKey: "bridge.error.category.localSettings")
  }

  func testTransportAndFutureCodesFallbackSafelyToGeneric() {
    let codes = [
      "FORGE_NATIVE_BRIDGE_BLOCKING_TASK_FAILED",
      "FORGE_NATIVE_BRIDGE_ERROR",
      "FORGE_NATIVE_BRIDGE_INVALID_ARGUMENTS",
      "FORGE_NATIVE_BRIDGE_JSON_INVALID",
      "FORGE_NATIVE_BRIDGE_READ_FAILED",
      "FORGE_NATIVE_BRIDGE_REQUEST_TOO_LARGE",
      "FORGE_NATIVE_BRIDGE_TIMEOUT",
      "FORGE_NATIVE_BRIDGE_WORKER_CLOSED",
      "FORGE_NATIVE_BRIDGE_WORKER_PANIC",
      "FORGE_NATIVE_BRIDGE_FUTURE_UNMAPPED",
    ]
    assertLocalized(codes, expectedKey: "bridge.error.generic")
  }

  func testKnowledgeCodesLocalizeToExpectedCategories() {
    assertLocalized(
      ["FORGE_NATIVE_KNOWLEDGE_WRITE_REQUIRES_FULL_ACCESS"],
      expectedKey: "bridge.error.category.workflowPolicies"
    )
    assertLocalized(
      [
        "FORGE_NATIVE_KNOWLEDGE_FEEDBACK_INPUT_INVALID",
        "FORGE_NATIVE_KNOWLEDGE_INPUT_INVALID",
      ],
      expectedKey: "bridge.error.category.agent"
    )
    assertLocalized(
      [
        "FORGE_NATIVE_KNOWLEDGE_FEEDBACK_UNCONFIRMED",
        "FORGE_NATIVE_KNOWLEDGE_WRITE_UNCONFIRMED",
        "FORGE_NATIVE_KNOWLEDGE_FUTURE_UNMAPPED",
      ],
      expectedKey: "bridge.error.generic"
    )
  }

  func testComponentCodesLocalizeToExpectedCategories() {
    assertLocalized(
      ["FORGE_NATIVE_COMPONENT_BLOCK_INDEX_INVALID"],
      expectedKey: "bridge.error.category.localSettings"
    )
    assertLocalized(
      ["FORGE_NATIVE_COMPONENT_FUTURE_UNMAPPED"],
      expectedKey: "bridge.error.generic"
    )
  }

  func testEmbeddedCodeExtractionPreservesDiagnosticsAndStripsCode() {
    let cases = [
      ("Bridge call failed (FORGE_NATIVE_BRIDGE_TIMEOUT: deadline exceeded)", "bridge.error.generic"),
      ("Save rejected: FORGE_NATIVE_KNOWLEDGE_WRITE_REQUIRES_FULL_ACCESS", "bridge.error.category.workflowPolicies"),
      ("Update failed (FORGE_NATIVE_COMPONENT_BLOCK_INDEX_INVALID: 3)", "bridge.error.category.localSettings"),
    ]
    for (wrapped, expectedKey) in cases {
      let en = ForgeNativeBridgeErrorLocalizer.presentableNotice(wrapped, language: .en)
      let zh = ForgeNativeBridgeErrorLocalizer.presentableNotice(wrapped, language: .zhHans)

      XCTAssertFalse(en.message.contains("FORGE_NATIVE_"))
      XCTAssertFalse(zh.message.contains("FORGE_NATIVE_"))
      XCTAssertEqual(en.message, L10n.t(expectedKey, language: .en))
      XCTAssertEqual(zh.message, L10n.t(expectedKey, language: .zhHans))
      XCTAssertEqual(en.diagnosticDetail, wrapped)
      XCTAssertEqual(zh.diagnosticDetail, wrapped)
    }
  }

  func testDynamicCamelCaseBridgeFieldCodeEmbeddedExtraction() {
    let wrapped = "Request failed (FORGE_NATIVE_BRIDGE_projectId_REQUIRED)"
    let en = ForgeNativeBridgeErrorLocalizer.presentableNotice(wrapped, language: .en)
    let zh = ForgeNativeBridgeErrorLocalizer.presentableNotice(wrapped, language: .zhHans)

    XCTAssertFalse(en.message.contains("FORGE_NATIVE_"))
    XCTAssertFalse(zh.message.contains("FORGE_NATIVE_"))
    XCTAssertEqual(en.message, L10n.t("bridge.error.generic", language: .en))
    XCTAssertEqual(zh.message, L10n.t("bridge.error.generic", language: .zhHans))
    XCTAssertEqual(en.diagnosticDetail, wrapped)
    XCTAssertEqual(zh.diagnosticDetail, wrapped)
  }

  func testForgeBridgeErrorLocalizerRoutesNativeBridgeKnowledgeAndComponentCodes() {
    let cases = [
      ("FORGE_NATIVE_BRIDGE_BOT_CONTROL_ACTION_UNSUPPORTED", "bridge.error.category.botTask"),
      ("Bridge error: FORGE_NATIVE_BRIDGE_projectId_REQUIRED", "bridge.error.generic"),
      ("Save rejected: FORGE_NATIVE_KNOWLEDGE_WRITE_REQUIRES_FULL_ACCESS", "bridge.error.category.workflowPolicies"),
      ("Update failed (FORGE_NATIVE_COMPONENT_BLOCK_INDEX_INVALID: 3)", "bridge.error.category.localSettings"),
    ]
    for (raw, expectedKey) in cases {
      let en = ForgeBridgeErrorLocalizer.presentableNotice(raw, language: .en)
      let zh = ForgeBridgeErrorLocalizer.presentableNotice(raw, language: .zhHans)

      XCTAssertFalse(en.message.contains("FORGE_NATIVE_"))
      XCTAssertFalse(zh.message.contains("FORGE_NATIVE_"))
      XCTAssertEqual(en.message, L10n.t(expectedKey, language: .en))
      XCTAssertEqual(zh.message, L10n.t(expectedKey, language: .zhHans))
      XCTAssertEqual(en.diagnosticDetail, raw)
      XCTAssertEqual(zh.diagnosticDetail, raw)
    }
  }

  func testNonBridgeStringsReturnNilFromLocalizeWithDiagnostics() {
    XCTAssertNil(ForgeNativeBridgeErrorLocalizer.localizeWithDiagnostics("FORGE_DESKTOP_TIMEOUT"))
    XCTAssertNil(ForgeNativeBridgeErrorLocalizer.localizeWithDiagnostics("plain socket error"))
  }

  func testPresentableNoticeDelegatesBareSystemTokensToBridgeLocalizer() {
    let genericEn = L10n.t("bridge.error.generic", language: .en)
    let genericZh = L10n.t("bridge.error.generic", language: .zhHans)

    let bareTokens = [
      "EACCES: permission denied",
      "ECONNRESET: connection reset by peer",
      "EADDRINUSE: address already in use",
      "SQLITE_LOCKED: table is locked",
      "NSPOSIXErrorDomain Code=13",
      "NSURLErrorDomain Code=-1004",
      "write EPIPE broken pipe",
      "connect ENETUNREACH 192.0.2.1",
      "socket ECONNABORTED during bridge call",
      "resource temporarily unavailable (EWOULDBLOCK)",
      "bind EADDRNOTAVAIL 127.0.0.1:4318",
      "Error Domain=NSOSStatusErrorDomain Code=-50",
      "kCFErrorDomainCFNetwork error -1001",
      "WKErrorDomain error 102",
    ]
    for token in bareTokens {
      let en = ForgeNativeBridgeErrorLocalizer.presentableNotice(token, language: .en)
      let zh = ForgeNativeBridgeErrorLocalizer.presentableNotice(token, language: .zhHans)
      XCTAssertEqual(en.message, genericEn, "en leaked \(token): \(en.message)")
      XCTAssertEqual(en.diagnosticDetail, token)
      XCTAssertEqual(zh.message, genericZh, "zh leaked \(token): \(zh.message)")
      XCTAssertEqual(zh.diagnosticDetail, token)
    }

    let friendly = "Please retry after reconnecting."
    let passthrough = ForgeNativeBridgeErrorLocalizer.presentableNotice(friendly, language: .en)
    XCTAssertEqual(passthrough.message, friendly)
    XCTAssertNil(passthrough.diagnosticDetail)

    let boundary = "PREPIPE check completed."
    let boundaryEn = ForgeNativeBridgeErrorLocalizer.presentableNotice(boundary, language: .en)
    let boundaryZh = ForgeNativeBridgeErrorLocalizer.presentableNotice(boundary, language: .zhHans)
    XCTAssertEqual(boundaryEn.message, boundary)
    XCTAssertNil(boundaryEn.diagnosticDetail)
    XCTAssertEqual(boundaryZh.message, boundary)
    XCTAssertNil(boundaryZh.diagnosticDetail)
  }

  private func assertLocalized(
    _ codes: [String],
    expectedKey: String,
    file: StaticString = #filePath,
    line: UInt = #line
  ) {
    for code in codes {
      let en = ForgeNativeBridgeErrorLocalizer.presentableNotice(code, language: .en)
      let zh = ForgeNativeBridgeErrorLocalizer.presentableNotice(code, language: .zhHans)
      XCTAssertFalse(
        en.message.contains("FORGE_NATIVE_"),
        "en leaked \(code): \(en.message)",
        file: file,
        line: line
      )
      XCTAssertFalse(
        zh.message.contains("FORGE_NATIVE_"),
        "zh leaked \(code): \(zh.message)",
        file: file,
        line: line
      )
      XCTAssertEqual(en.message, L10n.t(expectedKey, language: .en), file: file, line: line)
      XCTAssertEqual(zh.message, L10n.t(expectedKey, language: .zhHans), file: file, line: line)
      XCTAssertEqual(en.diagnosticDetail, code, file: file, line: line)
      XCTAssertEqual(zh.diagnosticDetail, code, file: file, line: line)
    }
  }
}
