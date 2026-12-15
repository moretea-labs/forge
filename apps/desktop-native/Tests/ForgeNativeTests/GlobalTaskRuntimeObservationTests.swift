import XCTest

@testable import ForgeNative

final class GlobalTaskRuntimeObservationTests: XCTestCase {
  private func payload(repo: String? = "repo-a") -> [String: Any] {
    var requirement: [String: Any] = [
      "requirementId": "REQ-a", "revision": 7, "title": "Task", "status": "active",
      "state": "active",
    ]
    if let repo { requirement["repoId"] = repo }
    var response: [String: Any] = [
      "requirementId": "REQ-a", "requirementRevision": 7,
      "requirementDetail": ["requirement": requirement],
      "scope": repo == nil ? "standalone" : "repository",
    ]
    if let repo {
      response["repoId"] = repo
      response["checkoutId"] = "checkout-a"
      response["status"] =
        [
          "requirementRevision": 7, "runtimeActive": false, "providerReady": false,
        ] as [String: Any]
    }
    return response
  }

  func testProviderUnavailableIsNotRunning() throws {
    let value = try XCTUnwrap(
      NativeWorkspace.globalTaskRuntimeObservation(payload(), requirementId: "REQ-a"))
    XCTAssertEqual(value.repoId, "repo-a")
    XCTAssertEqual(value.status?.runtimeActive, false)
    XCTAssertEqual(value.status?.providerReady, false)
    XCTAssertTrue(value.summary.contains("模型服务未就绪"))
  }

  func testRejectsMismatchedScopeRevisionAndUnidentifiedActiveRun() {
    var value = payload()
    XCTAssertNil(NativeWorkspace.globalTaskRuntimeObservation(value, requirementId: "REQ-b"))
    value["repoId"] = "repo-b"
    XCTAssertNil(NativeWorkspace.globalTaskRuntimeObservation(value, requirementId: "REQ-a"))
    value = payload()
    value["status"] = ["requirementRevision": 8, "runtimeActive": false, "providerReady": true]
    XCTAssertNil(NativeWorkspace.globalTaskRuntimeObservation(value, requirementId: "REQ-a"))
    value["status"] = ["requirementRevision": 7, "runtimeActive": true, "providerReady": true]
    XCTAssertNil(NativeWorkspace.globalTaskRuntimeObservation(value, requirementId: "REQ-a"))
  }

  func testStandaloneDoesNotInheritCurrentRepository() throws {
    let value = try XCTUnwrap(
      NativeWorkspace.globalTaskRuntimeObservation(payload(repo: nil), requirementId: "REQ-a"))
    XCTAssertNil(value.repoId)
    XCTAssertNil(value.checkoutId)
    XCTAssertNil(value.status)
  }
}
