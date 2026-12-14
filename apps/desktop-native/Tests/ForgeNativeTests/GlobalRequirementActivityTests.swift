import XCTest

@testable import ForgeNative

final class GlobalRequirementActivityTests: XCTestCase {
  func testGlobalProjectionKeepsProjectIdentityAndStandaloneTasks() throws {
    let first = try XCTUnwrap(
      NativeWorkspace.globalActivityRecord([
        "requirementId": "r-a", "title": "A", "state": "open", "status": "active",
        "projectId": "a", "autopilotRun": ["status": "running"],
      ]))
    let second = try XCTUnwrap(
      NativeWorkspace.globalActivityRecord([
        "requirementId": "r-b", "title": "B", "state": "open", "status": "planned",
        "projectId": "b",
      ]))
    let legacy = try XCTUnwrap(
      NativeWorkspace.globalActivityRecord([
        "requirementId": "r-legacy", "state": "open", "status": "planned",
        "repoId": "legacy-repo",
      ]))
    let standalone = try XCTUnwrap(
      NativeWorkspace.globalActivityRecord([
        "requirementId": "r-c", "title": "C", "state": "open", "status": "planned",
      ]))
    let items = DetaillessActivityProjectionEngine.build(
      records: [first, second, standalone, legacy], autopilotStatuses: [:],
      projectName: "must not be used", projectNames: ["a": "Project A", "b": "Project B"]
    )
    let byID = Dictionary(uniqueKeysWithValues: items.map { ($0.requirementId, $0) })
    XCTAssertEqual(byID["r-a"]?.projectName, "Project A")
    XCTAssertEqual(byID["r-b"]?.projectName, "Project B")
    XCTAssertNil(byID["r-c"]?.projectName)
    XCTAssertEqual(byID["r-a"]?.status, .unknown)
    XCTAssertEqual(byID["r-a"]?.actuallyRunning, false)
    XCTAssertEqual(byID["r-legacy"]?.projectName, "项目归属待核对")
    XCTAssertEqual(items.count, 4)
  }

  func testGlobalProjectionRetainsParentAndRecoveryFactsWithoutInventingTaskCompletion() throws {
    let child = try XCTUnwrap(
      NativeWorkspace.globalActivityRecord([
        "requirementId": "child", "state": "open", "status": "active",
        "parentRequirementId": "parent",
        "autopilotRun": ["status": "succeeded", "processReconciliationPending": true],
      ]))
    XCTAssertEqual(child.parentRequirementId, "parent")
    let state = DetaillessActivityProjectionEngine.deriveStatus(record: child, autopilot: nil)
    XCTAssertEqual(state.status, .unknown)
    XCTAssertTrue(state.requirementActive)
    XCTAssertFalse(state.actuallyRunning)
    XCTAssertNil(NativeWorkspace.globalActivityRecord(["title": "invalid"]))
  }
}
