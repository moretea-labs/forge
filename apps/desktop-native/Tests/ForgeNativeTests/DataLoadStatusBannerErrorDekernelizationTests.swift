import XCTest

@testable import ForgeNative

final class DataLoadStatusBannerErrorDekernelizationTests: XCTestCase {
  func testDiagnosticsMessageDekernelizesInternalCodesAndPreservesLocalizedCopy() {
    let genericEn = L10n.t("bridge.error.generic", language: .en)
    let genericZh = L10n.t("bridge.error.generic", language: .zhHans)

    let fsErr = DataLoadStatusBanner.diagnosticsMessage(
      for: "ENOENT: no such file or directory, open '/tmp/internal/state.json'",
      language: .en
    )
    XCTAssertEqual(fsErr, genericEn)
    XCTAssertFalse(fsErr.contains("ENOENT"))
    XCTAssertFalse(fsErr.contains("state.json"))

    let timeoutErr = DataLoadStatusBanner.diagnosticsMessage(
      for: "FORGE_DESKTOP_TIMEOUT",
      language: .en
    )
    XCTAssertFalse(timeoutErr.contains("FORGE_DESKTOP_TIMEOUT"))
    XCTAssertFalse(timeoutErr.isEmpty)

    let unknownCodeErr = DataLoadStatusBanner.diagnosticsMessage(
      for: "FORGE_DESKTOP_INTERNAL_FAKE_CODE_909",
      language: .zhHans
    )
    XCTAssertEqual(unknownCodeErr, genericZh)
    XCTAssertFalse(unknownCodeErr.contains("FORGE_DESKTOP_INTERNAL_FAKE_CODE_909"))

    let wrappedCodeErr = DataLoadStatusBanner.diagnosticsMessage(
      for: "Request failed (FORGE_NATIVE_BRIDGE_UNKNOWN_909)",
      language: .en
    )
    XCTAssertEqual(wrappedCodeErr, genericEn)
    XCTAssertFalse(wrappedCodeErr.contains("FORGE_NATIVE_BRIDGE_UNKNOWN_909"))

    let alreadyLocalized = "Unable to reach the local service right now."
    XCTAssertEqual(
      DataLoadStatusBanner.diagnosticsMessage(for: alreadyLocalized, language: .en),
      alreadyLocalized
    )

    for code in ["EACCES", "EPERM", "EISDIR", "ENOTDIR", "EIO", "EROFS", "ENOSPC", "EMFILE", "EBUSY"] {
      let msg = DataLoadStatusBanner.diagnosticsMessage(
        for: "\(code): system failure at '/tmp/internal/file'",
        language: .en
      )
      XCTAssertEqual(msg, genericEn)
      XCTAssertFalse(msg.contains(code))
      XCTAssertFalse(msg.contains("/tmp/internal/file"))
    }
  }

  func testDiagnosticsMessageDekernelizesSocketCodesFoundationDomainsAndBlankInput() {
    let genericEn = L10n.t("bridge.error.generic", language: .en)
    let genericZh = L10n.t("bridge.error.generic", language: .zhHans)

    for raw in [
      "connect ECONNREFUSED 127.0.0.1:4318",
      "read ECONNRESET from local socket",
      "request failed (ETIMEDOUT)",
      "EADDRINUSE: address already in use :::4318",
      "Error Domain=NSCocoaErrorDomain Code=260 \"The file couldn't be opened.\"",
      "Error Domain=NSPOSIXErrorDomain Code=13 \"Permission denied\"",
      "NSURLErrorDomain error -1004",
      "   \n\t  ",
    ] {
      let msgEn = DataLoadStatusBanner.diagnosticsMessage(for: raw, language: .en)
      XCTAssertEqual(msgEn, genericEn, "Expected generic EN for: \(raw)")
      XCTAssertFalse(msgEn.contains("Error Domain="))
      XCTAssertFalse(msgEn.contains("ECONNREFUSED"))
      XCTAssertFalse(msgEn.contains("127.0.0.1"))

      let msgZh = DataLoadStatusBanner.diagnosticsMessage(for: raw, language: .zhHans)
      XCTAssertEqual(msgZh, genericZh, "Expected generic ZH for: \(raw)")
    }

    let alreadyLocalizedZh = "暂时无法连接本地服务，请稍后重试。"
    XCTAssertEqual(
      DataLoadStatusBanner.diagnosticsMessage(for: alreadyLocalizedZh, language: .zhHans),
      alreadyLocalizedZh
    )
  }

  func testDiagnosticsMessageDekernelizesExtendedPosixSocketSqliteAndAppleDomains() {
    let genericEn = L10n.t("bridge.error.generic", language: .en)
    let genericZh = L10n.t("bridge.error.generic", language: .zhHans)

    for raw in [
      "ECONNABORTED: software caused connection abort",
      "read failed with errno=EAGAIN",
      "socket non-blocking EWOULDBLOCK",
      "bind EADDRNOTAVAIL 127.0.0.1:4318",
      "EPIPE: broken pipe",
      "ENETUNREACH: network is unreachable",
      "NSOSStatusErrorDomain Code=-50",
      "kCFErrorDomainCFNetwork Code=-1009",
      "WKErrorDomain error 1",
      "SQLITE_BUSY: database is locked",
    ] {
      let msgEn = DataLoadStatusBanner.diagnosticsMessage(for: raw, language: .en)
      XCTAssertEqual(msgEn, genericEn, "Expected generic EN for: \(raw)")
      let msgZh = DataLoadStatusBanner.diagnosticsMessage(for: raw, language: .zhHans)
      XCTAssertEqual(msgZh, genericZh, "Expected generic ZH for: \(raw)")
    }

    // Short POSIX tokens must not false-positive inside ordinary words.
    for safeWord in [
      "REGION sync completed",
      "PREPIPE validation completed.",
      "MEIO configuration saved.",
      "MYEEXIST record preserved.",
    ] {
      for language in [ForgeAppLanguage.en, ForgeAppLanguage.zhHans] {
        XCTAssertEqual(
          DataLoadStatusBanner.diagnosticsMessage(for: safeWord, language: language),
          safeWord
        )
      }
    }
  }

  func testPluginManagementLoadErrorMessageDekernelizesPosixFilesystemCodes() {
    let loadFailedEn = L10n.t("workspace.extensions.loadListFailed", language: .en)
    let loadFailedZh = L10n.t("workspace.extensions.loadListFailed", language: .zhHans)

    for code in ["ENOENT", "EACCES", "EPERM", "EISDIR", "ENOTDIR", "EIO", "EROFS", "ENOSPC", "EMFILE", "EBUSY"] {
      let bareMsg = NativeWorkspace.pluginManagementLoadErrorMessage(code, language: .en)
      XCTAssertEqual(bareMsg, loadFailedEn)
      XCTAssertFalse(bareMsg.contains(code))

      let detailMsg = NativeWorkspace.pluginManagementLoadErrorMessage(
        "\(code): failed accessing '/Users/internal/plugins.json'",
        language: .zhHans
      )
      XCTAssertEqual(detailMsg, loadFailedZh)
      XCTAssertFalse(detailMsg.contains(code))
      XCTAssertFalse(detailMsg.contains("plugins.json"))
    }
  }
}
