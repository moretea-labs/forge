import XCTest

@testable import ForgeNative

final class ForgeBridgeErrorLocalizerEdgeTests: XCTestCase {
  func testPresentableNoticeExtractsEmbeddedBridgeCodeWithPunctuation() {
    let enRaw = "Request failed (FORGE_DESKTOP_API_HTTP_429)"
    let enNotice = ForgeBridgeErrorLocalizer.presentableNotice(enRaw, language: .en)
    XCTAssertEqual(enNotice.message, "API request failed with HTTP 429.")
    XCTAssertFalse(enNotice.message.contains("FORGE_DESKTOP_"))
    XCTAssertEqual(enNotice.diagnosticDetail, enRaw)

    let zhRaw = "请求失败（FORGE_DESKTOP_API_MODELS_HTTP_502）"
    let zhNotice = ForgeBridgeErrorLocalizer.presentableNotice(zhRaw, language: .zhHans)
    XCTAssertTrue(zhNotice.message.contains("502"))
    XCTAssertFalse(zhNotice.message.contains("FORGE_DESKTOP_"))
    XCTAssertEqual(zhNotice.diagnosticDetail, zhRaw)
  }

  func testLocalizeWithDiagnosticsSuppressesNestedBridgeCodeInDetail() {
    let raw = "FORGE_DESKTOP_API_HTTP_503"
    let nested = "FORGE_DESKTOP_LOCAL_SETTINGS_READ_FAILED: FORGE_DESKTOP_INTERNAL_CAUSE"
    let cleanNotice = ForgeBridgeErrorLocalizer.localizeWithDiagnostics(raw, language: .en)
    XCTAssertEqual(cleanNotice?.message, "API request failed with HTTP 503.")
    XCTAssertEqual(cleanNotice?.diagnosticDetail, raw)

    let nestedNotice = ForgeBridgeErrorLocalizer.localizeWithDiagnostics(nested, language: .en)
    XCTAssertNotNil(nestedNotice)
    XCTAssertFalse(nestedNotice?.message.contains("FORGE_DESKTOP_") ?? true)
    XCTAssertEqual(nestedNotice?.diagnosticDetail, nested)

    let internalTokens = [
      "FORGE_NATIVE_BRIDGE_TIMEOUT",
      "FORGE_NATIVE_API_STREAM_FAILED",
      "FORGE_NATIVE_KNOWLEDGE_WRITE_UNCONFIRMED",
      "FORGE_NATIVE_COMPONENT_BLOCK_INDEX_INVALID",
      "SQLITE_BUSY",
      "ECONNREFUSED 127.0.0.1:8080",
      "ECONNRESET",
      "ETIMEDOUT",
      "ENOTFOUND api.internal",
      "EHOSTUNREACH 10.0.0.1",
      "EADDRINUSE: address already in use 127.0.0.1:4317",
      "ENOENT: no such file or directory, open '/tmp/settings.json'",
      "EACCES: permission denied '/Users/example/.forge/state.db'",
      "EPERM: operation not permitted",
      "ENOSPC: no space left on device",
      "EROFS: read-only file system",
      "ENOTDIR: not a directory",
      "EISDIR: illegal operation on a directory",
      "EBUSY: resource busy or locked",
      "EMFILE: too many open files",
      "Error Domain=NSCocoaErrorDomain Code=260",
      "NSCocoaErrorDomain Code=513",
      "NSPOSIXErrorDomain Code=13",
      "NSURLErrorDomain Code=-1004",
    ]
    for token in internalTokens {
      let wrapped = "FORGE_DESKTOP_LOCAL_SETTINGS_READ_FAILED: \(token)"
      let notice = ForgeBridgeErrorLocalizer.localizeWithDiagnostics(wrapped, language: .en)
      XCTAssertNotNil(notice)
      XCTAssertFalse(
        notice?.message.contains(token) ?? true,
        "Expected detail token to be suppressed from primary copy: \(token)"
      )
      XCTAssertEqual(notice?.diagnosticDetail, wrapped)
    }
  }

  func testNonNumericHttpStatusFallsBackToCategoryWithoutLeakingCode() {
    let apiBadStatus = "FORGE_DESKTOP_API_HTTP_BAD"
    let apiNotice = ForgeBridgeErrorLocalizer.localizeWithDiagnostics(apiBadStatus, language: .en)
    XCTAssertNotNil(apiNotice)
    XCTAssertFalse(apiNotice?.message.contains("FORGE_DESKTOP_") ?? true)
    XCTAssertFalse(apiNotice?.message.contains("BAD") ?? true)
    XCTAssertEqual(apiNotice?.diagnosticDetail, apiBadStatus)

    let modelsBadStatus = "FORGE_DESKTOP_API_MODELS_HTTP_TIMEOUT"
    let modelsNotice = ForgeBridgeErrorLocalizer.localizeWithDiagnostics(
      modelsBadStatus, language: .zhHans
    )
    XCTAssertNotNil(modelsNotice)
    XCTAssertFalse(modelsNotice?.message.contains("FORGE_DESKTOP_") ?? true)
    XCTAssertEqual(modelsNotice?.diagnosticDetail, modelsBadStatus)
  }

  func testContextualNoticeHandlesWhitespaceOnlyAndTrimsDiagnosticDetail() {
    let emptyNotice = ForgeBridgeErrorLocalizer.contextualNotice(
      "   \n\t  ",
      fallbackKey: "bridge.error.generic",
      language: .en
    )
    XCTAssertEqual(emptyNotice.message, L10n.t("bridge.error.generic", language: .en))
    XCTAssertNil(emptyNotice.diagnosticDetail)

    let padded = "  raw socket hang up  \n"
    let paddedNotice = ForgeBridgeErrorLocalizer.contextualNotice(
      padded,
      fallbackKey: "bridge.error.generic",
      language: .zhHans
    )
    XCTAssertEqual(paddedNotice.message, L10n.t("bridge.error.generic", language: .zhHans))
    XCTAssertEqual(paddedNotice.diagnosticDetail, "raw socket hang up")
  }

  func testPresentableNoticeDekernelizesBareSystemTokensWhileContextualKeepsFallbackKey() {
    let genericEn = L10n.t("bridge.error.generic", language: .en)
    let genericZh = L10n.t("bridge.error.generic", language: .zhHans)
    let specificEn = L10n.t("workspace.inbox.loadFailed", language: .en)

    let bareTokens = [
      "ENOENT: no such file or directory, open '/tmp/state.json'",
      "EACCES: permission denied",
      "ECONNREFUSED 127.0.0.1:4317",
      "EADDRINUSE: address already in use 127.0.0.1:4317",
      "SQLITE_BUSY: database is locked",
      "Error Domain=NSCocoaErrorDomain Code=260",
      "NSPOSIXErrorDomain Code=13",
      "NSURLErrorDomain Code=-1004",
    ]

    for token in bareTokens {
      let noticeEn = ForgeBridgeErrorLocalizer.presentableNotice(token, language: .en)
      XCTAssertEqual(noticeEn.message, genericEn)
      XCTAssertEqual(noticeEn.diagnosticDetail, token)

      let noticeZh = ForgeBridgeErrorLocalizer.presentableNotice(token, language: .zhHans)
      XCTAssertEqual(noticeZh.message, genericZh)
      XCTAssertEqual(noticeZh.diagnosticDetail, token)

      let contextual = ForgeBridgeErrorLocalizer.contextualNotice(
        token,
        fallbackKey: "workspace.inbox.loadFailed",
        language: .en
      )
      XCTAssertEqual(contextual.message, specificEn)
      XCTAssertEqual(contextual.diagnosticDetail, token)
    }

    let friendly = "Please reconnect and try again."
    let passthrough = ForgeBridgeErrorLocalizer.presentableNotice(friendly, language: .en)
    XCTAssertEqual(passthrough.message, friendly)
    XCTAssertNil(passthrough.diagnosticDetail)
  }

  func testPresentableNoticeDekernelizesExtendedPosixSocketAndAppleDomainTokens() {
    let genericEn = L10n.t("bridge.error.generic", language: .en)
    let genericZh = L10n.t("bridge.error.generic", language: .zhHans)
    let specificEn = L10n.t("workspace.inbox.loadFailed", language: .en)

    let extendedTokens = [
      "EIO: input/output error",
      "EEXIST: file already exists",
      "ENOTEMPTY: directory not empty",
      "ENFILE: file table overflow",
      "EPIPE: broken pipe",
      "ENETUNREACH: network is unreachable",
      "ECONNABORTED: software caused connection abort",
      "EAGAIN: resource temporarily unavailable",
      "EWOULDBLOCK: operation would block",
      "EADDRNOTAVAIL: can't assign requested address",
      "NSOSStatusErrorDomain Code=-50",
      "kCFErrorDomainCFNetwork Code=-1009",
      "WKErrorDomain error 4: TypeError: undefined is not an object",
    ]

    for token in extendedTokens {
      let noticeEn = ForgeBridgeErrorLocalizer.presentableNotice(token, language: .en)
      XCTAssertEqual(noticeEn.message, genericEn, "Expected EN generic copy for: \(token)")
      XCTAssertEqual(noticeEn.diagnosticDetail, token)

      let noticeZh = ForgeBridgeErrorLocalizer.presentableNotice(token, language: .zhHans)
      XCTAssertEqual(noticeZh.message, genericZh, "Expected ZH generic copy for: \(token)")
      XCTAssertEqual(noticeZh.diagnosticDetail, token)

      let contextual = ForgeBridgeErrorLocalizer.contextualNotice(
        token,
        fallbackKey: "workspace.inbox.loadFailed",
        language: .en
      )
      XCTAssertEqual(contextual.message, specificEn)
      XCTAssertEqual(contextual.diagnosticDetail, token)

      let wrapped = "FORGE_DESKTOP_LOCAL_SETTINGS_READ_FAILED: \(token)"
      let localized = ForgeBridgeErrorLocalizer.localizeWithDiagnostics(wrapped, language: .en)
      XCTAssertNotNil(localized)
      XCTAssertFalse(
        localized?.message.contains(token) ?? true,
        "Expected detail token to be suppressed from primary copy: \(token)"
      )
      XCTAssertEqual(localized?.diagnosticDetail, wrapped)
    }

    // Substrings embedded inside ordinary identifiers must not false-positive.
    let safeMessages = [
      "MEIO configuration saved.",
      "PREPIPE check completed.",
      "Unable to save MYEEXIST flag.",
    ]
    for msg in safeMessages {
      let notice = ForgeBridgeErrorLocalizer.presentableNotice(msg, language: .en)
      XCTAssertEqual(notice.message, msg)
      XCTAssertNil(notice.diagnosticDetail)
    }
  }
}
