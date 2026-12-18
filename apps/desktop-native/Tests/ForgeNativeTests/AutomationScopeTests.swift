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

  @MainActor
  func testSameScheduleIDsInDifferentRepositoriesRemainDistinct() async throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    let data = ["schedules": [["scheduleId": "daily", "updatedAt": "v1"]]]
    let first = try XCTUnwrap(NativeWorkspace.projectScheduleRows(data, repoId: "A").first)
    let second = try XCTUnwrap(NativeWorkspace.projectScheduleRows(data, repoId: "B").first)
    XCTAssertNotEqual(first.id, second.id)
    model.repoId = "B"
    model.page = .schedule
    model.schedulesRepoId = "B"
    model.schedules = [second]
    XCTAssertFalse(model.canControlSchedule(first, expectedRepoId: "B"))
    XCTAssertTrue(model.canControlSchedule(second, expectedRepoId: "B"))
    let rejected = await model.controlScheduleForBot(first, action: .pause)
    XCTAssertNotNil(rejected)
    XCTAssertFalse(model.schedulesLoading)
  }

  func testAutomationOwnsSchedules() {
    XCTAssertEqual(AutomationTab.allCases, [.workflows, .schedules])
    XCTAssertEqual(DetaillessDestination.workflows.title, L10n.t("nav.workflows"))
    XCTAssertEqual(L10n.t("nav.workflows", language: .zhHans), "自动化")
    XCTAssertEqual(L10n.t("nav.workflows", language: .en), "Automation")
    XCTAssertEqual(ActivityFilterTab.allCases, [.all, .running, .needsMe, .ended])
  }
}
