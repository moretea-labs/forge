import XCTest

@testable import ForgeNative

final class BotLiveFeedbackTests: XCTestCase {
  func testCapabilityStageTitlesMapKnownAndSanitizeUnknown() {
    XCTAssertEqual(
      BotLiveFeedbackProjection.userFacingStageTitle(for: "requirement_get"),
      "读取任务要求"
    )
    XCTAssertEqual(
      BotLiveFeedbackProjection.userFacingStageTitle(for: "ios.xcode_test"),
      "运行 iOS 测试"
    )
    XCTAssertEqual(
      BotLiveFeedbackProjection.userFacingStageTitle(for: "forge_ext_save_component"),
      "保存私有组件"
    )
    XCTAssertEqual(
      BotLiveFeedbackProjection.userFacingStageTitle(for: "forge_task_list"),
      "读取任务清单"
    )
    XCTAssertEqual(
      BotLiveFeedbackProjection.userFacingStageTitle(for: "forge_task_admit"),
      "登记任务要求"
    )
    XCTAssertEqual(
      BotLiveFeedbackProjection.userFacingStageTitle(for: "forge_task_revise"),
      "更新任务要求"
    )
    XCTAssertEqual(
      BotLiveFeedbackProjection.userFacingStageTitle(for: "mcp__custom_unknown_tool"),
      "执行外部操作"
    )
    XCTAssertEqual(
      BotLiveFeedbackProjection.userFacingStageTitle(for: "vendor.unknown_action"),
      "执行外部操作"
    )
  }

  func testLiveStatusLineNeverClaimsExecutionWithoutAdmissionAndClearsWhenNotBusy() {
    let startingActivity = AgentLiveActivity(
      conversationId: "conv-1",
      status: "running",
      phase: "starting",
      toolActivityCount: 0,
      lastActivity: "正在连接模型",
      startedAt: nil,
      updatedAt: nil,
      events: []
    )
    XCTAssertEqual(
      BotLiveFeedbackProjection.liveStatusLine(
        busy: true,
        liveActivity: startingActivity,
        admissionReceipt: nil,
        hasPendingDecision: false,
        hasStreamedAnswer: false
      ),
      "正在连接模型"
    )

    let receipt = BotRequirementAdmissionReceipt(
      originMessageId: "msg-1",
      requirementId: "req-1",
      projectId: "proj-1",
      revision: 1,
      outcome: .created
    )
    XCTAssertEqual(
      BotLiveFeedbackProjection.liveStatusLine(
        busy: true,
        liveActivity: startingActivity,
        admissionReceipt: receipt,
        hasPendingDecision: false,
        hasStreamedAnswer: false
      ),
      "已接单，准备执行"
    )

    let toolActivity = AgentLiveActivity(
      conversationId: "conv-1",
      status: "running",
      phase: "tool",
      toolActivityCount: 2,
      lastActivity: "ios.xcode_test",
      startedAt: nil,
      updatedAt: nil,
      events: [
        AgentLiveActivityEvent(
          phase: "tool",
          label: "ios.xcode_test",
          detail: nil,
          status: "running",
          startedAt: "2026-12-13T10:00:00Z",
          completedAt: nil,
          toolCallId: "call-1",
          eventId: "ev-1"
        )
      ]
    )
    let toolLine = BotLiveFeedbackProjection.liveStatusLine(
      busy: true,
      liveActivity: toolActivity,
      admissionReceipt: receipt,
      hasPendingDecision: false,
      hasStreamedAnswer: false
    )
    XCTAssertEqual(toolLine, "正在运行 iOS 测试")
    XCTAssertFalse(toolLine?.contains("2") ?? true)
    XCTAssertFalse(toolLine?.contains("ios.xcode_test") ?? true)

    XCTAssertEqual(
      BotLiveFeedbackProjection.liveStatusLine(
        busy: true,
        liveActivity: toolActivity,
        admissionReceipt: receipt,
        hasPendingDecision: true,
        hasStreamedAnswer: false
      ),
      "需要你确认"
    )

    XCTAssertNil(
      BotLiveFeedbackProjection.liveStatusLine(
        busy: false,
        liveActivity: toolActivity,
        admissionReceipt: receipt,
        hasPendingDecision: false,
        hasStreamedAnswer: false
      )
    )
  }

  func testHistoricalMessageAttributionAndCompletedSummary() {
    let unlinkedHistorical = ChatMessage(
      id: "msg-old",
      role: "assistant",
      text: "历史回复",
      toolActivityCount: 3,
      activityEvents: [
        AgentLiveActivityEvent(
          phase: "tool",
          label: "forge_ext_save_component",
          detail: nil,
          status: "completed",
          startedAt: "2026-12-13T10:00:00Z",
          completedAt: "2026-12-13T10:00:01Z",
          toolCallId: "call-2",
          eventId: "ev-2"
        )
      ],
      requirementId: nil
    )
    XCTAssertNil(BotLiveFeedbackProjection.attributedActivityId(for: unlinkedHistorical))
    let summary = BotLiveFeedbackProjection.completedSummaryLine(for: unlinkedHistorical)
    XCTAssertEqual(summary, "已完成保存私有组件")
    XCTAssertFalse(summary?.contains("3") ?? true)
    XCTAssertFalse(summary?.contains("forge_ext_save_component") ?? true)

    let interrupted = ChatMessage(
      id: "msg-int",
      role: "assistant",
      text: "中断",
      activityEvents: [
        AgentLiveActivityEvent(
          phase: "tool",
          label: "ios.xcode_test",
          detail: nil,
          status: "failed",
          startedAt: "2026-12-13T10:00:00Z",
          completedAt: "2026-12-13T10:00:05Z",
          toolCallId: "call-3",
          eventId: "ev-3"
        )
      ],
      incomplete: true,
      requirementId: "req-99"
    )
    XCTAssertEqual(BotLiveFeedbackProjection.attributedActivityId(for: interrupted), "req-99")
    XCTAssertEqual(
      BotLiveFeedbackProjection.completedSummaryLine(for: interrupted),
      "已中断（最近阶段：运行 iOS 测试）"
    )
  }

  func testAdvisoryRecordLearningFailureDoesNotPoisonCompletedSummary() {
    let message = ChatMessage(
      id: "msg-advisory",
      role: "assistant",
      text: "已完成分析与回答。",
      activityEvents: [
        AgentLiveActivityEvent(
          phase: "tool",
          label: "revise_requirement",
          detail: nil,
          status: "completed",
          startedAt: "2026-12-17T10:00:00Z",
          completedAt: "2026-12-17T10:00:01Z",
          toolCallId: "call-10",
          eventId: "ev-10"
        ),
        AgentLiveActivityEvent(
          phase: "tool",
          label: "record_learning",
          detail: nil,
          status: "failed",
          startedAt: "2026-12-17T10:00:01Z",
          completedAt: "2026-12-17T10:00:02Z",
          toolCallId: "call-11",
          eventId: "ev-11"
        ),
      ],
      incomplete: false,
      requirementId: "REQ-BOT-1"
    )

    XCTAssertEqual(
      BotLiveFeedbackProjection.userFacingStageTitle(for: "record_learning"),
      L10n.t("feedback.live.recordLearning")
    )
    XCTAssertEqual(
      BotLiveFeedbackProjection.userFacingStageTitle(for: "autopilot_control"),
      L10n.t("feedback.live.controlAutopilot")
    )
    XCTAssertEqual(
      BotLiveFeedbackProjection.completedSummaryLine(for: message),
      L10n.t("feedback.live.completedAction", L10n.t("feedback.live.updateTaskRequirements"))
    )
    XCTAssertFalse(BotLiveFeedbackProjection.completedSummaryIsWarning(for: message))
  }

  func testRuntimeProcessHandleDetectionAndBridgeAllowlist() {
    let procEvent = AgentLiveActivityEvent(
      phase: "tool",
      label: "execute_command",
      detail: "proc_abc123",
      status: "running",
      startedAt: "2026-12-17T10:00:00Z",
      completedAt: nil,
      toolCallId: "call-20",
      eventId: "ev-20"
    )
    XCTAssertEqual(procEvent.runtimeProcessId, "proc_abc123")

    let durableEvent = AgentLiveActivityEvent(
      phase: "tool",
      label: "run_check",
      detail: "durable:run-42",
      status: "running",
      startedAt: "2026-12-17T10:00:00Z",
      completedAt: nil,
      toolCallId: "call-21",
      eventId: "ev-21"
    )
    XCTAssertEqual(durableEvent.runtimeProcessId, "durable:run-42")

    let plainEvent = AgentLiveActivityEvent(
      phase: "tool",
      label: "read_repository_file",
      detail: "Sources/App.swift",
      status: "completed",
      startedAt: "2026-12-17T10:00:00Z",
      completedAt: "2026-12-17T10:00:01Z",
      toolCallId: "call-22",
      eventId: "ev-22"
    )
    XCTAssertNil(plainEvent.runtimeProcessId)

    XCTAssertTrue(ForgeBridge.allowed.contains("set_repository_checkout_policy"))
    XCTAssertTrue(ForgeBridge.allowed.contains("runtime_process_logs"))
    XCTAssertTrue(ForgeBridge.allowed.contains("runtime_process_cancel"))
  }
  @MainActor
  func testBotStreamStorePersistsInlineCardsAndDecisionReceiptsAcrossReload() throws {
    let tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("forge-bot-stream-persist-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }

    let fileURL = tempDir.appendingPathComponent("bot-stream-state.json")
    let store = BotStreamStore(storageURL: fileURL, loadFromDisk: false)
    let card = store.appendLocalCard(
      threadId: "thread-1",
      afterMessageId: "msg-1",
      userPrompt: "/theme",
      match: BotLocalIntentMatch(
        kind: .appearanceAndButtonColor,
        confidence: 1.0,
        matchedRule: "slash:/theme",
        isExplicitSlashCommand: true
      )
    )
    store.markResolved(itemId: card.id, threadId: "thread-1", summary: "Applied light theme")
    store.recordDecisionReceipt(
      requestId: "req-42",
      botId: "bot-alpha",
      title: "Approve deploy",
      outcomeLabel: "Approved",
      source: .activityPanel
    )
    store.flushPersistence()

    let reloaded = BotStreamStore(storageURL: fileURL, loadFromDisk: true)
    let items = reloaded.items(for: "thread-1")
    XCTAssertEqual(items.count, 1)
    XCTAssertEqual(items.first?.id, card.id)
    XCTAssertEqual(items.first?.resolvedSummary, "Applied light theme")
    XCTAssertEqual(items.first?.isCollapsed, true)

    let receipts = reloaded.decisionReceipts(forBot: "bot-alpha")
    XCTAssertEqual(receipts.count, 1)
    XCTAssertEqual(receipts.first?.requestId, "req-42")
    XCTAssertEqual(receipts.first?.source, .activityPanel)
    XCTAssertEqual(receipts.first?.outcomeLabel, "Approved")
  }

  func testParseFileDiffSectionsSplitsFilesAndCountsChangesWithoutTruncation() {
    let longLine = "+" + String(repeating: "a", count: 4000)
    let patch = [
      "diff --git a/Sources/Alpha.swift b/Sources/Alpha.swift",
      "--- a/Sources/Alpha.swift",
      "+++ b/Sources/Alpha.swift",
      "@@ -1,2 +1,3 @@",
      "-let old = 1",
      "+let new = 2",
      longLine,
      "diff --git a/Sources/Beta.swift b/Sources/Beta.swift",
      "--- a/Sources/Beta.swift",
      "+++ b/Sources/Beta.swift",
      "@@ -1 +0,0 @@",
      "-// removed"
    ].joined(separator: "\n")

    let sections = BotInspectorPanel.parseFileDiffSections(from: patch)
    XCTAssertEqual(sections.count, 2)
    XCTAssertEqual(sections["Sources/Alpha.swift"]?.additions, 2)
    XCTAssertEqual(sections["Sources/Alpha.swift"]?.deletions, 1)
    XCTAssertTrue(sections["Sources/Alpha.swift"]?.lines.contains(longLine) == true)
    XCTAssertEqual(sections["Sources/Beta.swift"]?.additions, 0)
    XCTAssertEqual(sections["Sources/Beta.swift"]?.deletions, 1)
    XCTAssertTrue(BotInspectorPanel.parseFileDiffSections(from: "").isEmpty)
  }

  func testParseFileDiffSectionsHandlesSpacesRenamesAndDeletions() {
    let patch = [
      "diff --git a/Sources/My File.swift b/Sources/My File.swift",
      "--- a/Sources/My File.swift",
      "+++ b/Sources/My File.swift",
      "@@ -1 +1,2 @@",
      " let a = 1",
      "+let b = 2",
      "diff --git a/Sources/Old Name.swift b/Sources/New Name.swift",
      "--- a/Sources/Old Name.swift",
      "+++ b/Sources/New Name.swift",
      "@@ -1 +1 @@",
      "-let oldName = true",
      "+let newName = true",
      "diff --git a/Sources/Removed File.swift b/Sources/Removed File.swift",
      "--- a/Sources/Removed File.swift",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-let gone = 1"
    ].joined(separator: "\n")

    let sections = BotInspectorPanel.parseFileDiffSections(from: patch)
    XCTAssertEqual(sections.count, 3)
    XCTAssertEqual(sections["Sources/My File.swift"]?.additions, 1)
    XCTAssertEqual(sections["Sources/My File.swift"]?.deletions, 0)
    XCTAssertEqual(sections["Sources/New Name.swift"]?.additions, 1)
    XCTAssertEqual(sections["Sources/New Name.swift"]?.deletions, 1)
    XCTAssertEqual(sections["Sources/Removed File.swift"]?.additions, 0)
    XCTAssertEqual(sections["Sources/Removed File.swift"]?.deletions, 1)
  }

  func testParseFileDiffSectionsCountsTriplePrefixLinesInsideHunks() {
    let patch = [
      "diff --git a/docs/note.md b/docs/note.md",
      "--- a/docs/note.md",
      "+++ b/docs/note.md",
      "@@ -1,2 +1,2 @@",
      "----",
      "+++++",
      "+// comment"
    ].joined(separator: "\n")

    let sections = BotInspectorPanel.parseFileDiffSections(from: patch)
    XCTAssertEqual(sections.count, 1)
    XCTAssertEqual(sections["docs/note.md"]?.additions, 2)
    XCTAssertEqual(sections["docs/note.md"]?.deletions, 1)
  }

  func testDiffScopeKeyIsolatesStagedAndUnstagedModes() {
    let unstaged = BotInspectorPanel.diffScopeKey(staged: false, path: "Sources/A.swift")
    let staged = BotInspectorPanel.diffScopeKey(staged: true, path: "Sources/A.swift")
    XCTAssertNotEqual(unstaged, staged)
    XCTAssertEqual(unstaged, "U:Sources/A.swift")
    XCTAssertEqual(staged, "S:Sources/A.swift")
  }

  func testResolveSafeCheckoutFileURLRejectsTraversalAndUnsafePaths() throws {
    let fm = FileManager.default
    let root = fm.temporaryDirectory.appendingPathComponent("forge-diff-test-\(UUID().uuidString)", isDirectory: true)
    try fm.createDirectory(at: root, withIntermediateDirectories: true)
    defer { try? fm.removeItem(at: root) }

    XCTAssertNotNil(BotInspectorPanel.resolveSafeCheckoutFileURL(checkoutRoot: root.path, relativePath: "Sources/File.swift"))
    XCTAssertNil(BotInspectorPanel.resolveSafeCheckoutFileURL(checkoutRoot: "", relativePath: "a.txt"))
    XCTAssertNil(BotInspectorPanel.resolveSafeCheckoutFileURL(checkoutRoot: root.path, relativePath: ""))
    XCTAssertNil(BotInspectorPanel.resolveSafeCheckoutFileURL(checkoutRoot: root.path, relativePath: "/etc/passwd"))
    XCTAssertNil(BotInspectorPanel.resolveSafeCheckoutFileURL(checkoutRoot: root.path, relativePath: "../outside.txt"))
    XCTAssertNil(BotInspectorPanel.resolveSafeCheckoutFileURL(checkoutRoot: root.path, relativePath: "dir/./file.txt"))
    XCTAssertNil(BotInspectorPanel.resolveSafeCheckoutFileURL(checkoutRoot: root.path, relativePath: "dir/file\0.txt"))
  }

  func testLoadUntrackedPreviewHandlesTextTruncationBinaryAndMissing() throws {
    let fm = FileManager.default
    let root = fm.temporaryDirectory.appendingPathComponent("forge-preview-test-\(UUID().uuidString)", isDirectory: true)
    try fm.createDirectory(at: root, withIntermediateDirectories: true)
    defer { try? fm.removeItem(at: root) }

    let textURL = root.appendingPathComponent("new.swift")
    try "let a = 1\nlet b = 2\nlet c = 3\n".write(to: textURL, atomically: true, encoding: .utf8)
    XCTAssertEqual(
      BotInspectorPanel.loadUntrackedPreview(checkoutRoot: root.path, relativePath: "new.swift", maxBytes: 1024, maxLines: 10),
      .text(lines: ["let a = 1", "let b = 2", "let c = 3"], truncated: false, maxLines: 10)
    )
    XCTAssertEqual(
      BotInspectorPanel.loadUntrackedPreview(checkoutRoot: root.path, relativePath: "new.swift", maxBytes: 1024, maxLines: 2),
      .text(lines: ["let a = 1", "let b = 2"], truncated: true, maxLines: 2)
    )
    XCTAssertEqual(
      BotInspectorPanel.loadUntrackedPreview(checkoutRoot: root.path, relativePath: "new.swift", maxBytes: 9, maxLines: 10),
      .text(lines: ["let a = 1"], truncated: true, maxLines: 10)
    )

    let binURL = root.appendingPathComponent("image.bin")
    try Data([0x89, 0x50, 0x4E, 0x47, 0x00, 0x01]).write(to: binURL)
    XCTAssertEqual(
      BotInspectorPanel.loadUntrackedPreview(checkoutRoot: root.path, relativePath: "image.bin"),
      .binary
    )

    let subDir = root.appendingPathComponent("folder", isDirectory: true)
    try fm.createDirectory(at: subDir, withIntermediateDirectories: true)
    XCTAssertEqual(
      BotInspectorPanel.loadUntrackedPreview(checkoutRoot: root.path, relativePath: "folder"),
      .unavailable
    )
    XCTAssertEqual(
      BotInspectorPanel.loadUntrackedPreview(checkoutRoot: root.path, relativePath: "missing.txt"),
      .unavailable
    )
    XCTAssertEqual(
      BotInspectorPanel.loadUntrackedPreview(checkoutRoot: nil, relativePath: "new.swift"),
      .unavailable
    )
  }

  func testLiveExecutionStepsDeduplicateSanitizeFilterAdvisoryAndCap() {
    let events: [AgentLiveActivityEvent] = [
      AgentLiveActivityEvent(
        phase: "tool", label: "read_repository_file", detail: nil, status: "running",
        startedAt: "2026-12-31T12:00:00Z", completedAt: nil, toolCallId: "c1", eventId: "e1"
      ),
      AgentLiveActivityEvent(
        phase: "tool", label: "read_repository_file", detail: nil, status: "completed",
        startedAt: "2026-12-31T12:00:00Z", completedAt: nil, toolCallId: "c2", eventId: "e2"
      ),
      AgentLiveActivityEvent(
        phase: "tool", label: "record_learning", detail: nil, status: "failed",
        startedAt: "2026-12-31T12:00:00Z", completedAt: nil, toolCallId: "c3", eventId: "e3"
      ),
      AgentLiveActivityEvent(
        phase: "tool", label: "mcp__custom_unknown", detail: nil, status: "completed",
        startedAt: "2026-12-31T12:00:00Z", completedAt: nil, toolCallId: "c4", eventId: "e4"
      ),
      AgentLiveActivityEvent(
        phase: "tool", label: "ios.xcode_test", detail: nil, status: "running",
        startedAt: "2026-12-31T12:00:00Z", completedAt: nil, toolCallId: "c5", eventId: "e5"
      ),
    ]

    let steps = BotLiveFeedbackProjection.liveExecutionSteps(from: events)
    XCTAssertEqual(steps.count, 3)
    XCTAssertEqual(steps[0].title, BotLiveFeedbackProjection.userFacingStageTitle(for: "read_repository_file"))
    XCTAssertEqual(steps[0].status, .completed)
    XCTAssertEqual(steps[1].title, BotLiveFeedbackProjection.userFacingStageTitle(for: "mcp__custom_unknown"))
    XCTAssertFalse(steps[1].title.contains("mcp__"))
    XCTAssertEqual(steps[2].title, BotLiveFeedbackProjection.userFacingStageTitle(for: "ios.xcode_test"))
    XCTAssertEqual(steps[2].status, .running)

    let capped = BotLiveFeedbackProjection.liveExecutionSteps(from: events, limit: 2)
    XCTAssertEqual(capped.count, 2)
    XCTAssertEqual(capped.last?.status, .running)
  }

  func testCondensedReasoningPreviewExtractsLatestLineAndTruncates() {
    XCTAssertNil(BotLiveFeedbackProjection.condensedReasoningPreview(from: "   \n  "))
    XCTAssertEqual(
      BotLiveFeedbackProjection.condensedReasoningPreview(from: "First line\n**Checking** `BotStreamingRowView`"),
      "Checking BotStreamingRowView"
    )
    let longLine = String(repeating: "a", count: 200)
    let truncated = BotLiveFeedbackProjection.condensedReasoningPreview(from: longLine, maxChars: 20)
    XCTAssertEqual(truncated?.count, 20)
    XCTAssertTrue(truncated?.hasSuffix("…") == true)
  }
}
