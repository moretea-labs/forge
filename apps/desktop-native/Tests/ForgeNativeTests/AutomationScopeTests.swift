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
    XCTAssertEqual(L10n.t("nav.workflows", language: .zhHans), "飞轮")
    XCTAssertEqual(L10n.t("nav.workflows", language: .en), "Flywheel")
    XCTAssertEqual(ActivityFilterTab.allCases, [.all, .running, .needsMe, .ended])
  }

  func testScheduleEditorAllowsNonWorkflowSchedulesWithoutWorkflowId() {
    XCTAssertFalse(
      ProjectScheduleEditorSheet.canSaveSchedule(
        isWorkflowSchedule: true,
        workflowId: "",
        triggerType: "interval",
        everyMinutesText: "60",
        cronExpression: "",
        isSaving: false
      )
    )
    XCTAssertTrue(
      ProjectScheduleEditorSheet.canSaveSchedule(
        isWorkflowSchedule: false,
        workflowId: "",
        triggerType: "interval",
        everyMinutesText: "30",
        cronExpression: "",
        isSaving: false
      )
    )
    XCTAssertFalse(
      ProjectScheduleEditorSheet.canSaveSchedule(
        isWorkflowSchedule: false,
        workflowId: "",
        triggerType: "interval",
        everyMinutesText: "0",
        cronExpression: "",
        isSaving: false
      )
    )
    XCTAssertFalse(
      ProjectScheduleEditorSheet.canSaveSchedule(
        isWorkflowSchedule: false,
        workflowId: "",
        triggerType: "cron",
        everyMinutesText: "30",
        cronExpression: "   ",
        isSaving: false
      )
    )
    XCTAssertTrue(
      ProjectScheduleEditorSheet.canSaveSchedule(
        isWorkflowSchedule: false,
        workflowId: "",
        triggerType: "cron",
        everyMinutesText: "",
        cronExpression: "0 9 * * *",
        isSaving: false
      )
    )
    XCTAssertTrue(
      ProjectScheduleEditorSheet.canSaveSchedule(
        isWorkflowSchedule: false,
        workflowId: "",
        triggerType: "manual",
        everyMinutesText: "",
        cronExpression: "",
        isSaving: false
      )
    )
  }

  func testMergeRefreshedSchedulesSupportsSingleRepoAndBotMultiRepoModes() throws {
    let repoAOld = try XCTUnwrap(
      AutomationWorkspaceStore.projectScheduleRows([
        "schedules": [["scheduleId": "s1", "name": "Old A", "enabled": true, "revision": 1, "consecutiveFailures": 2, "lastOccurrenceId": "occ-1", "lastObservationStatus": "changed"]]
      ], repoId: "repoA").first
    )
    XCTAssertEqual(repoAOld.revision, 1)
    XCTAssertEqual(repoAOld.consecutiveFailures, 2)
    XCTAssertEqual(repoAOld.lastOccurrenceId, "occ-1")
    XCTAssertEqual(repoAOld.lastObservationStatus, "changed")

    let repoB = try XCTUnwrap(
      AutomationWorkspaceStore.projectScheduleRows([
        "schedules": [["scheduleId": "s2", "name": "Repo B", "enabled": true]]
      ], repoId: "repoB").first
    )
    let repoANew = try XCTUnwrap(
      AutomationWorkspaceStore.projectScheduleRows([
        "schedules": [["scheduleId": "s1", "name": "Updated A", "enabled": false]]
      ], repoId: "repoA").first
    )

    // Bot multi-repo mode (scopedRepoId == nil) merges refreshed repoA while preserving repoB
    let mergedBot = AutomationWorkspaceStore.mergeRefreshedSchedules(
      existing: [repoAOld, repoB],
      refreshed: [repoANew],
      repoId: "repoA",
      scopedRepoId: nil
    )
    XCTAssertEqual(mergedBot.map(\.name), ["Updated A", "Repo B"])

    // Single-repo mode replaces current repo list directly
    let mergedSingle = AutomationWorkspaceStore.mergeRefreshedSchedules(
      existing: [repoAOld],
      refreshed: [repoANew],
      repoId: "repoA",
      scopedRepoId: "repoA"
    )
    XCTAssertEqual(mergedSingle.map(\.name), ["Updated A"])

    // Unrelated scoped repo leaves existing list untouched
    let ignored = AutomationWorkspaceStore.mergeRefreshedSchedules(
      existing: [repoB],
      refreshed: [repoANew],
      repoId: "repoA",
      scopedRepoId: "repoB"
    )
    XCTAssertEqual(ignored.map(\.name), ["Repo B"])
  }
}
