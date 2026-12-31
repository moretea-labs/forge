import XCTest

@testable import ForgeNative

@MainActor
final class ConversationWindowEngineTests: XCTestCase {
  func testKeyNodeIndexerRecordsOnlyUserTurnsAndTaskMilestones() {
    let messages = [
      ChatMessage(id: "u1", role: "user", text: "帮我检查构建问题"),
      ChatMessage(id: "a1", role: "assistant", text: "好的，收到"),  // short ack -> skipped
      ChatMessage(id: "a2", role: "assistant", text: "已完成编译修复", toolActivityCount: 3),
      ChatMessage(id: "a3", role: "assistant", text: "重新连接中…"),  // noisy status -> skipped
      ChatMessage(id: "u2", role: "user", text: "继续部署预览版"),
    ]

    let nodes = ConversationKeyNodeIndexer.buildIndex(from: messages)
    XCTAssertEqual(nodes.map(\.id), ["u1", "a2", "u2"])
    XCTAssertEqual(nodes[0].kind, .userTurn)
    XCTAssertEqual(nodes[1].kind, .taskMilestone)
    XCTAssertEqual(nodes[1].toolCount, 3)
  }

  func testSegmentedCacheRespectsTTLAndFreshnessAndLRU() {
    let cache = ConversationSegmentCache(indexTTL: 60, windowTTL: 30, maxThreads: 2)
    let t0 = Date(timeIntervalSince1970: 1000)

    let m1 = [ChatMessage(id: "m1", role: "user", text: "第一条")]
    let idx1 = cache.cachedIndex(for: "t1", messages: m1, now: t0)
    XCTAssertEqual(idx1.count, 1)

    // Freshness invalidates when message count changes
    let m2 = m1 + [ChatMessage(id: "m2", role: "user", text: "第二条")]
    let idx2 = cache.cachedIndex(for: "t1", messages: m2, now: t0.addingTimeInterval(5))
    XCTAssertEqual(idx2.count, 2)

    // Window state expires after windowTTL
    cache.saveWindowState(threadId: "t1", range: 10..<20, anchorMessageId: "m15", now: t0)
    XCTAssertNotNil(
      cache.restoreWindowState(for: "t1", totalCount: 50, now: t0.addingTimeInterval(10))
    )
    XCTAssertNil(
      cache.restoreWindowState(for: "t1", totalCount: 50, now: t0.addingTimeInterval(35))
    )

    // LRU cap evicts oldest accessed thread
    _ = cache.cachedIndex(for: "t2", messages: m1, now: t0.addingTimeInterval(40))
    _ = cache.cachedIndex(for: "t3", messages: m1, now: t0.addingTimeInterval(41))
    // t1 was older than t2 & t3, so t1 is evicted; restoreWindowState on t1 was already expired
    XCTAssertEqual(
      cache.cachedIndex(for: "t2", messages: m1, now: t0.addingTimeInterval(42)).count, 1)
  }

  func testConversationWindowModelTracksNearBottomEvenWithoutKeyNodes() {
    let model = ConversationWindowModel()
    let shortMessages = [
      ChatMessage(id: "a1", role: "assistant", text: "好的"),
      ChatMessage(id: "a2", role: "assistant", text: "收到"),
    ]
    model.sync(threadId: "t-short", messages: shortMessages, isStreaming: false)
    XCTAssertTrue(model.isNearBottom)
    XCTAssertFalse(model.showsJumpToLatest)

    model.updateReadingProgress(0.45, totalCount: shortMessages.count)
    XCTAssertFalse(model.isNearBottom)
    XCTAssertTrue(model.showsJumpToLatest)

    model.updateReadingProgress(0.95, totalCount: shortMessages.count)
    XCTAssertTrue(model.isNearBottom)
    XCTAssertFalse(model.showsJumpToLatest)

    model.updateReadingProgress(0.20, totalCount: shortMessages.count)
    XCTAssertTrue(model.showsJumpToLatest)
    model.markNearBottom()
    XCTAssertTrue(model.isNearBottom)
    XCTAssertFalse(model.showsJumpToLatest)
  }

  func testSubsystemFloatingBotDockResolvesLiveStreamAndBlocksStaleReplyFlash() {
    let prior = ChatMessage(id: "old-msg", role: "assistant", text: "旧回复")
    let fresh = ChatMessage(id: "new-msg", role: "assistant", text: "## 最新结果\n已完成更新")

    // Before new turn flips busy, matching baseline must NOT flash the stale prior reply
    XCTAssertNil(
      SubsystemFloatingBotDock.resolveDisplayedReply(
        isBusy: false,
        streamedAnswer: "",
        latestAssistantMessage: prior,
        baselineAssistantMessageId: "old-msg"
      )
    )

    // While busy with live streaming tokens, surface progressive answer immediately
    XCTAssertEqual(
      SubsystemFloatingBotDock.resolveDisplayedReply(
        isBusy: true,
        streamedAnswer: "  正在分析中…  ",
        latestAssistantMessage: prior,
        baselineAssistantMessageId: "old-msg"
      ),
      "正在分析中…"
    )

    // While busy before tokens arrive, return nil so live status spinner shows
    XCTAssertNil(
      SubsystemFloatingBotDock.resolveDisplayedReply(
        isBusy: true,
        streamedAnswer: "   ",
        latestAssistantMessage: prior,
        baselineAssistantMessageId: "old-msg"
      )
    )

    // Once finalized with a newer message ID, display the fresh assistant reply
    XCTAssertEqual(
      SubsystemFloatingBotDock.resolveDisplayedReply(
        isBusy: false,
        streamedAnswer: "",
        latestAssistantMessage: fresh,
        baselineAssistantMessageId: "old-msg"
      ),
      "## 最新结果\n已完成更新"
    )
  }

  func testBotCompactLiveFeedbackAndCompactSurfaceParity() throws {
    // Uses canonical BotLiveFeedbackProjection status when liveActivity is nil
    XCTAssertEqual(
      BotCompactLiveFeedback.statusText(
        liveActivity: nil,
        hasPendingDecision: false,
        hasStreamedAnswer: false,
        fallback: "fallback-status"
      ),
      L10n.t("feedback.live.waitingForModel")
    )
    XCTAssertEqual(
      BotCompactLiveFeedback.statusText(
        liveActivity: nil,
        hasPendingDecision: true,
        hasStreamedAnswer: false,
        fallback: "fallback-status"
      ),
      L10n.t("task.decision.bannerTitle")
    )
    XCTAssertEqual(
      BotCompactLiveFeedback.statusText(
        liveActivity: nil,
        hasPendingDecision: false,
        hasStreamedAnswer: true,
        fallback: "fallback-status"
      ),
      L10n.t("feedback.live.generatingReply")
    )

    // Verify SubsystemFloatingBotDock and ForgeMenuBarPopoverView share compact streaming parity
    let uiDir = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent("Sources/ForgeNative/UI")

    let spotlightSrc = try String(
      contentsOf: uiDir.appendingPathComponent("BotSpotlightStreamingRow.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(spotlightSrc.contains("static func recentSteps("))
    XCTAssertTrue(spotlightSrc.contains("if !liveSteps.isEmpty || !trimmedAnswer.isEmpty"))

    let dockSrc = try String(
      contentsOf: uiDir.appendingPathComponent("SubsystemFloatingBotDock.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(dockSrc.contains("BotCompactLiveFeedback.statusText"))
    XCTAssertTrue(dockSrc.contains("BotCompactLiveFeedback.recentSteps"))
    XCTAssertTrue(dockSrc.contains("if !liveSteps.isEmpty || displayedReply != nil"))
    XCTAssertTrue(dockSrc.contains(".onChange(of: isBusy)"))
    XCTAssertTrue(dockSrc.contains("BotCompactLiveStepsList"))
    XCTAssertTrue(dockSrc.contains("BotJumpToLatestPill"))
    XCTAssertTrue(dockSrc.contains("throttle(for: .milliseconds(140)"))
    XCTAssertFalse(dockSrc.contains("DispatchQueue.main.async"))

    let menuBarSrc = try String(
      contentsOf: uiDir.appendingPathComponent("ForgeMenuBarPopoverView.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(menuBarSrc.contains("BotCompactLiveFeedback.statusText"))
    XCTAssertTrue(menuBarSrc.contains("ForgeMenuBarRunningRow"))
    XCTAssertTrue(menuBarSrc.contains("@ObservedObject var streamState: AgentStreamState"))

    let inlineStripSrc = try String(
      contentsOf: uiDir.appendingPathComponent("AgentInlineActivityStrip.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(inlineStripSrc.contains("BotCompactLiveFeedback.statusText"))
    XCTAssertTrue(BotCompactLiveFeedback.recentSteps(from: nil).isEmpty)
    XCTAssertTrue(BotCompactLiveFeedback.recentSteps(from: [], limit: 0).isEmpty)
  }
}
