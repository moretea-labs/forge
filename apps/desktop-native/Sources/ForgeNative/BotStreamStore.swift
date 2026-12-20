import Combine
import Foundation

/// Domain store isolating Bot inline system cards, decision sync receipts, and Hero transition state
/// from monolithic `NativeWorkspace`.
@MainActor
final class BotStreamStore: ObservableObject {
  static let shared = BotStreamStore()

  @Published private(set) var inlineItemsByThread: [String: [BotInlineSystemItem]] = [:]
  @Published private(set) var decisionReceiptsByBot: [String: [BotDecisionSyncReceipt]] = [:]
  @Published var heroTransitionedThreadIds: Set<String> = []

  func items(for threadId: String?) -> [BotInlineSystemItem] {
    guard let threadId, !threadId.isEmpty else { return [] }
    return inlineItemsByThread[threadId] ?? []
  }

  func decisionReceipts(forBot botId: String) -> [BotDecisionSyncReceipt] {
    decisionReceiptsByBot[botId] ?? []
  }

  func recordDecisionReceipt(
    requestId: String,
    botId: String,
    title: String,
    outcomeLabel: String,
    source: BotDecisionSyncSource
  ) {
    var list = decisionReceiptsByBot[botId] ?? []
    list.removeAll { $0.requestId == requestId }
    list.append(
      BotDecisionSyncReceipt(
        id: "\(requestId)-\(UUID().uuidString)",
        requestId: requestId,
        botId: botId,
        title: title,
        outcomeLabel: outcomeLabel,
        source: source,
        resolvedAt: Date()
      )
    )
    if list.count > 4 {
      list.removeFirst(list.count - 4)
    }
    decisionReceiptsByBot[botId] = list
  }

  func dismissDecisionReceipt(id: String, botId: String) {
    guard var list = decisionReceiptsByBot[botId] else { return }
    list.removeAll { $0.id == id }
    decisionReceiptsByBot[botId] = list
  }

  @discardableResult
  func appendLocalCard(
    threadId: String,
    afterMessageId: String?,
    userPrompt: String,
    match: BotLocalIntentMatch,
    retryPromptOnResolve: String? = nil,
    autoExpandForm: Bool = false,
    prefillOrigin: String? = nil,
    prefillAccount: String? = nil
  ) -> BotInlineSystemItem {
    let item = BotInlineSystemItem(
      id: "bot-card-\(UUID().uuidString)",
      threadId: threadId,
      afterMessageId: afterMessageId,
      userPrompt: userPrompt,
      kind: match.kind,
      matchedRule: match.matchedRule,
      isExplicitSlashCommand: match.isExplicitSlashCommand,
      createdAt: Date(),
      retryPromptOnResolve: retryPromptOnResolve,
      autoExpandForm: autoExpandForm,
      prefillOrigin: prefillOrigin,
      prefillAccount: prefillAccount
    )
    var existing = inlineItemsByThread[threadId] ?? []
    existing.removeAll {
      $0.kind == match.kind && $0.resolvedSummary == nil && !$0.isBypassedToLLM
    }
    existing.append(item)
    inlineItemsByThread[threadId] = existing
    heroTransitionedThreadIds.insert(threadId)
    return item
  }

  func dismissCard(itemId: String, threadId: String) {
    guard var list = inlineItemsByThread[threadId] else { return }
    list.removeAll { $0.id == itemId }
    inlineItemsByThread[threadId] = list
  }

  func markBypassed(itemId: String, threadId: String) {
    guard var list = inlineItemsByThread[threadId],
      let idx = list.firstIndex(where: { $0.id == itemId })
    else { return }
    list[idx].isBypassedToLLM = true
    list[idx].isCollapsed = true
    inlineItemsByThread[threadId] = list
  }

  func markResolved(itemId: String, threadId: String, summary: String, collapse: Bool = true) {
    guard var list = inlineItemsByThread[threadId],
      let idx = list.firstIndex(where: { $0.id == itemId })
    else { return }
    list[idx].resolvedSummary = summary
    if collapse {
      list[idx].isCollapsed = true
    }
    inlineItemsByThread[threadId] = list
  }

  func reopenCard(itemId: String, threadId: String) {
    guard var list = inlineItemsByThread[threadId],
      let idx = list.firstIndex(where: { $0.id == itemId })
    else { return }
    list[idx].isCollapsed = false
    inlineItemsByThread[threadId] = list
  }

  func collapseCard(itemId: String, threadId: String) {
    guard var list = inlineItemsByThread[threadId],
      let idx = list.firstIndex(where: { $0.id == itemId })
    else { return }
    list[idx].isCollapsed = true
    inlineItemsByThread[threadId] = list
  }
}
