import Foundation
import SwiftUI

extension KnowledgeWorkspaceView {
  static func splitHeadlineAndBody(_ text: String) -> (headline: String, preview: String) {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return ("", "") }
    let lines = trimmed
      .components(separatedBy: .newlines)
      .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { !$0.isEmpty }
    guard let firstLine = lines.first else { return (trimmed, "") }
    let cleanedFirst = firstLine
      .replacingOccurrences(of: #"^#{1,6}\s*"#, with: "", options: .regularExpression)
      .replacingOccurrences(of: #"^[-*•]\s+"#, with: "", options: .regularExpression)
      .replacingOccurrences(of: "**", with: "")
      .trimmingCharacters(in: .whitespacesAndNewlines)

    if lines.count > 1 {
      let headline = cleanedFirst.count > 68 ? String(cleanedFirst.prefix(68)) + "…" : cleanedFirst
      let rest = lines.dropFirst().joined(separator: " ")
        .replacingOccurrences(of: "**", with: "")
      return (headline, rest)
    }

    // Prefer splitting at a short topic-prefix colon ("主题：正文" or "Topic: body")
    // so cards and detail headers never duplicate the entire first sentence.
    if let colonRange = cleanedFirst.range(of: "：") ?? cleanedFirst.range(of: ": ") {
      let dist = cleanedFirst.distance(from: cleanedFirst.startIndex, to: colonRange.lowerBound)
      if dist >= 4 && dist <= 36 {
        let headline = String(cleanedFirst[..<colonRange.lowerBound]).trimmingCharacters(in: .whitespaces)
        let rest = String(cleanedFirst[colonRange.upperBound...]).trimmingCharacters(in: .whitespaces)
        if !rest.isEmpty {
          return (headline, rest)
        }
      }
    }

    let separators: [Character] = ["。", "；", ";", "\n"]
    if let sepIdx = cleanedFirst.firstIndex(where: { separators.contains($0) }) {
      let dist = cleanedFirst.distance(from: cleanedFirst.startIndex, to: sepIdx)
      if dist >= 10 && dist <= 72 {
        let headline = String(cleanedFirst[..<sepIdx]).trimmingCharacters(in: .whitespaces)
        let afterIdx = cleanedFirst.index(after: sepIdx)
        let rest = String(cleanedFirst[afterIdx...]).trimmingCharacters(in: .whitespaces)
        return (headline, rest)
      }
    }

    if cleanedFirst.count > 48 {
      let splitIdx = cleanedFirst.index(cleanedFirst.startIndex, offsetBy: 48)
      return (String(cleanedFirst[..<splitIdx]) + "…", cleanedFirst)
    }
    return (cleanedFirst, "")
  }

  func shortDateLabel(from iso: String?) -> String? {
    guard let iso, iso.count >= 10 else { return nil }
    let start = iso.index(iso.startIndex, offsetBy: 5)
    let end = iso.index(iso.startIndex, offsetBy: 10)
    return String(iso[start..<end])
  }

  func topTags(from items: [KnowledgeItemDetail]) -> [(tag: String, count: Int)] {
    var counts: [String: Int] = [:]
    var canonicalLabel: [String: String] = [:]
    for item in items {
      var seenInItem: Set<String> = []
      for concept in item.memory.concepts {
        let trimmed = concept.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { continue }
        let key = trimmed.lowercased()
        guard seenInItem.insert(key).inserted else { continue }
        counts[key, default: 0] += 1
        if canonicalLabel[key] == nil || trimmed == key {
          canonicalLabel[key] = trimmed
        }
      }
    }
    return counts
      .sorted { $0.value == $1.value ? $0.key < $1.key : $0.value > $1.value }
      .prefix(10)
      .map { (canonicalLabel[$0.key] ?? $0.key, $0.value) }
  }

  func localizedScopeLabel(_ kind: String) -> String {
    switch kind.lowercased() {
    case "project": return L10n.t("sidebar.projects")
    case "workspace", "global", "controller": return L10n.t("knowledgeWorkspace.global")
    case "requirement": return L10n.t("nav.requirements")
    case "unknown", "": return L10n.t("knowledgeWorkspace.unknownOwner")
    default: return kind
    }
  }

  func localizedLayerLabel(_ layer: String?) -> String? {
    switch layer?.lowercased() {
    case "knowledge": return L10n.t("knowledgeWorkspace.layerKnowledge")
    case "memory": return L10n.t("knowledgeWorkspace.layerMemory")
    default: return nil
    }
  }

  func resolveSelectedItem(in items: [KnowledgeItemDetail]) -> KnowledgeItemDetail? {
    if let selectedMemoryId, let match = items.first(where: { $0.memory.id == selectedMemoryId }) {
      return match
    }
    return items.first
  }

  func countBadgeText(items: [KnowledgeItemDetail], visibleCount: Int) -> String? {
    guard !items.isEmpty else { return nil }
    if selectedTag != nil { return "\(visibleCount) / \(items.count)" }
    let total = knowledgeStore.result?.totalCount ?? items.count
    if knowledgeStore.result?.hasMore == true && total > items.count {
      return "\(items.count) / \(total)"
    }
    return "\(total)"
  }

  func runKnowledgeSearch(forceOverviewRefresh: Bool = false) async {
    let targetRepoId = model.repoId
    let targetCheckoutId = model.checkoutId
    let targetCurrentProjectOnly = knowledgeStore.currentProjectOnly
    let contextGeneration = model.projectContextGeneration
    let targetOverviewScopeKey = KnowledgeWorkspaceStore.overviewScopeKey(
      repoId: targetRepoId,
      checkoutId: targetCheckoutId,
      currentProjectOnly: targetCurrentProjectOnly
    )
    let overviewScopeChanged = knowledgeStore.overviewScopeKey != targetOverviewScopeKey
    await knowledgeStore.searchKnowledge(
      repoId: targetRepoId,
      checkoutId: targetCheckoutId,
      isCurrent: { generation, targetQuery in
        model.knowledgeSearchRequestIsCurrent(
          generation,
          repoId: targetRepoId,
          checkoutId: targetCheckoutId,
          query: targetQuery,
          contextGeneration: contextGeneration
        )
      },
      onError: { message in knowledgeError = message }
    )
    if knowledgeStore.query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      || overviewScopeChanged || forceOverviewRefresh
    {
      await knowledgeStore.loadMemoryOverview(
        repoId: targetRepoId,
        checkoutId: targetCheckoutId,
        forceRefresh: forceOverviewRefresh,
        isCurrent: { generation in
          model.knowledgeOverviewRequestIsCurrent(
            generation,
            repoId: targetRepoId,
            checkoutId: targetCheckoutId,
            currentProjectOnly: targetCurrentProjectOnly,
            contextGeneration: contextGeneration
          )
        }
      )
    }
  }

  func applyPendingKnowledgeDeepLink() {
    guard let pendingId = navigationStore.pendingKnowledgeMemoryId, !pendingId.isEmpty else { return }
    selectedTag = nil
    selectedMemoryId = pendingId
    navigationStore.pendingKnowledgeMemoryId = nil
  }

  func routeToBot(_ prompt: String) {
    if let onReviseInBot {
      onReviseInBot(prompt)
    } else {
      ForgeWindowRouter.shared.summonBot(
        ForgeBotSummonRequest(prompt: prompt, contextTitle: L10n.t("nav.workflows"))
      )
    }
  }

  func refreshKnowledge() {
    Task { await runKnowledgeSearch() }
  }

  func refreshMemoryOverview() {
    let targetRepoId = model.repoId
    let targetCheckoutId = model.checkoutId
    let targetCurrentProjectOnly = knowledgeStore.currentProjectOnly
    let contextGeneration = model.projectContextGeneration
    Task {
      await knowledgeStore.loadMemoryOverview(
        repoId: targetRepoId,
        checkoutId: targetCheckoutId,
        forceRefresh: true,
        isCurrent: { generation in
          model.knowledgeOverviewRequestIsCurrent(
            generation,
            repoId: targetRepoId,
            checkoutId: targetCheckoutId,
            currentProjectOnly: targetCurrentProjectOnly,
            contextGeneration: contextGeneration
          )
        }
      )
    }
  }

  func markMemoryStale(_ target: KnowledgeItemDetail) {
    markingStaleId = target.memory.id
    knowledgeError = nil
    Task {
      let outcome = await knowledgeStore.markKnowledgeStale(
        target,
        repoId: model.repoId,
        checkoutId: model.checkoutId,
        refresh: { await runKnowledgeSearch(forceOverviewRefresh: true) }
      )
      markingStaleId = nil
      if outcome.ok {
        markedStaleId = target.memory.id
        try? await Task.sleep(for: .seconds(2))
        if markedStaleId == target.memory.id { markedStaleId = nil }
      } else if let err = outcome.errorMessage, !err.isEmpty {
        knowledgeError = err
      }
    }
  }
}
