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
}
