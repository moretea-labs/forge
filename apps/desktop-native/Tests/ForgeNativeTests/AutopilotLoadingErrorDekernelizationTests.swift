import XCTest

@testable import ForgeNative

final class AutopilotLoadingErrorDekernelizationTests: XCTestCase {
  func testAutopilotStatusPayloadErrorDekernelizesStringAndDictErrors() {
    let enFallback = L10n.t("workspace.autopilotLoading.readFailed", language: .en)
    let zhFallback = L10n.t("workspace.autopilotLoading.readFailed", language: .zhHans)

    XCTAssertNil(NativeWorkspace.autopilotStatusPayloadError(nil, language: .en))
    XCTAssertNil(NativeWorkspace.autopilotStatusPayloadError("   ", language: .en))

    let fsErr = NativeWorkspace.autopilotStatusPayloadError(
      "ENOENT: no such file or directory, open '/tmp/internal/autopilot.json'",
      language: .en
    )
    XCTAssertEqual(fsErr, enFallback)
    XCTAssertFalse(fsErr?.contains("ENOENT") ?? true)
    XCTAssertFalse(fsErr?.contains("autopilot.json") ?? true)

    let timeoutErr = NativeWorkspace.autopilotStatusPayloadError(
      "FORGE_DESKTOP_TIMEOUT",
      language: .en
    )
    XCTAssertNotNil(timeoutErr)
    XCTAssertFalse(timeoutErr?.contains("FORGE_DESKTOP_TIMEOUT") ?? true)

    let dictCodeErr = NativeWorkspace.autopilotStatusPayloadError(
      ["code": "FORGE_DESKTOP_INTERNAL_FAKE_CODE_777"],
      language: .zhHans
    )
    XCTAssertEqual(dictCodeErr, L10n.t("bridge.error.generic", language: .zhHans))
    XCTAssertFalse(dictCodeErr?.contains("FORGE_DESKTOP_INTERNAL_FAKE_CODE_777") ?? true)

    let dictMsgErr = NativeWorkspace.autopilotStatusPayloadError(
      ["message": "EACCES: permission denied '/Users/example/.forge/state.db'"],
      language: .zhHans
    )
    XCTAssertEqual(dictMsgErr, zhFallback)
    XCTAssertFalse(dictMsgErr?.contains("EACCES") ?? true)

    let emptyDictErr = NativeWorkspace.autopilotStatusPayloadError([:] as [String: Any], language: .en)
    XCTAssertEqual(emptyDictErr, enFallback)

    let plainErr = NativeWorkspace.autopilotStatusPayloadError(
      "Status readback is temporarily unavailable.",
      language: .en
    )
    XCTAssertEqual(plainErr, enFallback)
  }

  func testAutopilotStatusPayloadErrorDekernelizesSocketPosixFoundationAndWrappedUnknownCodes() {
    let enFallback = L10n.t("workspace.autopilotLoading.readFailed", language: .en)
    let zhFallback = L10n.t("workspace.autopilotLoading.readFailed", language: .zhHans)

    for raw in [
      "connect ECONNREFUSED 127.0.0.1:4318",
      "read ECONNRESET from local socket",
      "request failed (ETIMEDOUT)",
      "EADDRINUSE: address already in use :::4318",
      "EACCES: permission denied '/tmp/internal/autopilot.json'",
      "EPERM: operation not permitted",
      "Error Domain=NSCocoaErrorDomain Code=260 \"The file couldn't be opened.\"",
      "Error Domain=NSPOSIXErrorDomain Code=13 \"Permission denied\"",
      "NSURLErrorDomain error -1004",
      "EPIPE: broken pipe",
      "ENETUNREACH: network is unreachable",
      "ECONNABORTED: software caused connection abort",
      "EWOULDBLOCK: resource temporarily unavailable",
      "EADDRNOTAVAIL: cannot assign requested address",
      "NSOSStatusErrorDomain Code=-50",
      "kCFErrorDomainCFNetwork Code=-1009",
      "WKErrorDomain error 4: TypeError: undefined is not an object",
    ] {
      let strEn = NativeWorkspace.autopilotStatusPayloadError(raw, language: .en)
      XCTAssertEqual(strEn, enFallback, "Expected EN fallback for string: \(raw)")
      XCTAssertFalse(strEn?.contains("Error Domain=") ?? true)
      XCTAssertFalse(strEn?.contains("ECONNREFUSED") ?? true)
      XCTAssertFalse(strEn?.contains("127.0.0.1") ?? true)

      let dictZh = NativeWorkspace.autopilotStatusPayloadError(["message": raw], language: .zhHans)
      XCTAssertEqual(dictZh, zhFallback, "Expected ZH fallback for dict message: \(raw)")
      XCTAssertFalse(dictZh?.contains("Error Domain=") ?? true)
      XCTAssertFalse(dictZh?.contains("ECONNREFUSED") ?? true)
    }

    let wrappedUnknownEn = NativeWorkspace.autopilotStatusPayloadError(
      "Request failed (FORGE_DESKTOP_INTERNAL_FAKE_CODE_909)",
      language: .en
    )
    XCTAssertEqual(wrappedUnknownEn, L10n.t("bridge.error.generic", language: .en))
    XCTAssertFalse(wrappedUnknownEn?.contains("FORGE_DESKTOP_INTERNAL_FAKE_CODE_909") ?? true)

    let wrappedUnknownDictZh = NativeWorkspace.autopilotStatusPayloadError(
      ["code": "Wrapper: FORGE_DESKTOP_INTERNAL_FAKE_CODE_909"],
      language: .zhHans
    )
    XCTAssertEqual(wrappedUnknownDictZh, L10n.t("bridge.error.generic", language: .zhHans))
    XCTAssertFalse(wrappedUnknownDictZh?.contains("FORGE_DESKTOP_INTERNAL_FAKE_CODE_909") ?? true)

    XCTAssertEqual(
      NativeWorkspace.autopilotStatusPayloadError(["message": "   \n\t  "], language: .en),
      enFallback
    )
    XCTAssertEqual(
      NativeWorkspace.autopilotStatusPayloadError(["code": "   "], language: .zhHans),
      zhFallback
    )

    // Short POSIX tokens inside ordinary identifiers must not be treated as raw kernel errors
    // by presentableNotice, while contextual autopilotStatusPayloadError keeps its fallback key.
    for safeMessage in [
      "PREPIPE validation completed.",
      "MEIO configuration saved.",
      "MYEEXIST record preserved.",
    ] {
      for language in [ForgeAppLanguage.en, ForgeAppLanguage.zhHans] {
        let presentable = ForgeBridgeErrorLocalizer.presentableNotice(safeMessage, language: language)
        XCTAssertEqual(presentable.message, safeMessage)
        XCTAssertNil(presentable.diagnosticDetail)
      }
      XCTAssertEqual(
        NativeWorkspace.autopilotStatusPayloadError(safeMessage, language: .en),
        enFallback
      )
      XCTAssertEqual(
        NativeWorkspace.autopilotStatusPayloadError(safeMessage, language: .zhHans),
        zhFallback
      )
    }
  }
}
