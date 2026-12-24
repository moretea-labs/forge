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
  }
}
