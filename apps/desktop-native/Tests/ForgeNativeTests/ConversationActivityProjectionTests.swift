import XCTest

@testable import ForgeNative

final class ConversationActivityProjectionTests: XCTestCase {
  func testNaturalLanguageHighlightsDeduplicatesRawToolCommands() {
    let events = [
      AgentLiveActivityEvent(
        phase: "tool", label: "read_repository_file", detail: nil, status: "completed",
        startedAt: "2026-12-18T00:00:00Z", completedAt: "2026-12-18T00:00:01Z", toolCallId: "1"
      ),
      AgentLiveActivityEvent(
        phase: "tool", label: "read_repository_file", detail: nil, status: "completed",
        startedAt: "2026-12-18T00:00:01Z", completedAt: "2026-12-18T00:00:02Z", toolCallId: "2"
      ),
      AgentLiveActivityEvent(
        phase: "tool", label: "execute_command", detail: nil, status: "completed",
        startedAt: "2026-12-18T00:00:02Z", completedAt: "2026-12-18T00:00:03Z", toolCallId: "3"
      ),
      AgentLiveActivityEvent(
        phase: "tool", label: "repository_git_status", detail: nil, status: "running",
        startedAt: "2026-12-18T00:00:03Z", completedAt: nil, toolCallId: "4"
      ),
    ]

    let highlights = BotLiveFeedbackProjection.naturalLanguageHighlights(from: events)
    XCTAssertEqual(highlights.count, 3)
    XCTAssertFalse(highlights.contains(where: { $0.contains("_") }))
    XCTAssertNotNil(BotLiveFeedbackProjection.naturalLanguageSummaryLine(from: events, isRunning: true))
  }

  func testConversationActivitiesIncludeLiveAndRecentCompletedTurnsWithMessageIds() {
    let userMsg = ChatMessage(id: "u1", role: "user", text: "优化当前界面的活动展示闭环")
    let assistantMsg = ChatMessage(
      id: "a1",
      role: "assistant",
      text: "已完成右侧活动面板闭环优化，现在可直接定位到原消息。",
      activityEvents: [
        AgentLiveActivityEvent(
          phase: "tool", label: "apply_patch", detail: nil, status: "completed",
          startedAt: "2026-12-18T00:00:00Z", completedAt: "2026-12-18T00:00:01Z", toolCallId: "e1"
        )
      ]
    )
    let thread = ChatThread(
      id: "t1",
      title: "活动闭环",
      messages: [userMsg, assistantMsg]
    )
    let live = AgentLiveActivity(
      conversationId: "t1",
      status: "running",
      phase: "tool",
      toolActivityCount: 1,
      lastActivity: nil,
      startedAt: nil,
      updatedAt: nil,
      events: [
        AgentLiveActivityEvent(
          phase: "tool", label: "repository_git_diff", detail: nil, status: "running",
          startedAt: "2026-12-18T00:00:02Z", completedAt: nil, toolCallId: "e2"
        )
      ]
    )

    let entries = BotLiveFeedbackProjection.conversationActivities(
      thread: thread,
      liveActivity: live,
      isBusy: true
    )

    XCTAssertEqual(entries.count, 2)
    XCTAssertEqual(entries[0].state, .running)
    XCTAssertFalse(entries[0].summary.contains("repository_git_diff"))
    XCTAssertEqual(entries[1].state, .completed)
    XCTAssertEqual(entries[1].messageId, "a1")
    XCTAssertEqual(entries[1].title, "优化当前界面的活动展示闭环")
    XCTAssertFalse(entries[1].summary.contains("apply_patch"))
  }

  func testMarkdownReaderDetectsRichMarkdownAndExtractsHeadingTitle() {
    XCTAssertFalse(BotMarkdownReaderSheet.hasRichMarkdown("pong"))
    XCTAssertFalse(BotMarkdownReaderSheet.hasRichMarkdown("## Release Notes\n\n- item 1"))
    XCTAssertFalse(BotMarkdownReaderSheet.hasRichMarkdown("Col A | Col B\n| --- | --- |\n1 | 2"))
    XCTAssertTrue(BotMarkdownReaderSheet.hasRichMarkdown("```markdown\n## Release Notes\n\n- item 1\n```"))
    XCTAssertTrue(BotMarkdownReaderSheet.hasRichMarkdown("```md\n# Spec\n\nBody\n```"))
    XCTAssertTrue(BotMarkdownReaderSheet.hasRichMarkdown("```forge-doc\n# Report\n\nDetails\n```"))
    XCTAssertEqual(
      BotMarkdownReaderSheet.suggestedTitle(from: "# Forge Client 验收报告\n\n正文内容"),
      "Forge Client 验收报告"
    )
  }

  func testDocumentWorkspaceSplitsSectionsAndCompilesMarkedInstructions() {
    let md = """
    ## Overview

    First paragraph summary.

    ```swift
    let x = 1
    ```
    """
    let sections = BotDocumentSection.parse(md)
    XCTAssertEqual(sections.count, 3)
    XCTAssertEqual(sections[0].heading, "Overview")
    let prompt = BotDocumentAnnotation.compileInstructionPrompt(
      title: "Overview",
      annotations: [
        BotDocumentAnnotation(
          id: "a1", sectionIndex: 1, excerpt: "First paragraph summary.", instruction: "Expand with metrics"
        )
      ]
    )
    XCTAssertTrue(prompt.contains("First paragraph summary."))
    XCTAssertTrue(prompt.contains("Expand with metrics"))
  }
}
