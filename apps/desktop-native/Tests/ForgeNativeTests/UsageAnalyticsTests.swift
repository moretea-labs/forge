import XCTest

@testable import ForgeNative

final class UsageAnalyticsTests: XCTestCase {
  func testAggregatesByBotModelProviderDateAndWorkModeIncludingAutoRouting() {
    let calendar = Calendar(identifier: .gregorian)
    let now = calendar.date(
      from: DateComponents(year: 2026, month: 12, day: 13, hour: 18, minute: 0))!
    let yesterday = calendar.date(byAdding: .day, value: -1, to: now)!

    let botA = ForgeBotProfile(id: "bot-alpha", name: "Alpha Bot")
    let botB = ForgeBotProfile(id: "bot-beta", name: "Beta Bot")

    let msg1 = ChatMessage(
      role: "assistant",
      text: "Auto routed reply",
      usage: AgentTokenUsage(
        inputTokens: 1000, outputTokens: 500, totalTokens: 1500, reportedRounds: 1, totalRounds: 1),
      providerUsed: "openai",
      modelUsed: "gpt-4o-mini",
      clientModeUsed: "bot",
      routingModeUsed: "auto",
      createdAt: now
    )
    let msg2 = ChatMessage(
      role: "assistant",
      text: "Agent execution reply",
      toolActivityCount: 2,
      usage: AgentTokenUsage(
        inputTokens: 3000, outputTokens: 1000, totalTokens: 4000, reportedRounds: 1, totalRounds: 1),
      providerUsed: "anthropic",
      modelUsed: "claude-3-7-sonnet",
      clientModeUsed: "agent",
      routingModeUsed: "strict_pin",
      createdAt: yesterday
    )
    let msg3 = ChatMessage(
      role: "assistant",
      text: "Bot chat without receipt",
      providerUsed: "google",
      modelUsed: "gemini-2.5-pro",
      clientModeUsed: "bot",
      routingModeUsed: "auto",
      createdAt: now
    )

    let thread1 = ChatThread(id: "t1", title: "Thread 1", botId: botA.id, messages: [msg1, msg3])
    let thread2 = ChatThread(
      id: "t2", title: "Thread 2", botId: botB.id, repoId: "repo_1", messages: [msg2])

    let snapshot = UsageAnalyticsEngine.build(
      threads: [thread1, thread2],
      bots: [botA, botB],
      filter: UsageFilterState(dateRange: .last7Days),
      seriesDimension: .workMode,
      now: now,
      calendar: calendar
    )

    XCTAssertEqual(snapshot.threadCount, 2)
    XCTAssertEqual(snapshot.assistantMessages, 3)
    XCTAssertEqual(snapshot.receiptMessages, 2)
    XCTAssertEqual(snapshot.missingReceiptMessages, 1)
    XCTAssertEqual(snapshot.totalTokens, 5500)
    XCTAssertEqual(snapshot.inputTokens, 4000)
    XCTAssertEqual(snapshot.outputTokens, 1500)
    XCTAssertEqual(snapshot.autoRoutedMessages, 2)
    XCTAssertEqual(snapshot.autoRoutedShare, 2.0 / 3.0, accuracy: 0.001)

    // Bot breakdown
    XCTAssertEqual(snapshot.botRows.count, 2)
    XCTAssertEqual(snapshot.botRows.first?.title, "Beta Bot")
    XCTAssertEqual(snapshot.botRows.first?.tokens, 4000)

    // Provider breakdown
    XCTAssertEqual(
      Set(snapshot.providerRows.map { $0.title }), ["Anthropic", "OpenAI", "Google Gemini"])

    // Model breakdown
    XCTAssertEqual(snapshot.modelRows.count, 3)
    XCTAssertEqual(snapshot.modelRows.first?.title, "claude-3-7-sonnet")
    XCTAssertFalse(snapshot.modelRows.first?.children.isEmpty ?? true)

    // WorkMode breakdown includes Auto 路由
    XCTAssertTrue(
      snapshot.workModeRows.contains(where: { $0.id == UsageWorkMode.autoRoute.rawValue }))
    XCTAssertTrue(
      snapshot.workModeRows.contains(where: { $0.id == UsageWorkMode.preferencePin.rawValue }))

    // Date breakdown & continuous 7-day time series
    XCTAssertEqual(snapshot.dateRows.count, 2)
    let distinctBuckets = Set(snapshot.timeSeries.map { $0.bucketKey })
    XCTAssertEqual(distinctBuckets.count, 7)
  }

  func testCrossFilteringByWorkModeAndPinnedDateNarrowsResults() {
    let calendar = Calendar(identifier: .gregorian)
    let now = calendar.date(
      from: DateComponents(year: 2026, month: 12, day: 13, hour: 15, minute: 0))!
    let yesterday = calendar.date(byAdding: .day, value: -1, to: now)!

    let msgTodayAuto = ChatMessage(
      role: "assistant",
      text: "Auto today",
      usage: AgentTokenUsage(
        inputTokens: 200, outputTokens: 100, totalTokens: 300, reportedRounds: 1, totalRounds: 1),
      providerUsed: "openai",
      modelUsed: "gpt-4o",
      clientModeUsed: "bot",
      routingModeUsed: "auto",
      createdAt: now
    )
    let msgYesterdayAuto = ChatMessage(
      role: "assistant",
      text: "Auto yesterday",
      usage: AgentTokenUsage(
        inputTokens: 400, outputTokens: 200, totalTokens: 600, reportedRounds: 1, totalRounds: 1),
      providerUsed: "openai",
      modelUsed: "gpt-4o",
      clientModeUsed: "bot",
      routingModeUsed: "auto",
      createdAt: yesterday
    )

    let thread = ChatThread(id: "t1", title: "T", messages: [msgTodayAuto, msgYesterdayAuto])

    var filter = UsageFilterState(dateRange: .last7Days)
    filter.workMode = .autoRoute
    filter.pinnedDateBucket = "2026-12-13"

    let snapshot = UsageAnalyticsEngine.build(
      threads: [thread],
      bots: [],
      filter: filter,
      now: now,
      calendar: calendar
    )

    XCTAssertEqual(snapshot.assistantMessages, 1)
    XCTAssertEqual(snapshot.totalTokens, 300)
    XCTAssertEqual(snapshot.dateRows.count, 1)
    XCTAssertEqual(snapshot.dateRows.first?.id, "2026-12-13")
  }
}
