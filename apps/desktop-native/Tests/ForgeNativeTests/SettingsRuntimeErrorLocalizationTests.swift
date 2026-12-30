import XCTest

@testable import ForgeNative

final class SettingsRuntimeErrorLocalizationTests: XCTestCase {
  func testCleanupErrorMessageMapsToolNotFoundToUnavailableCopy() {
    let raw = "TOOL_NOT_FOUND: runtime_cleanup_preview"
    XCTAssertEqual(
      SettingsRuntimeSection.cleanupErrorMessage(
        for: raw,
        unavailableKey: "settings.runtime.cleanupScanUnavailable",
        failedTemplateKey: "historyCleanup.scanFailed",
        language: .en
      ),
      L10n.t("settings.runtime.cleanupScanUnavailable", language: .en)
    )
    XCTAssertEqual(
      SettingsRuntimeSection.cleanupErrorMessage(
        for: raw,
        unavailableKey: "settings.runtime.cleanupExecuteUnavailable",
        failedTemplateKey: "settings.runtime.cleanupFailed",
        language: .zhHans
      ),
      L10n.t("settings.runtime.cleanupExecuteUnavailable", language: .zhHans)
    )
  }

  func testCleanupErrorMessageHidesRawUnmappedSystemErrors() {
    let raw = "ENOENT: no such file or directory, open '/tmp/internal/cleanup.json'"
    let expectedReason = L10n.t("bridge.error.generic", language: .en)
    let enMessage = SettingsRuntimeSection.cleanupErrorMessage(
      for: raw,
      unavailableKey: "settings.runtime.cleanupScanUnavailable",
      failedTemplateKey: "historyCleanup.scanFailed",
      language: .en
    )
    XCTAssertEqual(enMessage, L10n.t("historyCleanup.scanFailed", language: .en, expectedReason))
    XCTAssertFalse(enMessage.contains("ENOENT"))
    XCTAssertFalse(enMessage.contains("/tmp/internal/cleanup.json"))

    let zhReason = L10n.t("bridge.error.generic", language: .zhHans)
    let zhMessage = SettingsRuntimeSection.cleanupErrorMessage(
      for: raw,
      unavailableKey: "settings.runtime.cleanupExecuteUnavailable",
      failedTemplateKey: "settings.runtime.cleanupFailed",
      language: .zhHans
    )
    XCTAssertEqual(zhMessage, L10n.t("settings.runtime.cleanupFailed", language: .zhHans, zhReason))
    XCTAssertFalse(zhMessage.contains("ENOENT"))
  }

  func testCleanupErrorMessageLocalizesKnownBridgeErrorCodeWithoutRawToken() {
    let raw = "FORGE_DESKTOP_TIMEOUT"
    let expectedReason = ForgeBridgeErrorLocalizer.contextualNotice(
      raw,
      fallbackKey: "bridge.error.generic",
      language: .zhHans
    ).message
    let message = SettingsRuntimeSection.cleanupErrorMessage(
      for: raw,
      unavailableKey: "settings.runtime.cleanupScanUnavailable",
      failedTemplateKey: "historyCleanup.scanFailed",
      language: .zhHans
    )
    XCTAssertEqual(message, L10n.t("historyCleanup.scanFailed", language: .zhHans, expectedReason))
    XCTAssertFalse(message.contains("FORGE_DESKTOP_TIMEOUT"))
  }

  func testCleanupErrorMessageDekernelizesSocketCodesFoundationDomainsAndBlankInput() {
    let genericEn = L10n.t("bridge.error.generic", language: .en)
    let genericZh = L10n.t("bridge.error.generic", language: .zhHans)

    for raw in [
      "connect ECONNREFUSED 127.0.0.1:4318",
      "read ECONNRESET from local socket",
      "request failed (ETIMEDOUT)",
      "EADDRINUSE: address already in use :::4318",
      "EACCES: permission denied '/tmp/internal/cleanup.json'",
      "EPERM: operation not permitted",
      "Error Domain=NSCocoaErrorDomain Code=260 \"The file couldn't be opened.\"",
      "Error Domain=NSPOSIXErrorDomain Code=13 \"Permission denied\"",
      "NSURLErrorDomain error -1004",
      "write EPIPE broken pipe",
      "connect ENETUNREACH 192.0.2.1",
      "socket ECONNABORTED during cleanup",
      "resource temporarily unavailable (EWOULDBLOCK)",
      "bind EADDRNOTAVAIL 127.0.0.1:4318",
      "Error Domain=NSOSStatusErrorDomain Code=-50",
      "kCFErrorDomainCFNetwork error -1001",
      "WKErrorDomain error 102",
      "Request failed (FORGE_DESKTOP_INTERNAL_FAKE_CODE_909)",
      "   \n\t  ",
    ] {
      let msgEn = SettingsRuntimeSection.cleanupErrorMessage(
        for: raw,
        unavailableKey: "settings.runtime.cleanupScanUnavailable",
        failedTemplateKey: "historyCleanup.scanFailed",
        language: .en
      )
      XCTAssertEqual(
        msgEn,
        L10n.t("historyCleanup.scanFailed", language: .en, genericEn),
        "Expected generic EN for: \(raw)"
      )
      XCTAssertFalse(msgEn.contains("Error Domain="))
      XCTAssertFalse(msgEn.contains("ECONNREFUSED"))
      XCTAssertFalse(msgEn.contains("127.0.0.1"))
      XCTAssertFalse(msgEn.contains("FORGE_DESKTOP_INTERNAL_FAKE_CODE_909"))

      let msgZh = SettingsRuntimeSection.cleanupErrorMessage(
        for: raw,
        unavailableKey: "settings.runtime.cleanupExecuteUnavailable",
        failedTemplateKey: "settings.runtime.cleanupFailed",
        language: .zhHans
      )
      XCTAssertEqual(
        msgZh,
        L10n.t("settings.runtime.cleanupFailed", language: .zhHans, genericZh),
        "Expected generic ZH for: \(raw)"
      )
    }
  }

  func testCleanupErrorMessageFallsBackOnUnmappedPlainStringWhilePresentableNoticePreservesWordBoundary() {
    let message = "PREPIPE check completed."
    XCTAssertEqual(
      SettingsRuntimeSection.cleanupErrorMessage(
        for: message,
        unavailableKey: "settings.runtime.cleanupScanUnavailable",
        failedTemplateKey: "historyCleanup.scanFailed",
        language: .en
      ),
      L10n.t("historyCleanup.scanFailed", language: .en, L10n.t("bridge.error.generic", language: .en))
    )
    XCTAssertEqual(
      SettingsRuntimeSection.cleanupErrorMessage(
        for: message,
        unavailableKey: "settings.runtime.cleanupExecuteUnavailable",
        failedTemplateKey: "settings.runtime.cleanupFailed",
        language: .zhHans
      ),
      L10n.t("settings.runtime.cleanupFailed", language: .zhHans, L10n.t("bridge.error.generic", language: .zhHans))
    )
    XCTAssertEqual(
      ForgeBridgeErrorLocalizer.presentableNotice(message, language: .en).message,
      message
    )
  }

  func testClientBrowserPreferenceStoreWritesJSONAndThrowsWhenDestinationUnwritable() throws {
    let fm = FileManager.default
    let tempDir = fm.temporaryDirectory.appendingPathComponent(
      "forge-browser-pref-test-\(UUID().uuidString)",
      isDirectory: true
    )
    defer { try? fm.removeItem(at: tempDir) }

    let targetURL = tempDir.appendingPathComponent("nested/client-browser-preference.json")
    try ForgeClientBrowserPreferenceStore.write(true, to: targetURL, fileManager: fm)
    let data1 = try Data(contentsOf: targetURL)
    let json1 = try XCTUnwrap(JSONSerialization.jsonObject(with: data1) as? [String: Bool])
    XCTAssertEqual(json1["preferClientWebView"], true)

    try ForgeClientBrowserPreferenceStore.write(false, to: targetURL, fileManager: fm)
    let data2 = try Data(contentsOf: targetURL)
    let json2 = try XCTUnwrap(JSONSerialization.jsonObject(with: data2) as? [String: Bool])
    XCTAssertEqual(json2["preferClientWebView"], false)

    let blockingFileURL = tempDir.appendingPathComponent("not-a-directory")
    try Data("x".utf8).write(to: blockingFileURL)
    let invalidURL = blockingFileURL.appendingPathComponent("client-browser-preference.json")
    XCTAssertThrowsError(
      try ForgeClientBrowserPreferenceStore.write(true, to: invalidURL, fileManager: fm)
    )
  }

  func testMcpModePreferenceStoreWritesJSONAndThrowsWhenDestinationUnwritable() throws {
    let fm = FileManager.default
    let tempDir = fm.temporaryDirectory.appendingPathComponent(
      "forge-mcp-mode-pref-test-\(UUID().uuidString)",
      isDirectory: true
    )
    defer { try? fm.removeItem(at: tempDir) }

    let targetURL = tempDir.appendingPathComponent("nested/client-mcp-mode.json")
    try ForgeMcpModePreferenceStore.write(
      enabled: true,
      updatedAt: "2026-12-28T00:00:00Z",
      to: targetURL,
      fileManager: fm
    )
    let data1 = try Data(contentsOf: targetURL)
    let json1 = try XCTUnwrap(JSONSerialization.jsonObject(with: data1) as? [String: Any])
    XCTAssertEqual(json1["mcpServiceEnabled"] as? Bool, true)
    XCTAssertEqual(json1["updatedAt"] as? String, "2026-12-28T00:00:00Z")

    try ForgeMcpModePreferenceStore.write(
      enabled: false,
      updatedAt: "2026-12-28T01:00:00Z",
      to: targetURL,
      fileManager: fm
    )
    let data2 = try Data(contentsOf: targetURL)
    let json2 = try XCTUnwrap(JSONSerialization.jsonObject(with: data2) as? [String: Any])
    XCTAssertEqual(json2["mcpServiceEnabled"] as? Bool, false)
    XCTAssertEqual(json2["updatedAt"] as? String, "2026-12-28T01:00:00Z")

    let blockingFileURL = tempDir.appendingPathComponent("not-a-directory")
    try Data("x".utf8).write(to: blockingFileURL)
    let invalidURL = blockingFileURL.appendingPathComponent("client-mcp-mode.json")
    XCTAssertThrowsError(
      try ForgeMcpModePreferenceStore.write(enabled: true, to: invalidURL, fileManager: fm)
    )
  }

  func testHistoryCleanupActionWordIsTruthfulForAllPolicies() {
    XCTAssertEqual(
      HistoryCleanupSheet.cleanupActionWord(for: "delete", language: .en),
      L10n.t("historyCleanup.delete", language: .en)
    )
    XCTAssertEqual(
      HistoryCleanupSheet.cleanupActionWord(for: "none", language: .en),
      L10n.t("historyCleanup.keepUntouched", language: .en)
    )
    XCTAssertEqual(
      HistoryCleanupSheet.cleanupActionWord(for: "archive", language: .en),
      L10n.t("historyCleanup.archive", language: .en)
    )
    XCTAssertEqual(
      HistoryCleanupSheet.cleanupActionWord(for: "none", language: .zhHans),
      L10n.t("historyCleanup.keepUntouched", language: .zhHans)
    )
  }

  func testNoFrozenLocalizedStoredArraysInNativeUI() throws {
    let uiDir = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent("Sources/ForgeNative/UI")
    let files = try FileManager.default.contentsOfDirectory(
      at: uiDir,
      includingPropertiesForKeys: nil
    ).filter { $0.pathExtension == "swift" }
    let pattern = try NSRegularExpression(
      pattern: #"private let [A-Za-z0-9_]+[^=]*=\s*\[[^\]]*L10n\.t\("#,
      options: [.dotMatchesLineSeparators]
    )
    var offenders: [String] = []
    for file in files {
      let text = try String(contentsOf: file, encoding: .utf8)
      let range = NSRange(text.startIndex..<text.endIndex, in: text)
      if pattern.firstMatch(in: text, options: [], range: range) != nil {
        offenders.append(file.lastPathComponent)
      }
    }
    XCTAssertTrue(
      offenders.isEmpty,
      "Found frozen stored L10n.t(...) arrays that won't react to language switches: \(offenders.sorted().joined(separator: ", "))"
    )
  }
}
