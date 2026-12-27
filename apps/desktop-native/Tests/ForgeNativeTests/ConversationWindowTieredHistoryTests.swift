import Foundation
import Testing
@testable import ForgeNative

@Suite("ConversationWindowTieredHistoryTests")
@MainActor
struct ConversationWindowTieredHistoryTests {
  private func makeMessages(count: Int) -> [ChatMessage] {
    let base = Date(timeIntervalSince1970: 1_766_800_000)
    return (0..<count).map { idx in
      let isUser = idx.isMultiple(of: 2)
      let message = ChatMessage(
        id: "msg-\(idx)",
        role: isUser ? "user" : "assistant",
        text: isUser ? "Topic \(idx / 2)" : "Detailed response \(idx) " + String(repeating: "x", count: 260),
        toolActivityCount: isUser ? nil : (idx % 4 == 1 ? 2 : 0),
        createdAt: base.addingTimeInterval(Double(idx * 10))
      )
      return message
    }
  }

  @Test("Short conversation stays fully hot with no warm or cold summary")
  func shortConversationStaysHot() {
    let model = ConversationWindowModel()
    let messages = makeMessages(count: 12)
    model.sync(threadId: "thread-short-\(UUID().uuidString)", messages: messages, isStreaming: false)

    let summary = model.hiddenHistorySummary(totalCount: messages.count)
    #expect(summary.warm == nil)
    #expect(summary.cold == nil)
    #expect(model.loadedRange == 0..<12)
  }

  @Test("Medium conversation produces warm compressed summary without cold tier")
  func mediumConversationProducesWarmSummary() {
    let model = ConversationWindowModel()
    let messages = makeMessages(count: 48)
    model.sync(threadId: "thread-warm-\(UUID().uuidString)", messages: messages, isStreaming: false)

    // tailWindowSize = 24, so hidden = 0..<24 (all within warmWindowSize = 36)
    let summary = model.hiddenHistorySummary(totalCount: messages.count)
    #expect(summary.cold == nil)
    let warm = summary.warm
    #expect(warm != nil)
    #expect(warm?.tier == .warm)
    #expect(warm?.range == 0..<24)
    #expect(warm?.messageCount == 24)
    #expect((warm?.highlights.isEmpty) == false)
    #expect((warm?.highlights.count ?? 0) <= 3)
    #expect((warm?.toolCallCount ?? 0) > 0)
  }

  @Test("Long conversation partitions hidden messages into cold and warm tiers and shrinks on loadOlderSegment")
  func longConversationColdAndWarmPartition() {
    let model = ConversationWindowModel()
    let messages = makeMessages(count: 80)
    model.sync(threadId: "thread-long-\(UUID().uuidString)", messages: messages, isStreaming: false)

    // tailWindowSize = 24 -> hidden = 0..<56; warm = 20..<56 (36), cold = 0..<20 (20)
    let initial = model.hiddenHistorySummary(totalCount: messages.count)
    #expect(initial.warm?.tier == .warm)
    #expect(initial.warm?.range == 20..<56)
    #expect(initial.warm?.messageCount == 36)
    #expect(initial.cold?.tier == .cold)
    #expect(initial.cold?.range == 0..<20)
    #expect(initial.cold?.messageCount == 20)

    // Load older segment (18): hidden becomes 0..<38 -> warm = 2..<38 (36), cold = 0..<2 (2)
    model.loadOlderSegment(totalCount: messages.count, messages: messages)
    let afterFirstLoad = model.hiddenHistorySummary(totalCount: messages.count)
    #expect(afterFirstLoad.warm?.range == 2..<38)
    #expect(afterFirstLoad.cold?.range == 0..<2)

    // Load older segment (18) again: hidden becomes 0..<20 -> warm = 0..<20, cold = nil
    model.loadOlderSegment(totalCount: messages.count, messages: messages)
    let afterSecondLoad = model.hiddenHistorySummary(totalCount: messages.count)
    #expect(afterSecondLoad.cold == nil)
    #expect(afterSecondLoad.warm?.range == 0..<20)

    // Third load older segment (18): hidden becomes 0..<2 -> warm = 0..<2, cold = nil
    model.loadOlderSegment(totalCount: messages.count, messages: messages)
    let afterThirdLoad = model.hiddenHistorySummary(totalCount: messages.count)
    #expect(afterThirdLoad.cold == nil)
    #expect(afterThirdLoad.warm?.range == 0..<2)

    // Final load older segment brings lowerBound to 0 -> both summaries nil
    model.loadOlderSegment(totalCount: messages.count, messages: messages)
    let afterAllLoaded = model.hiddenHistorySummary(totalCount: messages.count)
    #expect(afterAllLoaded.warm == nil)
    #expect(afterAllLoaded.cold == nil)
  }

  @Test("BotThreadHistoryPopover accepts nil onNewThread for Bot mode suppression")
  func botThreadHistoryPopoverAllowsNilNewThread() {
    let popover = BotThreadHistoryPopover(
      botName: "Forge",
      threads: [],
      onSelectThread: { _ in },
      onNewThread: nil
    )
    #expect(popover.onNewThread == nil)
  }
}
