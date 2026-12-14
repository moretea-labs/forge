import XCTest

@testable import ForgeNative

final class AutomationScopeTests: XCTestCase {
  @MainActor
  func testControlRequiresTheVisibleRepositoryAndLatestReadback() throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    let item = try XCTUnwrap(
      NativeWorkspace.projectScheduleRows([
        "schedules": [["scheduleId": "s", "enabled": true, "updatedAt": "v1"]]
      ]).first)
    model.page = .schedule
    model.repoId = "one"
    model.schedulesRepoId = "one"
    model.schedules = [item]
    XCTAssertTrue(model.canControlSchedule(item, expectedRepoId: "one"))
    model.repoId = "two"
    XCTAssertFalse(model.canControlSchedule(item, expectedRepoId: "one"))
    XCTAssertFalse(model.canControlSchedule(item, expectedRepoId: "two"))
    model.schedulesRepoId = "two"
    XCTAssertFalse(model.canControlSchedule(item, expectedRepoId: "one"))
    model.schedulesError = "unknown outcome"
    XCTAssertFalse(model.canControlSchedule(item, expectedRepoId: "two"))
    model.schedulesError = nil
    model.schedulesReadLoading = true
    XCTAssertFalse(model.canControlSchedule(item, expectedRepoId: "two"))
    model.schedulesReadLoading = false
    model.schedules = NativeWorkspace.projectScheduleRows([
      "schedules": [["scheduleId": "s", "enabled": true, "updatedAt": "v2"]]
    ])
    XCTAssertFalse(model.canControlSchedule(item, expectedRepoId: "two"))
  }

  func testAutomationOwnsSchedules() {
    XCTAssertEqual(AutomationTab.allCases, [.workflows, .schedules])
    XCTAssertEqual(DetaillessDestination.workflows.title, "自动化")
    XCTAssertEqual(ActivityFilterTab.allCases, [.all, .running, .decision, .delivered])
  }
}
