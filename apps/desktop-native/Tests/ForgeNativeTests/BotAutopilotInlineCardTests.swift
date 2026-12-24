import XCTest

@testable import ForgeNative

final class BotAutopilotInlineCardTests: XCTestCase {
  func testChunkRequirementIdsSplitsOverBridgeLimitAndDeduplicates() {
    let ids = (1...185).map { "req_\($0)" } + ["req_1", "  ", "req_42"]
    let chunks = NativeWorkspace.chunkRequirementIds(ids, batchSize: 80)
    XCTAssertEqual(chunks.count, 3)
    XCTAssertEqual(chunks[0].count, 80)
    XCTAssertEqual(chunks[1].count, 80)
    XCTAssertEqual(chunks[2].count, 25)
    XCTAssertEqual(chunks.flatMap { $0 }.count, 185)
    XCTAssertEqual(Set(chunks.flatMap { $0 }).count, 185)
  }

  @MainActor
  func testBuildTaskRowsExcludesCompletedAndPrioritizesActiveAutopilot() {
    let completed = ForgeRecord(
      recordId: "req_done",
      title: "Completed Task",
      state: "completed",
      kind: .requirement,
      depth: 0,
      requirementId: nil,
      parentPlanId: nil,
      taskStatus: "done"
    )
    let archived = ForgeRecord(
      recordId: "req_arch",
      title: "Archived Task",
      state: "planned",
      kind: .requirement,
      depth: 0,
      requirementId: nil,
      parentPlanId: nil,
      taskStatus: "planned",
      archivedAt: "2026-12-18T00:00:00Z"
    )
    let planned = ForgeRecord(
      recordId: "req_planned",
      title: "Planned Task",
      state: "planned",
      kind: .requirement,
      depth: 0,
      requirementId: nil,
      parentPlanId: nil,
      taskStatus: "planned"
    )
    let inProgress = ForgeRecord(
      recordId: "req_wip",
      title: "In Progress Task",
      state: "in_progress",
      kind: .requirement,
      depth: 0,
      requirementId: nil,
      parentPlanId: nil,
      taskStatus: "in_progress"
    )
    let running = ForgeRecord(
      recordId: "req_running",
      title: "Running Task",
      state: "planned",
      kind: .requirement,
      depth: 0,
      requirementId: nil,
      parentPlanId: nil,
      taskStatus: "planned"
    )

    let runningStatus = AutopilotStatusDetail(
      authorized: true,
      providerReady: true,
      runtimeActive: true,
      requiresReapproval: false,
      requirementRevision: 1,
      approvedRevision: 1,
      runStatus: "running",
      runId: "run_1",
      pendingProcessId: nil,
      pendingCommandRequestId: nil,
      stopReason: nil,
      currentPlanId: nil,
      lastSummary: nil,
      evidenceRefs: [],
      updatedAt: nil,
      model: "gpt-5.4",
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      maxTotalTokens: nil,
      turns: 1,
      maxTurns: nil,
      toolCalls: 2,
      maxToolCalls: nil,
      checkpointPlanIds: [],
      providerBlocker: nil
    )

    let rows = BotInlineAutopilotBody.buildTaskRows(
      records: [completed, archived, planned, inProgress, running],
      statuses: ["req_running": runningStatus]
    )
    XCTAssertEqual(rows.map(\.requirementId), ["req_running", "req_wip", "req_planned"])
  }

  func testSidebarDisplayTitleReplacesGenericNewChatWithPreview() {
    var generic = ChatThread(title: "新会话")
    generic.cachedMessageCount = 2
    generic.cachedLastMessagePreview = "**帮我检查**\n当前项目的   `Autopilot` 状态"
    XCTAssertEqual(generic.sidebarDisplayTitle, "帮我检查 当前项目的 Autopilot 状态")

    let named = ChatThread(title: "自定义标题")
    XCTAssertEqual(named.sidebarDisplayTitle, "自定义标题")

    var withUserMsg = ChatThread(title: "New Chat")
    withUserMsg.messages = [
      ChatMessage(role: "assistant", text: "你好"),
      ChatMessage(role: "user", text: "请帮我排查客户端端到端验收中的侧边栏标题和待决策角标同步问题，并补充完整的单元测试覆盖"),
    ]
    XCTAssertTrue(withUserMsg.sidebarDisplayTitle.hasPrefix("请帮我排查客户端端到端验收"))
    XCTAssertTrue(withUserMsg.sidebarDisplayTitle.hasSuffix("…"))
    XCTAssertLessThanOrEqual(withUserMsg.sidebarDisplayTitle.count, 36)

    let empty = ChatThread(title: "")
    XCTAssertFalse(empty.sidebarDisplayTitle.isEmpty)
  }

  @MainActor
  func testRequirementsHeaderCountAndPaginationRespectScopeAndFilters() {
    let statusCounts = [TaskWorkspaceFilter.needsMe.rawValue: 23]
    XCTAssertEqual(
      RequirementsWorkspaceView.resolveHeaderCount(
        scope: .allTasks, statusFilter: .all, searchQuery: "",
        currentItemsCount: 50, globalTotalCount: 513, globalStatusCounts: statusCounts
      ),
      513
    )
    XCTAssertEqual(
      RequirementsWorkspaceView.resolveHeaderCount(
        scope: .allTasks, statusFilter: .needsMe, searchQuery: "",
        currentItemsCount: 23, globalTotalCount: 513, globalStatusCounts: statusCounts
      ),
      23
    )
    XCTAssertEqual(
      RequirementsWorkspaceView.resolveHeaderCount(
        scope: .project(projectId: "proj_1", repoId: "repo_1", label: "Demo"),
        statusFilter: .all, searchQuery: "",
        currentItemsCount: 12, globalTotalCount: 513, globalStatusCounts: statusCounts
      ),
      12
    )
    XCTAssertEqual(
      RequirementsWorkspaceView.resolveHeaderCount(
        scope: .allTasks, statusFilter: .all, searchQuery: "autopilot",
        currentItemsCount: 4, globalTotalCount: 513, globalStatusCounts: statusCounts
      ),
      4
    )
    XCTAssertTrue(
      RequirementsWorkspaceView.shouldShowGlobalPagination(scope: .allTasks, hasMore: true))
    XCTAssertFalse(
      RequirementsWorkspaceView.shouldShowGlobalPagination(
        scope: .project(projectId: "proj_1", repoId: "repo_1", label: "Demo"),
        hasMore: true
      )
    )
  }

  @MainActor
  func testFilterSnapshotComputesCountsAfterSearchQuery() {
    let runningHit = RequirementDisplayItem(
      id: "REQ-ALPHA-1",
      record: ForgeRecord(
        recordId: "REQ-ALPHA-1", title: "Alpha Sync", state: "open",
        kind: .requirement, depth: 0, requirementId: "REQ-ALPHA-1", parentPlanId: nil,
        progressSummary: "syncing"
      ),
      activity: nil, status: .running, childCount: 0, planCount: 0
    )
    let endedHit = RequirementDisplayItem(
      id: "REQ-ALPHA-2",
      record: ForgeRecord(
        recordId: "REQ-ALPHA-2", title: "Alpha Export", state: "completed",
        kind: .requirement, depth: 0, requirementId: "REQ-ALPHA-2", parentPlanId: nil,
        progressSummary: "done"
      ),
      activity: nil, status: .delivered, childCount: 0, planCount: 0
    )
    let unrelated = RequirementDisplayItem(
      id: "REQ-BETA-1",
      record: ForgeRecord(
        recordId: "REQ-BETA-1", title: "Beta Task", state: "open",
        kind: .requirement, depth: 0, requirementId: "REQ-BETA-1", parentPlanId: nil,
        progressSummary: "waiting"
      ),
      activity: nil, status: .waitingDecision, childCount: 0, planCount: 0
    )

    let snapshot = RequirementsWorkspaceView.filterSnapshot(
      allItems: [runningHit, endedHit, unrelated],
      statusFilter: .running,
      query: "alpha",
      selectedTaskId: "REQ-BETA-1"
    )
    XCTAssertEqual(snapshot.allScopeItems.count, 3)
    XCTAssertEqual(snapshot.currentItems.map(\.id), ["REQ-ALPHA-1"])
    XCTAssertEqual(snapshot.filterCounts[.all], 2)
    XCTAssertEqual(snapshot.filterCounts[.running], 1)
    XCTAssertEqual(snapshot.filterCounts[.ended], 1)
    XCTAssertNil(snapshot.filterCounts[.needsMe])
    XCTAssertEqual(snapshot.selectedItem?.id, "REQ-BETA-1")

    let emptySearch = RequirementsWorkspaceView.filterSnapshot(
      allItems: [runningHit],
      statusFilter: .all,
      query: "nonexistent"
    )
    XCTAssertEqual(emptySearch.filterCounts[.all], 0)
    XCTAssertTrue(emptySearch.currentItems.isEmpty)
  }

  @MainActor
  func testFilterSnapshotFiltersByPriorityAndUpdatesCounts() {
    let urgentItem = RequirementDisplayItem(
      id: "REQ-P-1",
      record: ForgeRecord(
        recordId: "REQ-P-1", title: "Urgent Task", state: "open",
        kind: .requirement, depth: 0, requirementId: "REQ-P-1", parentPlanId: nil,
        priority: "urgent"
      ),
      activity: nil, status: .running, childCount: 0, planCount: 0
    )
    let highItem = RequirementDisplayItem(
      id: "REQ-P-2",
      record: ForgeRecord(
        recordId: "REQ-P-2", title: "High Task", state: "open",
        kind: .requirement, depth: 0, requirementId: "REQ-P-2", parentPlanId: nil,
        priority: "high"
      ),
      activity: nil, status: .queued, childCount: 0, planCount: 0
    )
    let normalItem = RequirementDisplayItem(
      id: "REQ-P-3",
      record: ForgeRecord(
        recordId: "REQ-P-3", title: "Normal Task", state: "open",
        kind: .requirement, depth: 0, requirementId: "REQ-P-3", parentPlanId: nil,
        priority: "normal"
      ),
      activity: nil, status: .running, childCount: 0, planCount: 0
    )

    let highPlus = RequirementsWorkspaceView.filterSnapshot(
      allItems: [urgentItem, highItem, normalItem],
      statusFilter: .all, priorityFilter: "high", query: ""
    )
    XCTAssertEqual(highPlus.currentItems.map(\.id), ["REQ-P-1", "REQ-P-2"])
    XCTAssertEqual(highPlus.filterCounts[.all], 2)
    XCTAssertEqual(highPlus.filterCounts[.running], 1)

    let urgentOnly = RequirementsWorkspaceView.filterSnapshot(
      allItems: [urgentItem, highItem, normalItem],
      statusFilter: .all, priorityFilter: "urgent", query: ""
    )
    XCTAssertEqual(urgentOnly.currentItems.map(\.id), ["REQ-P-1"])
    XCTAssertEqual(urgentOnly.filterCounts[.all], 1)
    XCTAssertEqual(
      RequirementsWorkspaceView.resolveHeaderCount(
        scope: .allTasks, statusFilter: .all, priorityFilter: "urgent",
        searchQuery: "", currentItemsCount: 1, globalTotalCount: 513, globalStatusCounts: [:]
      ),
      1
    )
  }

  func testPrioritizedPlanningRequirementIdsPlacesOpenBeforeTerminal() {
    let done = ForgeRecord(
      recordId: "req_a_done", title: "Done", state: "completed",
      kind: .requirement, depth: 0, requirementId: nil, parentPlanId: nil, taskStatus: "done"
    )
    let open = ForgeRecord(
      recordId: "req_z_open", title: "Open", state: "in_progress",
      kind: .requirement, depth: 0, requirementId: nil, parentPlanId: nil, taskStatus: "in_progress"
    )
    let archived = ForgeRecord(
      recordId: "req_b_arch", title: "Arch", state: "planned",
      kind: .requirement, depth: 0, requirementId: nil, parentPlanId: nil, taskStatus: "planned",
      archivedAt: "2026-12-18T00:00:00Z"
    )
    let ids = NativeWorkspace.prioritizedPlanningRequirementIds(records: [done, open, archived])
    XCTAssertEqual(ids, ["req_z_open", "req_a_done", "req_b_arch"])
  }

  func testAutopilotStatusDetailParsesRecentToolsAndBudgetRenewal() {
    let payload: [String: Any] = [
      "providerReady": true,
      "runtimeActive": false,
      "requirementRevision": 2,
      "approvedRevision": 2,
      "grant": ["grantId": "grant_1"],
      "policy": [
        "model": "deepseek-reasoner",
        "maxTurns": 12,
        "maxToolCalls": 32,
        "maxTotalTokens": 50_000,
      ],
      "run": [
        "runId": "autopilot_1",
        "status": "paused",
        "stopReason": "max_turns_reached",
        "recentToolNames": [
          "read_repository_file", "repository_safe_patch_apply", "execute_command",
        ],
        "usage": [
          "promptTokens": 12000,
          "completionTokens": 4000,
          "totalTokens": 16000,
          "turns": 12,
          "toolCalls": 18,
        ],
      ],
    ]
    let detail = NativeWorkspace.autopilotStatusDetail(payload)
    XCTAssertNotNil(detail)
    XCTAssertEqual(detail?.latestToolName, "execute_command")
    XCTAssertEqual(detail?.recentToolNames.count, 3)
    XCTAssertEqual(detail?.budgetProgressText, "12/12T · 18/32C")
    XCTAssertEqual(detail?.needsBudgetRenewal, true)
    XCTAssertEqual(detail?.nextExecutionOperation(), "authorize")
    let renewed = detail!.renewedBudget
    XCTAssertGreaterThanOrEqual(renewed.maxTurns, 24)
    XCTAssertGreaterThanOrEqual(renewed.maxToolCalls, 64)
    XCTAssertGreaterThanOrEqual(renewed.maxTotalTokens, 200_000)
  }
  func testLocalizedPriorityLabelMapsCanonicalValuesAndFallsBack() {
    XCTAssertEqual(
      RequirementDisplayItem.localizedPriorityLabel("urgent"),
      L10n.t("createRequirement.priorityUrgent")
    )
    XCTAssertEqual(
      RequirementDisplayItem.localizedPriorityLabel(" HIGH "),
      L10n.t("createRequirement.priorityHigh")
    )
    XCTAssertEqual(
      RequirementDisplayItem.localizedPriorityLabel("normal"),
      L10n.t("createRequirement.priorityMedium")
    )
    XCTAssertEqual(
      RequirementDisplayItem.localizedPriorityLabel("medium"),
      L10n.t("createRequirement.priorityMedium")
    )
    XCTAssertEqual(
      RequirementDisplayItem.localizedPriorityLabel("low"),
      L10n.t("createRequirement.priorityLow")
    )
    XCTAssertEqual(
      RequirementDisplayItem.localizedPriorityLabel("custom"),
      "CUSTOM"
    )
  }

}
