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

  func testGlobalProjectionPreservesPriorityRepositoryAssigneeAndReconcileRequired() throws {
    let highRec = try XCTUnwrap(
      NativeWorkspace.globalActivityRecord([
        "requirementId": "r-high", "title": "High task", "state": "open", "status": "planned",
        "priority": "high", "repoId": "repo-1", "assignee": "product-builder",
        "reconcileRequired": true,
      ]))
    let urgentRec = try XCTUnwrap(
      NativeWorkspace.globalActivityRecord([
        "requirementId": "r-urgent", "title": "Urgent task", "state": "open", "status": "active",
        "priority": "urgent", "repoId": "repo-2",
      ]))
    let normalRec = try XCTUnwrap(
      NativeWorkspace.globalActivityRecord([
        "requirementId": "r-normal", "title": "Normal task", "state": "open", "status": "planned",
        "priority": "normal",
      ]))
    let items = DetaillessActivityProjectionEngine.build(
      records: [highRec, urgentRec, normalRec], autopilotStatuses: [:],
      projectName: nil, projectNames: [:], repositoryNames: ["repo-1": "Forge", "repo-2": "Avela"]
    )
    let byID = Dictionary(uniqueKeysWithValues: items.map { ($0.requirementId, $0) })
    XCTAssertEqual(byID["r-high"]?.priority, "high")
    XCTAssertEqual(byID["r-high"]?.repositoryId, "repo-1")
    XCTAssertEqual(byID["r-high"]?.assignee, "product-builder")
    XCTAssertEqual(byID["r-high"]?.reconcileRequired, true)
    XCTAssertEqual(byID["r-urgent"]?.priority, "urgent")
    XCTAssertEqual(byID["r-urgent"]?.repositoryId, "repo-2")
  }
}
