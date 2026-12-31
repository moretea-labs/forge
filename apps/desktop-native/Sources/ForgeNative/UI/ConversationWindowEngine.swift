import Foundation
import SwiftUI

enum ConversationHistoryTier: String, Equatable, Sendable {
  case hot
  case warm
  case cold
}

struct ConversationHistorySegmentSummary: Equatable, Sendable {
  let tier: ConversationHistoryTier
  let messageCount: Int
  let range: Range<Int>
  let highlights: [String]
  let toolCallCount: Int
}

enum ConversationKeyNodeKind: String, Equatable, Sendable {
  case userTurn
  case taskMilestone
}

struct ConversationKeyNode: Identifiable, Equatable, Sendable {
  let id: String
  let messageIndex: Int
  let kind: ConversationKeyNodeKind
  let summary: String
  let toolCount: Int
  let createdAt: Date
}

enum ConversationKeyNodeIndexer {
  static func buildIndex(from messages: [ChatMessage]) -> [ConversationKeyNode] {
    var result: [ConversationKeyNode] = []
    result.reserveCapacity(max(4, messages.count / 3))

    for (idx, msg) in messages.enumerated() {
      let trimmed = msg.text.trimmingCharacters(in: .whitespacesAndNewlines)
      if msg.role == "user" {
        guard !trimmed.isEmpty || !(msg.attachmentNames ?? []).isEmpty else { continue }
        let label = trimmed.isEmpty ? L10n.t("conversationWindow.attachmentMessage") : singleLineSummary(trimmed, limit: 42)
        result.append(
          ConversationKeyNode(
            id: msg.id,
            messageIndex: idx,
            kind: .userTurn,
            summary: label,
            toolCount: 0,
            createdAt: msg.createdAt
          )
        )
      } else {
        let tools = max(msg.toolActivityCount ?? 0, msg.activityEvents?.count ?? 0)
        let isMilestone =
          tools > 0
          || msg.requirementId != nil
          || trimmed.count >= 240
        guard isMilestone, !trimmed.isEmpty || tools > 0 else { continue }
        let fallback = tools > 0 ? L10n.t("conversationWindow.completedToolCalls", "\(tools)") : L10n.t("conversationWindow.keyReply")
        let label = trimmed.isEmpty ? fallback : singleLineSummary(trimmed, limit: 42)
        result.append(
          ConversationKeyNode(
            id: msg.id,
            messageIndex: idx,
            kind: .taskMilestone,
            summary: label,
            toolCount: tools,
            createdAt: msg.createdAt
          )
        )
      }
    }
    return result
  }

  private static func singleLineSummary(_ text: String, limit: Int) -> String {
    let collapsed =
      text
      .replacingOccurrences(of: "\n", with: " ")
      .replacingOccurrences(of: "\t", with: " ")
      .split(separator: " ", omittingEmptySubsequences: true)
      .joined(separator: " ")
    if collapsed.count <= limit { return collapsed }
    let endIndex = collapsed.index(collapsed.startIndex, offsetBy: limit)
    return String(collapsed[..<endIndex]) + "…"
  }
}

@MainActor
final class ConversationSegmentCache {
  static let shared = ConversationSegmentCache()

  struct IndexEntry {
    let nodes: [ConversationKeyNode]
    let messageCount: Int
    let lastMessageId: String?
    var cachedAt: Date
    var lastAccessedAt: Date
  }

  struct WindowEntry {
    let lowerBound: Int
    let upperBound: Int
    let anchorMessageId: String?
    var cachedAt: Date
    var lastAccessedAt: Date
  }

  private let indexTTL: TimeInterval
  private let windowTTL: TimeInterval
  private let maxThreads: Int

  private var indexEntries: [String: IndexEntry] = [:]
  private var windowEntries: [String: WindowEntry] = [:]

  init(
    indexTTL: TimeInterval = 600,
    windowTTL: TimeInterval = 300,
    maxThreads: Int = 24
  ) {
    self.indexTTL = indexTTL
    self.windowTTL = windowTTL
    self.maxThreads = max(1, maxThreads)
  }

  func cachedIndex(
    for threadId: String,
    messages: [ChatMessage],
    now: Date = Date()
  ) -> [ConversationKeyNode] {
    purgeExpired(now: now)
    let lastId = messages.last?.id
    if var existing = indexEntries[threadId],
      existing.messageCount == messages.count,
      existing.lastMessageId == lastId,
      now.timeIntervalSince(existing.cachedAt) <= indexTTL
    {
      existing.lastAccessedAt = now
      indexEntries[threadId] = existing
      return existing.nodes
    }

    let built = ConversationKeyNodeIndexer.buildIndex(from: messages)
    indexEntries[threadId] = IndexEntry(
      nodes: built,
      messageCount: messages.count,
      lastMessageId: lastId,
      cachedAt: now,
      lastAccessedAt: now
    )
    trimLRUIfNeeded()
    return built
  }

  func saveWindowState(
    threadId: String,
    range: Range<Int>,
    anchorMessageId: String?,
    now: Date = Date()
  ) {
    windowEntries[threadId] = WindowEntry(
      lowerBound: range.lowerBound,
      upperBound: range.upperBound,
      anchorMessageId: anchorMessageId,
      cachedAt: now,
      lastAccessedAt: now
    )
    trimLRUIfNeeded()
  }

  func restoreWindowState(
    for threadId: String,
    totalCount: Int,
    now: Date = Date()
  ) -> (range: Range<Int>, anchorMessageId: String?)? {
    purgeExpired(now: now)
    guard totalCount > 0, var entry = windowEntries[threadId] else { return nil }
    guard now.timeIntervalSince(entry.cachedAt) <= windowTTL else {
      windowEntries.removeValue(forKey: threadId)
      return nil
    }
    entry.lastAccessedAt = now
    windowEntries[threadId] = entry
    let lower = max(0, min(entry.lowerBound, totalCount - 1))
    let upper = max(lower + 1, min(entry.upperBound, totalCount))
    return (lower..<upper, entry.anchorMessageId)
  }

  func invalidate(threadId: String) {
    indexEntries.removeValue(forKey: threadId)
    windowEntries.removeValue(forKey: threadId)
  }

  func purgeExpired(now: Date = Date()) {
    indexEntries = indexEntries.filter { now.timeIntervalSince($0.value.cachedAt) <= indexTTL }
    windowEntries = windowEntries.filter { now.timeIntervalSince($0.value.cachedAt) <= windowTTL }
  }

  private func trimLRUIfNeeded() {
    if indexEntries.count > maxThreads {
      let overflow = indexEntries.count - maxThreads
      let sortedKeys = indexEntries.sorted { $0.value.lastAccessedAt < $1.value.lastAccessedAt }
        .prefix(overflow)
        .map(\.key)
      for key in sortedKeys { indexEntries.removeValue(forKey: key) }
    }
    if windowEntries.count > maxThreads {
      let overflow = windowEntries.count - maxThreads
      let sortedKeys = windowEntries.sorted { $0.value.lastAccessedAt < $1.value.lastAccessedAt }
        .prefix(overflow)
        .map(\.key)
      for key in sortedKeys { windowEntries.removeValue(forKey: key) }
    }
  }
}

@MainActor
final class ConversationWindowModel: ObservableObject {
  @Published private(set) var loadedRange: Range<Int> = 0..<0
  @Published private(set) var keyNodes: [ConversationKeyNode] = []
  @Published var highlightedNodeId: String?
  @Published var readingNodeId: String?
  @Published private(set) var isAnchoredToTail: Bool = true
  @Published private(set) var isNearBottom: Bool = true

  var showsJumpToLatest: Bool {
    !isNearBottom || !isAnchoredToTail
  }

  private var currentThreadId: String = ""
  private var preloadTask: Task<Void, Never>?
  private let tailWindowSize = 24
  private let warmWindowSize = 36
  private let primaryRadius = 4
  private let preloadRadius = 12
  private let scrollSegmentStep = 18

  deinit {
    preloadTask?.cancel()
  }

  func sync(threadId: String, messages: [ChatMessage], isStreaming: Bool) {
    let count = messages.count
    let threadChanged = currentThreadId != threadId
    if threadChanged {
      preloadTask?.cancel()
      currentThreadId = threadId
      highlightedNodeId = nil
      if let restored = ConversationSegmentCache.shared.restoreWindowState(
        for: threadId, totalCount: count
      ), !isStreaming {
        loadedRange = restored.range
        highlightedNodeId = restored.anchorMessageId
        isAnchoredToTail = restored.range.upperBound >= count
        isNearBottom = isAnchoredToTail
      } else {
        loadedRange = Self.tailRange(totalCount: count, size: tailWindowSize)
        isAnchoredToTail = true
        isNearBottom = true
      }
    } else if count == 0 {
      loadedRange = 0..<0
      isAnchoredToTail = true
      isNearBottom = true
    } else if isAnchoredToTail || isStreaming {
      let lower = max(0, min(loadedRange.lowerBound, max(0, count - tailWindowSize)))
      loadedRange = lower..<count
      isAnchoredToTail = true
    } else {
      let lower = max(0, min(loadedRange.lowerBound, count - 1))
      let upper = max(lower + 1, min(loadedRange.upperBound, count))
      loadedRange = lower..<upper
    }

    keyNodes = ConversationSegmentCache.shared.cachedIndex(for: threadId, messages: messages)
  }

  func jumpToNode(
    _ node: ConversationKeyNode,
    totalCount: Int,
    scrollProxy: ScrollViewProxy
  ) {
    guard totalCount > 0 else { return }
    preloadTask?.cancel()

    let idx = max(0, min(node.messageIndex, totalCount - 1))
    let primaryLower = max(0, idx - primaryRadius)
    let primaryUpper = min(totalCount, idx + primaryRadius + 1)
    loadedRange = primaryLower..<primaryUpper
    highlightedNodeId = node.id
    isAnchoredToTail = primaryUpper >= totalCount
    isNearBottom = false

    ConversationSegmentCache.shared.saveWindowState(
      threadId: currentThreadId,
      range: loadedRange,
      anchorMessageId: node.id
    )

    DispatchQueue.main.async {
      withAnimation(.easeOut(duration: 0.16)) {
        scrollProxy.scrollTo(node.id, anchor: .center)
      }
    }

    // After primary target renders, immediately preload adjacent context around the node
    let targetThread = currentThreadId
    preloadTask = Task { [weak self] in
      try? await Task.sleep(nanoseconds: 75_000_000)
      guard !Task.isCancelled, let self, self.currentThreadId == targetThread else { return }
      let expandedLower = max(0, idx - self.preloadRadius)
      let expandedUpper = min(totalCount, idx + self.preloadRadius + 1)
      let mergedLower = min(self.loadedRange.lowerBound, expandedLower)
      let mergedUpper = max(self.loadedRange.upperBound, expandedUpper)
      if mergedLower != self.loadedRange.lowerBound || mergedUpper != self.loadedRange.upperBound {
        self.loadedRange = mergedLower..<mergedUpper
        self.isAnchoredToTail = mergedUpper >= totalCount
        ConversationSegmentCache.shared.saveWindowState(
          threadId: targetThread,
          range: self.loadedRange,
          anchorMessageId: node.id
        )
      }
    }
  }


  func jumpToMessageId(_ targetId: String, in messages: [ChatMessage], scrollProxy: ScrollViewProxy) {
    guard let idx = messages.firstIndex(where: { $0.id == targetId }) else { return }
    if loadedRange.contains(idx) {
      scrollProxy.scrollTo(targetId, anchor: .center)
    } else {
      let node = ConversationKeyNode(
        id: targetId,
        messageIndex: idx,
        kind: messages[idx].role == "user" ? .userTurn : .taskMilestone,
        summary: "",
        toolCount: 0,
        createdAt: messages[idx].createdAt
      )
      jumpToNode(node, totalCount: messages.count, scrollProxy: scrollProxy)
    }
  }

  func loadOlderSegment(
    totalCount: Int,
    messages: [ChatMessage] = [],
    scrollProxy: ScrollViewProxy? = nil
  ) {
    guard totalCount > 0, loadedRange.lowerBound > 0 else { return }
    let anchorId: String? =
      loadedRange.lowerBound < messages.count ? messages[loadedRange.lowerBound].id : nil
    let nextLower = max(0, loadedRange.lowerBound - scrollSegmentStep)
    loadedRange = nextLower..<min(totalCount, loadedRange.upperBound)
    ConversationSegmentCache.shared.saveWindowState(
      threadId: currentThreadId,
      range: loadedRange,
      anchorMessageId: highlightedNodeId
    )
    if let anchorId, let scrollProxy {
      DispatchQueue.main.async {
        scrollProxy.scrollTo(anchorId, anchor: .top)
      }
    }
  }

  func updateReadingProgress(_ progress: Double, totalCount: Int) {
    let clamped = min(max(progress, 0), 1)
    let nextNearBottom = isAnchoredToTail && clamped >= 0.90
    if isNearBottom != nextNearBottom {
      isNearBottom = nextNearBottom
    }
    guard totalCount > 0, !keyNodes.isEmpty, !loadedRange.isEmpty else { return }
    let span = max(0, loadedRange.count - 1)
    let approxIndex = loadedRange.lowerBound + Int((Double(span) * clamped).rounded())
    let nearest =
      keyNodes.last(where: { $0.messageIndex <= approxIndex }) ?? keyNodes.first
    if readingNodeId != nearest?.id {
      readingNodeId = nearest?.id
    }
  }

  func markNearBottom() {
    if isAnchoredToTail && !isNearBottom {
      isNearBottom = true
    }
  }

  func loadNewerSegment(totalCount: Int) {
    guard totalCount > 0, loadedRange.upperBound < totalCount else { return }
    let nextUpper = min(totalCount, loadedRange.upperBound + scrollSegmentStep)
    loadedRange = max(0, loadedRange.lowerBound)..<nextUpper
    isAnchoredToTail = nextUpper >= totalCount
    if isAnchoredToTail { isNearBottom = true }
    ConversationSegmentCache.shared.saveWindowState(
      threadId: currentThreadId,
      range: loadedRange,
      anchorMessageId: highlightedNodeId
    )
  }

  func jumpToLatest(totalCount: Int, scrollProxy: ScrollViewProxy, lastMessageId: String?) {
    preloadTask?.cancel()
    loadedRange = Self.tailRange(totalCount: totalCount, size: tailWindowSize)
    highlightedNodeId = nil
    isAnchoredToTail = true
    isNearBottom = true
    ConversationSegmentCache.shared.saveWindowState(
      threadId: currentThreadId,
      range: loadedRange,
      anchorMessageId: nil
    )
    let targetId = lastMessageId ?? "bot-stream-tail"
    DispatchQueue.main.async {
      scrollProxy.scrollTo(targetId, anchor: .bottom)
    }
  }

  func hiddenHistorySummary(
    totalCount: Int
  ) -> (warm: ConversationHistorySegmentSummary?, cold: ConversationHistorySegmentSummary?) {
    let hiddenCount = max(0, min(loadedRange.lowerBound, totalCount))
    guard hiddenCount > 0 else { return (nil, nil) }

    let warmLower = max(0, hiddenCount - warmWindowSize)
    let warmRange = warmLower..<hiddenCount
    let coldRange = 0..<warmLower

    let warmSummary = summarizeHiddenSegment(tier: .warm, range: warmRange)
    let coldSummary = coldRange.isEmpty ? nil : summarizeHiddenSegment(tier: .cold, range: coldRange)
    return (warmSummary, coldSummary)
  }

  private func summarizeHiddenSegment(
    tier: ConversationHistoryTier,
    range: Range<Int>
  ) -> ConversationHistorySegmentSummary {
    var highlights: [String] = []
    var seen = Set<String>()
    var toolCallCount = 0

    for node in keyNodes where range.contains(node.messageIndex) {
      toolCallCount += node.toolCount
      let trimmed = node.summary.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmed.isEmpty, highlights.count < 3 else { continue }
      let key = trimmed.lowercased()
      if seen.insert(key).inserted {
        highlights.append(trimmed)
      }
    }

    return ConversationHistorySegmentSummary(
      tier: tier,
      messageCount: range.count,
      range: range,
      highlights: highlights,
      toolCallCount: toolCallCount
    )
  }

  func visibleSlice(from messages: [ChatMessage]) -> ArraySlice<ChatMessage> {
    guard !messages.isEmpty, loadedRange.lowerBound < messages.count else { return [] }
    let upper = min(loadedRange.upperBound, messages.count)
    guard loadedRange.lowerBound < upper else { return [] }
    return messages[loadedRange.lowerBound..<upper]
  }

  private static func tailRange(totalCount: Int, size: Int) -> Range<Int> {
    guard totalCount > 0 else { return 0..<0 }
    return max(0, totalCount - size)..<totalCount
  }
}
