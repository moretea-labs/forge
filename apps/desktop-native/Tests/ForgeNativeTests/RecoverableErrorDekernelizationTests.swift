import Foundation
import ForgeLocalization
import XCTest

@testable import ForgeNative

final class RecoverableErrorDekernelizationTests: XCTestCase {
  private func makeError(_ message: String) -> NSError {
    NSError(
      domain: "RecoverableErrorDekernelizationTests",
      code: 1,
      userInfo: [NSLocalizedDescriptionKey: message]
    )
  }

  func testSelectedSkillDesktopCodesRouteToAgentCategoryWithRawDiagnostic() {
    for code in [
      "FORGE_DESKTOP_SELECTED_SKILLS_REPOSITORY_REQUIRED",
      "FORGE_DESKTOP_SELECTED_SKILLS_RESULT_INVALID",
      "FORGE_DESKTOP_SELECTED_SKILL_UNAVAILABLE",
    ] {
      let noticeEn = ForgeBridgeErrorLocalizer.presentableNotice(code, language: .en)
      XCTAssertEqual(noticeEn.message, L10n.t("bridge.error.category.agent", language: .en))
      XCTAssertEqual(noticeEn.diagnosticDetail, code)
      XCTAssertFalse(noticeEn.message.contains("FORGE_DESKTOP_"))

      let noticeZh = ForgeBridgeErrorLocalizer.presentableNotice(code, language: .zhHans)
      XCTAssertEqual(noticeZh.message, L10n.t("bridge.error.category.agent", language: .zhHans))
      XCTAssertEqual(noticeZh.diagnosticDetail, code)
    }
  }

  func testWorkflowGovernanceLocalizedOperationNoticePreservesRawDiagnostic() {
    let raw = "connect ECONNREFUSED 127.0.0.1:4318"
    let notice = WorkflowGovernanceStore.localizedOperationNotice(
      makeError(raw),
      templateKey: "workflow.governance.catalogUnavailable",
      language: .en
    )
    XCTAssertFalse(notice.message.contains("ECONNREFUSED"))
    XCTAssertFalse(notice.message.contains("127.0.0.1"))
    XCTAssertEqual(notice.diagnosticDetail, raw)
  }

  func testRecoverableBannerResolvedNoticeAvoidsDoubleLocalizationAndPreservesDiagnostic() {
    let alreadyLocalized = L10n.t("settings.runtime.mcp.toggleFailed", language: .en)
    let rawCode = "FORGE_DESKTOP_TIMEOUT"
    let resolved = ForgeRecoverableErrorBanner.resolvedNotice(
      message: alreadyLocalized,
      diagnosticDetail: rawCode,
      language: .en
    )
    XCTAssertEqual(resolved.message, alreadyLocalized)
    XCTAssertEqual(resolved.diagnosticDetail, rawCode)

    let rawOnly = ForgeRecoverableErrorBanner.resolvedNotice(
      message: rawCode,
      diagnosticDetail: nil,
      language: .en
    )
    XCTAssertFalse(rawOnly.message.contains("FORGE_DESKTOP_TIMEOUT"))
    XCTAssertEqual(rawOnly.diagnosticDetail, rawCode)
  }

  @MainActor
  func testRuntimeBotControlStorePreservesDiagnosticOnRpcFailureAndClearsOnSuccess() async {
    let tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("forge-bot-store-\(UUID().uuidString)", isDirectory: true)
    let missingProfilesURL = tempDir.appendingPathComponent("profiles.json")

    let failingStore = RuntimeBotControlStore(
      profilesURL: missingProfilesURL,
      transport: { _, _ in
        throw RuntimeBotControlStoreError.remote("FORGE_DESKTOP_TIMEOUT")
      }
    )

    let ok = await failingStore.deleteSpecialistAsync(botId: "spec-a")
    XCTAssertFalse(ok)
    XCTAssertNotNil(failingStore.errorMessage)
    XCTAssertFalse(failingStore.errorMessage?.contains("FORGE_DESKTOP_TIMEOUT") ?? true)
    XCTAssertEqual(failingStore.errorDiagnostic, "FORGE_DESKTOP_TIMEOUT")

    let succeedingStore = RuntimeBotControlStore(
      profilesURL: missingProfilesURL,
      transport: { _, _ in ["bots": []] }
    )
    await succeedingStore.refreshAsync()
    XCTAssertNil(succeedingStore.errorMessage)
    XCTAssertNil(succeedingStore.errorDiagnostic)
  }
}
