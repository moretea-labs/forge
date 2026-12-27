import XCTest

@testable import ForgeNative

final class ForgeDesktopServicesLifecycleTests: XCTestCase {
  private struct DummyError: LocalizedError {
    let message: String
    var errorDescription: String? { message }
  }

  @MainActor
  func testStartBrowserRpcServerReturnsNilOnSuccess() async {
    var surfaced: String?
    let returned = await ForgeDesktopLifecycleHelper.startBrowserRpcServer(
      start: {},
      setError: { surfaced = $0 },
      hasExistingError: { surfaced != nil }
    )
    XCTAssertNil(returned)
    XCTAssertNil(surfaced)
  }

  @MainActor
  func testStartBrowserRpcServerSurfacesErrorWhenNoExistingError() async {
    var surfaced: String?
    let returned = await ForgeDesktopLifecycleHelper.startBrowserRpcServer(
      start: { throw DummyError(message: "Address already in use") },
      setError: { surfaced = $0 },
      hasExistingError: { surfaced != nil }
    )
    XCTAssertNotNil(returned)
    XCTAssertEqual(surfaced, returned)
  }

  @MainActor
  func testStartBrowserRpcServerDoesNotOverwriteExistingError() async {
    var surfaced: String? = "Existing critical error"
    let returned = await ForgeDesktopLifecycleHelper.startBrowserRpcServer(
      start: { throw DummyError(message: "Address already in use") },
      setError: { surfaced = $0 },
      hasExistingError: { surfaced != nil }
    )
    XCTAssertNotNil(returned)
    XCTAssertEqual(surfaced, "Existing critical error")
  }

  func testPersistSnapshotOnTerminateReturnsTrueOnSuccess() async {
    let ok = await ForgeDesktopLifecycleHelper.persistSnapshotOnTerminate {}
    XCTAssertTrue(ok)
  }

  func testPersistSnapshotOnTerminateReturnsFalseWhenThrowing() async {
    let ok = await ForgeDesktopLifecycleHelper.persistSnapshotOnTerminate {
      throw DummyError(message: "Disk full")
    }
    XCTAssertFalse(ok)
  }
}
