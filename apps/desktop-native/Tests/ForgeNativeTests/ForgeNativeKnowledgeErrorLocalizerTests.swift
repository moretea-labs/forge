import ForgeLocalization
import XCTest

final class ForgeNativeKnowledgeErrorLocalizerTests: XCTestCase {
  func testPermissionErrorLocalizesToWorkflowPoliciesCategory() {
    assertLocalized(
      ["FORGE_NATIVE_KNOWLEDGE_WRITE_REQUIRES_FULL_ACCESS"],
      expectedKey: "bridge.error.category.workflowPolicies"
    )
  }

  func testInputValidationErrorsLocalizeToAgentCategory() {
    assertLocalized(
      [
        "FORGE_NATIVE_KNOWLEDGE_INPUT_INVALID",
        "FORGE_NATIVE_KNOWLEDGE_FEEDBACK_INPUT_INVALID",
      ],
      expectedKey: "bridge.error.category.agent"
    )
  }

  func testUnconfirmedAndFutureCodesFallbackSafelyToGeneric() {
    assertLocalized(
      [
        "FORGE_NATIVE_KNOWLEDGE_WRITE_UNCONFIRMED",
        "FORGE_NATIVE_KNOWLEDGE_FEEDBACK_UNCONFIRMED",
        "FORGE_NATIVE_KNOWLEDGE_FUTURE_UNMAPPED",
      ],
      expectedKey: "bridge.error.generic"
    )
  }

  func testEmbeddedCodeExtractionPreservesDiagnosticsAndStripsCode() {
    let wrapped = "Knowledge update failed (FORGE_NATIVE_KNOWLEDGE_WRITE_REQUIRES_FULL_ACCESS: denied)"
    let en = ForgeNativeKnowledgeErrorLocalizer.presentableNotice(wrapped, language: .en)
    let zh = ForgeNativeKnowledgeErrorLocalizer.presentableNotice(wrapped, language: .zhHans)

    XCTAssertFalse(en.message.contains("FORGE_NATIVE_KNOWLEDGE_"))
    XCTAssertFalse(zh.message.contains("FORGE_NATIVE_KNOWLEDGE_"))
    XCTAssertEqual(en.message, L10n.t("bridge.error.category.workflowPolicies", language: .en))
    XCTAssertEqual(zh.message, L10n.t("bridge.error.category.workflowPolicies", language: .zhHans))
    XCTAssertEqual(en.diagnosticDetail, wrapped)
    XCTAssertEqual(zh.diagnosticDetail, wrapped)
  }

  func testLocalizeConvenienceAndNonKnowledgeStrings() {
    XCTAssertEqual(
      ForgeNativeKnowledgeErrorLocalizer.localize(
        "FORGE_NATIVE_KNOWLEDGE_INPUT_INVALID",
        language: .en
      ),
      L10n.t("bridge.error.category.agent", language: .en)
    )
    XCTAssertNil(ForgeNativeKnowledgeErrorLocalizer.localizeWithDiagnostics("FORGE_NATIVE_BRIDGE_TIMEOUT"))
    XCTAssertNil(ForgeNativeKnowledgeErrorLocalizer.localizeWithDiagnostics("plain knowledge error"))
    let passthrough = ForgeNativeKnowledgeErrorLocalizer.presentableNotice("plain error", language: .en)
    XCTAssertEqual(passthrough.message, "plain error")
    XCTAssertNil(passthrough.diagnosticDetail)
  }

  func testDynamicCamelCaseKnowledgeCodeAndBareSystemTokensDekernelize() {
    let genericEn = L10n.t("bridge.error.generic", language: .en)
    let genericZh = L10n.t("bridge.error.generic", language: .zhHans)

    let wrapped = "Knowledge request failed (FORGE_NATIVE_KNOWLEDGE_projectId_REQUIRED)"
    let wrappedEn = ForgeNativeKnowledgeErrorLocalizer.presentableNotice(wrapped, language: .en)
    let wrappedZh = ForgeNativeKnowledgeErrorLocalizer.presentableNotice(wrapped, language: .zhHans)
    XCTAssertEqual(wrappedEn.message, genericEn)
    XCTAssertEqual(wrappedEn.diagnosticDetail, wrapped)
    XCTAssertEqual(wrappedZh.message, genericZh)
    XCTAssertEqual(wrappedZh.diagnosticDetail, wrapped)

    let bareTokens = [
      "ENOENT: no such file or directory, open '/tmp/knowledge.db'",
      "ECONNREFUSED 127.0.0.1:4317",
      "EADDRINUSE: address already in use 127.0.0.1:4317",
      "SQLITE_BUSY: database is locked",
      "Error Domain=NSCocoaErrorDomain Code=260",
      "write EPIPE broken pipe",
      "connect ENETUNREACH 192.0.2.1",
      "socket ECONNABORTED during knowledge sync",
      "resource temporarily unavailable (EWOULDBLOCK)",
      "bind EADDRNOTAVAIL 127.0.0.1:4318",
      "Error Domain=NSOSStatusErrorDomain Code=-50",
      "kCFErrorDomainCFNetwork error -1001",
      "WKErrorDomain error 102",
      "FORGE_NATIVE_BRIDGE_TIMEOUT: deadline exceeded",
    ]
    for token in bareTokens {
      let en = ForgeNativeKnowledgeErrorLocalizer.presentableNotice(token, language: .en)
      let zh = ForgeNativeKnowledgeErrorLocalizer.presentableNotice(token, language: .zhHans)
      XCTAssertEqual(en.message, genericEn, "en leaked \(token): \(en.message)")
      XCTAssertEqual(en.diagnosticDetail, token)
      XCTAssertEqual(zh.message, genericZh, "zh leaked \(token): \(zh.message)")
      XCTAssertEqual(zh.diagnosticDetail, token)
    }

    let boundary = "PREPIPE check completed."
    let boundaryEn = ForgeNativeKnowledgeErrorLocalizer.presentableNotice(boundary, language: .en)
    let boundaryZh = ForgeNativeKnowledgeErrorLocalizer.presentableNotice(boundary, language: .zhHans)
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
      let en = ForgeNativeKnowledgeErrorLocalizer.presentableNotice(code, language: .en)
      let zh = ForgeNativeKnowledgeErrorLocalizer.presentableNotice(code, language: .zhHans)
      XCTAssertFalse(
        en.message.contains("FORGE_NATIVE_KNOWLEDGE_"),
        "en leaked \(code): \(en.message)",
        file: file,
        line: line
      )
      XCTAssertFalse(
        zh.message.contains("FORGE_NATIVE_KNOWLEDGE_"),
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
