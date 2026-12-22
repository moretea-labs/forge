import Combine
import XCTest

@testable import ForgeNative

final class TaskStatusSemanticsTests: XCTestCase {
  func testThreeDimensionalStatusSeparatesExecutionFromUserResponsibility() {
    let running = TaskSemanticDimensions.derive(status: .running)
    XCTAssertEqual(running.goalLifecycle, .active)
    XCTAssertEqual(running.executionState, .running)
    XCTAssertEqual(running.userResponsibility, .none)
    XCTAssertEqual(running.primaryStatusLabel, "执行中")

    let waitingDecision = TaskSemanticDimensions.derive(status: .waitingDecision)
    XCTAssertEqual(waitingDecision.goalLifecycle, .active)
    XCTAssertEqual(waitingDecision.executionState, .paused)
    XCTAssertEqual(waitingDecision.userResponsibility, .needsDecision)
    XCTAssertEqual(waitingDecision.primaryStatusLabel, "需要确认")

    let paused = TaskSemanticDimensions.derive(status: .paused)
    XCTAssertEqual(paused.executionState, .paused)
    XCTAssertEqual(paused.userResponsibility, .none)

    let failed = TaskSemanticDimensions.derive(status: .failed)
    XCTAssertEqual(failed.executionState, .failed)
    XCTAssertEqual(failed.userResponsibility, .none)

    let waitingAcceptance = TaskSemanticDimensions.derive(
      status: .idleRequirement, hasEvidence: true, hasUnfinishedCriteria: false
    )
    XCTAssertEqual(waitingAcceptance.goalLifecycle, .active)
    XCTAssertEqual(waitingAcceptance.userResponsibility, .waitingAcceptance)
    XCTAssertEqual(waitingAcceptance.primaryStatusLabel, "等待验收")

    let decisionWithEvidence = TaskSemanticDimensions.derive(
      status: .waitingDecision, hasEvidence: true, hasUnfinishedCriteria: false
    )
    XCTAssertEqual(decisionWithEvidence.goalLifecycle, .active)
    XCTAssertEqual(decisionWithEvidence.executionState, .paused)
    XCTAssertEqual(decisionWithEvidence.userResponsibility, .waitingAcceptance)
    XCTAssertEqual(decisionWithEvidence.primaryStatusLabel, "等待验收")
  }

  func testFiltersAlignWithKernelStatesAndRouteFailuresToNeedsMe() {
    let decision = TaskSemanticDimensions.derive(status: .waitingDecision)
    let paused = TaskSemanticDimensions.derive(status: .paused)
    let failed = TaskSemanticDimensions.derive(status: .failed)
    let blocked = TaskSemanticDimensions.derive(status: .blocked)
    let queued = TaskSemanticDimensions.derive(status: .queued)
    let running = TaskSemanticDimensions.derive(status: .running)
    let completed = TaskSemanticDimensions.derive(status: .delivered)
    let cancelled = TaskSemanticDimensions.derive(status: .cancelled)

    XCTAssertTrue(TaskWorkspaceFilter.needsMe.matches(decision))
    XCTAssertTrue(TaskWorkspaceFilter.needsMe.matches(failed))
    XCTAssertTrue(TaskWorkspaceFilter.needsMe.matches(blocked))
    XCTAssertFalse(TaskWorkspaceFilter.needsMe.matches(paused))

    XCTAssertTrue(TaskWorkspaceFilter.waiting.matches(queued))
    XCTAssertTrue(TaskWorkspaceFilter.waiting.matches(paused))
    XCTAssertFalse(TaskWorkspaceFilter.waiting.matches(failed))

    XCTAssertTrue(TaskWorkspaceFilter.running.matches(running))
    XCTAssertTrue(TaskWorkspaceFilter.ended.matches(completed))
    XCTAssertTrue(TaskWorkspaceFilter.ended.matches(cancelled))
  }

  func testStateDrivenActionPlanAdaptsToTaskState() {
    let idlePlan = TaskActionPlan.forDimensions(
      TaskSemanticDimensions.derive(status: .idleRequirement))
    XCTAssertEqual(idlePlan.primary.kind, .startExecution)
    XCTAssertEqual(idlePlan.secondary.kind, .editGoal)

    let runningPlan = TaskActionPlan.forDimensions(TaskSemanticDimensions.derive(status: .running))
    XCTAssertEqual(runningPlan.primary.kind, .viewProgress)
    XCTAssertEqual(runningPlan.secondary.kind, .pauseExecution)

    let decisionPlan = TaskActionPlan.forDimensions(
      TaskSemanticDimensions.derive(status: .waitingDecision))
    XCTAssertEqual(decisionPlan.primary.kind, .handleDecision)
    XCTAssertEqual(decisionPlan.secondary.kind, .viewContext)

    let failedPlan = TaskActionPlan.forDimensions(TaskSemanticDimensions.derive(status: .failed))
    XCTAssertEqual(failedPlan.primary.kind, .retryExecution)
    XCTAssertEqual(failedPlan.secondary.kind, .viewFailureReason)

    let acceptancePlan = TaskActionPlan.forDimensions(
      TaskSemanticDimensions.derive(
        status: .idleRequirement, hasEvidence: true, hasUnfinishedCriteria: false)
    )
    XCTAssertEqual(acceptancePlan.primary.kind, .reviewDeliverables)
    XCTAssertEqual(acceptancePlan.secondary.kind, .requestChanges)
  }

  func testProjectIdSanitizerBlocksInternalHexIdsAndResolvesNames() {
    XCTAssertTrue(TaskProjectNameSanitizer.looksLikeInternalId("project_270bd126164592acfdc96bca"))
    XCTAssertTrue(
      TaskProjectNameSanitizer.looksLikeInternalId("repo_" + "0123456789abcdef01234567"))
    XCTAssertFalse(TaskProjectNameSanitizer.looksLikeInternalId("Forge"))

    let hidden = TaskProjectNameSanitizer.displayName(
      rawProjectId: "project_270bd126164592acfdc96bca",
      semanticProjectNames: [:]
    )
    XCTAssertNil(hidden)

    let resolved = TaskProjectNameSanitizer.displayName(
      rawProjectId: "project_270bd126164592acfdc96bca",
      semanticProjectNames: ["project_270bd126164592acfdc96bca": "Forge"]
    )
    XCTAssertEqual(resolved, "Forge")
  }

  func testGlobalProjectionOmitsNoisyFallbackCopyAndSupportsStandaloneTasks() {
    let standalone = ForgeRecord(
      recordId: "req-standalone",
      title: "整理每周同步清单",
      state: "open",
      kind: .requirement,
      depth: 0,
      requirementId: "req-standalone",
      parentPlanId: nil,
      projectId: nil
    )
    let rawProjectRec = ForgeRecord(
      recordId: "req-hex-project",
      title: "测试项目名防泄露",
      state: "open",
      kind: .requirement,
      depth: 0,
      requirementId: "req-hex-project",
      parentPlanId: nil,
      projectId: "project_270bd126164592acfdc96bca"
    )

    let items = DetaillessActivityProjectionEngine.build(
      records: [standalone, rawProjectRec],
      autopilotStatuses: [:],
      projectName: nil,
      projectNames: [:]
    )
    let byId = Dictionary(uniqueKeysWithValues: items.map { ($0.requirementId, $0) })

    XCTAssertEqual(byId["req-standalone"]?.isStandalone, true)
    XCTAssertEqual(byId["req-standalone"]?.stageSummary, "")
    XCTAssertNil(byId["req-hex-project"]?.projectName)
    XCTAssertEqual(byId["req-hex-project"]?.isStandalone, false)
  }

  func testTaskListRowViewEquatableIgnoresClosureIdentityAndTracksVisualProps() {
    let item = DetaillessActivityItem(
      id: "req-1",
      taskRef: "req:req-1",
      requirementId: "req-1",
      title: "重构任务列表",
      projectId: nil,
      projectName: nil,
      status: .running,
      requirementActive: true,
      actuallyRunning: true,
      stageSummary: "正在验证性能",
      blocker: nil,
      updatedAt: nil,
      currentPlanId: nil,
      runId: nil,
      model: nil,
      turns: 1,
      evidenceCount: 0
    )
    let rowA = TaskListRowView(
      item: item,
      isSelected: false,
      showProjectLabel: true,
      onSelect: {},
      onOpenActivity: {},
      onTriggerPrimary: {}
    )
    let rowB = TaskListRowView(
      item: item,
      isSelected: false,
      showProjectLabel: true,
      onSelect: {},
      onOpenActivity: {},
      onTriggerPrimary: {}
    )
    let rowSelected = TaskListRowView(
      item: item,
      isSelected: true,
      showProjectLabel: true,
      onSelect: {},
      onOpenActivity: {},
      onTriggerPrimary: {}
    )
    XCTAssertEqual(rowA, rowB)
    XCTAssertNotEqual(rowA, rowSelected)
  }

  @MainActor
  func testWindowRouterSupportsTaskDeepLinkAndGlobalActivityCachesCounts() {
    let router = ForgeWindowRouter()
    var received: [ForgeWindowRoute] = []
    let cancellable = router.routes.sink { received.append($0) }
    defer { cancellable.cancel() }

    router.openTaskItem("REQ-DEEP-1")
    XCTAssertEqual(received, [.openTaskItem("REQ-DEEP-1")])

    let workspace = NativeWorkspace()
    workspace.globalActivityRecords = [
      ForgeRecord(
        recordId: "req-run", title: "运行中任务", state: "open", kind: .requirement, depth: 0,
        requirementId: "req-run", parentPlanId: nil, taskStatus: "active",
        observedRunStatus: "running"
      ),
      ForgeRecord(
        recordId: "req-wait", title: "待确认任务", state: "open", kind: .requirement, depth: 0,
        requirementId: "req-wait", parentPlanId: nil, taskStatus: "waiting_for_user"
      ),
    ]
    XCTAssertEqual(workspace.globalActivityItems.count, 2)
    XCTAssertTrue(workspace.cachedGlobalHasActiveOrWaiting)
  }
}
