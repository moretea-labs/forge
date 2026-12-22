import Foundation
import XCTest

@testable import ForgeNative

final class ProductDesignUpgradeTests: XCTestCase {
  @MainActor
  func testInlineSystemCardLifecycleCollapsesOnResolveAndReopensSmoothly() {
    let store = BotStreamStore(storageURL: nil, loadFromDisk: false)
    let match = BotLocalIntentMatch(
      kind: .modelSwitcher,
      confidence: 0.92,
      matchedRule: "nl:切换模型",
      isExplicitSlashCommand: false
    )
    let card = store.appendLocalCard(
      threadId: "t-lifecycle",
      afterMessageId: "m-1",
      userPrompt: "帮我切换模型",
      match: match,
      retryPromptOnResolve: "继续上一步"
    )
    XCTAssertFalse(card.isCollapsed)
    XCTAssertEqual(card.matchedRule, "nl:切换模型")
    XCTAssertEqual(card.retryPromptOnResolve, "继续上一步")

    store.markResolved(itemId: card.id, threadId: "t-lifecycle", summary: "已切换至 Claude")
    XCTAssertEqual(store.items(for: "t-lifecycle").first?.isCollapsed, true)
    XCTAssertEqual(store.items(for: "t-lifecycle").first?.resolvedSummary, "已切换至 Claude")

    store.reopenCard(itemId: card.id, threadId: "t-lifecycle")
    XCTAssertEqual(store.items(for: "t-lifecycle").first?.isCollapsed, false)

    store.collapseCard(itemId: card.id, threadId: "t-lifecycle")
    XCTAssertEqual(store.items(for: "t-lifecycle").first?.isCollapsed, true)
  }

  func testLocalIntentHabitStoreLearnsFromBypassWithoutBlockingSlashCommands() {
    let suiteName = "forge.tests.habits.\(UUID().uuidString)"
    let defaults = UserDefaults(suiteName: suiteName)!
    defer { defaults.removePersistentDomain(forName: suiteName) }

    let habits = BotLocalIntentHabitStore(
      defaults: defaults,
      keyPrefix: "test.habits",
      ruleSuppressionThreshold: 2
    )

    // HL-03: Natural-language prompts are always passed through to the model.
    XCTAssertNil(BotLocalIntentRouter.match("帮我切换模型", habitStore: habits))
    XCTAssertNil(BotLocalIntentRouter.match("想了解切换模型原理", habitStore: habits))

    // Habit store still tracks bypass suppression cleanly for legacy or explicit rule checks.
    habits.recordBypass(prompt: "帮我切换模型", matchedRule: "nl:切换模型", isExplicitSlashCommand: false)
    XCTAssertTrue(habits.isSuppressed(prompt: "帮我切换模型", matchedRule: "nl:切换模型"))
    XCTAssertFalse(habits.isSuppressed(prompt: "想了解切换模型原理", matchedRule: "nl:切换模型"))

    habits.recordBypass(prompt: "想了解切换模型原理", matchedRule: "nl:切换模型", isExplicitSlashCommand: false)
    XCTAssertTrue(habits.isSuppressed(prompt: "怎么在代码里切换模型", matchedRule: "nl:切换模型"))

    // Explicit slash command ALWAYS stays active.
    let slash = BotLocalIntentRouter.match("/model", habitStore: habits)
    XCTAssertEqual(slash?.kind, .modelSwitcher)
    XCTAssertEqual(slash?.isExplicitSlashCommand, true)
  }

  @MainActor
  func testInboxResolutionSyncsReceiptIntoOwningBotStream() {
    let store = BotStreamStore(storageURL: nil, loadFromDisk: false)
    store.recordDecisionReceipt(
      requestId: "req-42",
      botId: "bot-work",
      title: "发布版本确认",
      outcomeLabel: "已同意",
      source: .taskDetail
    )

    let workReceipts = store.decisionReceipts(forBot: "bot-work")
    XCTAssertEqual(workReceipts.count, 1)
    XCTAssertEqual(workReceipts.first?.displayText, "已在任务详情处理 · 已同意 · 发布版本确认")
    XCTAssertEqual(BotDecisionSyncSource.inbox.badgePrefix, "已在任务详情处理")
    XCTAssertEqual(BotDecisionSyncSource.activity.badgePrefix, "已在活动面板处理")
    XCTAssertTrue(store.decisionReceipts(forBot: "bot-personal").isEmpty)

    if let receiptId = workReceipts.first?.id {
      store.dismissDecisionReceipt(id: receiptId, botId: "bot-work")
    }
    XCTAssertTrue(store.decisionReceipts(forBot: "bot-work").isEmpty)
  }

  func testFailoverBadgeLineAndUpdatedComponentDetection() {
    let failoverMsg = ChatMessage(
      role: "assistant",
      text: "已完成处理。",
      providerUsed: "api:backup",
      modelUsed: "claude-sonnet-4",
      failoverFromProvider: "api:primary",
      failoverNote: "主线路暂不可用，已自动切至 claude-sonnet-4"
    )
    XCTAssertEqual(
      BotLiveFeedbackProjection.failoverBadgeLine(for: failoverMsg),
      "主线路暂不可用，已自动切至 claude-sonnet-4"
    )

    let normalMsg = ChatMessage(role: "assistant", text: "普通回复")
    XCTAssertNil(BotLiveFeedbackProjection.failoverBadgeLine(for: normalMsg))

    let repairMsg = ChatMessage(
      role: "assistant",
      text: "已修复并保存组件 `release-card` 新版本。",
      activityEvents: [
        AgentLiveActivityEvent(
          phase: "tool", label: "forge_ext_save_component", detail: nil,
          status: "completed", startedAt: "2026-12-14T11:00:00Z",
          completedAt: "2026-12-14T11:00:01Z",
          toolCallId: "tc-1", durationMs: 120
        )
      ]
    )
    XCTAssertEqual(BotLiveFeedbackProjection.updatedComponentIds(for: repairMsg), ["release-card"])
  }

  func testWorkflowCanvasScheduleStripLinksMatchingSchedules() {
    let raw: [String: Any] = [
      "workflows": [
        [
          "status": "active",
          "revision": 1,
          "scope": ["kind": "controller"],
          "descriptor": [
            "workflowId": "daily.digest",
            "version": "1.0.0",
            "engine": "forge",
            "title": "每日摘要",
          ],
        ]
      ]
    ]
    let workflow = NativeWorkspace.workflowCatalogItems(raw)[0]
    let schedules = [
      ProjectScheduleDetail(
        scheduleId: "sch-1", name: "每日摘要推送", enabled: true,
        trigger: "0 9 * * *", operation: "workflow:daily.digest",
        updatedAt: nil, lastTriggeredAt: "2026-12-14T09:00:00Z", nextEligibleAt: nil,
        pausedReason: nil
      ),
      ProjectScheduleDetail(
        scheduleId: "sch-2", name: "周报清理", enabled: false,
        trigger: "0 20 * * 0", operation: "workflow:weekly.cleanup",
        updatedAt: nil, lastTriggeredAt: nil, nextEligibleAt: nil, pausedReason: nil
      ),
    ]

    let linked = WorkflowCanvasScheduleStrip.linkedSchedules(for: workflow, in: schedules)
    XCTAssertEqual(linked.map(\.scheduleId), ["sch-1"])
  }

  func testMascotStatesAndReturnAnchorContract() {
    let states: [ForgeBotMascotState] = [
      .idle, .listening, .thinking, .localAction, .streaming, .completed, .waitingDecision,
    ]
    XCTAssertEqual(states.count, 7)

    let anchor = BotReturnAnchor(
      botId: "bot-1",
      botName: "研发助手",
      threadId: "thread-9",
      messageId: "msg-7",
      sourceLabel: "REQ-1"
    )
    XCTAssertEqual(anchor.botName, "研发助手")
    XCTAssertEqual(anchor.messageId, "msg-7")
  }

  func testMergeWorkflowCatalogsPreservesControllerWorkflowsWhenProjectEmpty() {
    let controllerRaw: [String: Any] = [
      "workflows": [
        [
          "status": "active",
          "revision": 2,
          "scope": ["kind": "controller"],
          "descriptor": [
            "workflowId": "agentmail.mail-watch-event",
            "version": "2",
            "engine": "sequence_v1",
            "title": "AgentMail Watch event receipt",
          ],
        ]
      ]
    ]
    let projectRaw: [String: Any] = ["workflows": []]
    let controllerItems = NativeWorkspace.workflowCatalogItems(controllerRaw)
    let projectItems = NativeWorkspace.workflowCatalogItems(projectRaw)
    let merged = NativeWorkspace.mergeWorkflowCatalogs(
      controller: controllerItems, project: projectItems)
    XCTAssertEqual(merged.map(\.workflowId), ["agentmail.mail-watch-event"])
    XCTAssertFalse(merged[0].effectiveGraph.nodes.isEmpty)
  }

  func testWorkflowCatalogParsesInputContractAndBridgeAllowsExecuteWorkflow() {
    let raw: [String: Any] = [
      "workflows": [
        [
          "status": "active",
          "revision": 64,
          "scope": ["kind": "controller"],
          "descriptor": [
            "workflowId": "appstore.observe-release",
            "version": "2",
            "engine": "sequence_v1",
            "title": "App Store observation",
            "inputContract": [
              "app_id": ["type": "string", "required": true],
              "version_string": ["type": "string", "required": true],
            ],
          ],
        ]
      ]
    ]
    let items = NativeWorkspace.workflowCatalogItems(raw)
    XCTAssertEqual(items.count, 1)
    XCTAssertEqual(items[0].inputContract.map(\.key), ["app_id", "version_string"])
    XCTAssertTrue(items[0].inputContract.allSatisfy(\.required))
    XCTAssertTrue(ForgeBridge.allowed.contains("execute_workflow"))
  }
}
