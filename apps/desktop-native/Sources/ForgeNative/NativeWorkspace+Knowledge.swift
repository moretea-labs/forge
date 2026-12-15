import Combine
import ForgeExtensionHost
import Foundation
import SwiftUI

@MainActor
extension NativeWorkspace {
  nonisolated static func knowledgeAuditDetail(_ result: [String: Any]) -> KnowledgeAuditDetail? {
    guard JSONSerialization.isValidJSONObject(result),
      let bytes = try? JSONSerialization.data(withJSONObject: result)
    else { return nil }
    return try? JSONDecoder().decode(KnowledgeAuditDetail.self, from: bytes)
  }

  func readKnowledge(repoId: String, checkoutId: String?, query: String) async throws
    -> KnowledgeAuditDetail
  {
    var args: [String: Any] = ["repoId": repoId, "query": query]
    if let checkoutId { args["checkoutId"] = checkoutId }
    let value = try await ForgeBridge.request("read_project_knowledge", args)
    guard let parsed = Self.knowledgeAuditDetail(value) else {
      throw ForgeBridgeError.invalidResponse
    }
    return parsed
  }

  func recallKnowledge(repoId: String?, checkoutId: String?, query: String) async throws
    -> KnowledgeRecallDetail
  {
    var args: [String: Any] = [
      "query": String(query.prefix(160)), "recall": true,
    ]
    if let repoId, !repoId.isEmpty {
      args["repoId"] = repoId
      if let checkoutId, !checkoutId.isEmpty { args["checkoutId"] = checkoutId }
    }
    let result = try await ForgeBridge.requestCancellableProjectKnowledge(args)
    guard JSONSerialization.isValidJSONObject(result),
      let bytes = try? JSONSerialization.data(withJSONObject: result),
      let recall = try? JSONDecoder().decode(KnowledgeRecallDetail.self, from: bytes),
      recall.advisoryOnly
    else { throw ForgeBridgeError.invalidResponse }
    return recall
  }

  nonisolated static func shouldRecallContextOnTurn(
    messageCount: Int, alreadyRecalledInSession: Bool
  ) -> Bool {
    messageCount == 0 || !alreadyRecalledInSession
  }

  nonisolated static func advisoryKnowledgeText(_ recall: KnowledgeRecallDetail) -> String? {
    guard recall.advisoryOnly else { return nil }
    // The controller owns association and ranking. Prefer its contextual working
    // set, then retain legacy recall as a compatibility fallback. Never turn a
    // partial text slice into a complete knowledge assertion.
    let contextual = recall.contextualKnowledge.flatMap { $0.advisoryOnly ? $0 : nil }
    let candidates = (contextual?.items ?? []) + recall.items
    var seen = Set<String>()
    var lines: [String] = []
    var remainingBytes = 12 * 1024
    var omitted = false
    for item in candidates {
      let address = [item.scope?.kind ?? "", item.scope?.id ?? "", item.memoryId]
        .joined(separator: ":")
      guard seen.insert(address).inserted else { continue }
      let date = item.provenance?.recordedAt ?? "unknown"
      let layerPrefix = item.layer.map { "[\($0)] " } ?? ""
      let revision = item.revision.map { " r\($0)" } ?? ""
      let rejected =
        (item.recentUsage?.rejectedCount ?? 0) > 0
        ? "; earlier rejection recorded" : ""
      let line = "- \(layerPrefix)\(address)\(revision) [\(date)\(rejected)]: \(item.text)"
      let size = line.utf8.count + 1
      guard lines.count < 8, size <= remainingBytes else {
        omitted = true
        continue
      }
      lines.append(line)
      remainingBytes -= size
    }
    if omitted {
      lines.append("[Forge knowledge working set is bounded; additional items were not included.]")
    }
    if let resolved = recall.entityResolution?.resolved {
      let label = resolved.displayName ?? resolved.projectId
      lines.append("[Resolved advisory entity: \(label) (project: \(resolved.projectId))]")
    } else if recall.entityResolution?.ambiguous == true {
      lines.append(
        "[Forge entity resolution ambiguous: clarify target project/repository with the user before binding repository effects]"
      )
    }
    for guide in (recall.repositoryGuidance ?? []).prefix(5) {
      let partial = guide.truncated ? " (partial: read full source before editing)" : ""
      lines.append("[Current repository guidance: \(guide.path)\(partial)]\n\(guide.content)")
    }
    var seenGaps = Set<String>()
    let gaps = (recall.gaps + (contextual?.gaps ?? [])).filter { seenGaps.insert($0).inserted }
    if !gaps.isEmpty {
      lines.append("[Forge context gaps: \(gaps.prefix(3).joined(separator:", "))]")
    }
    return lines.isEmpty ? nil : lines.joined(separator: "\n")
  }

  func beginKnowledgeSearch() -> Int {
    knowledgeSearchRequestGeneration &+= 1
    return knowledgeSearchRequestGeneration
  }

  func knowledgeSearchRequestIsCurrent(
    _ generation: Int, repoId targetRepoId: String?, checkoutId targetCheckoutId: String?,
    query targetQuery: String, contextGeneration: Int
  ) -> Bool {
    generation == knowledgeSearchRequestGeneration
      && repoId == targetRepoId
      && checkoutId == targetCheckoutId
      && page == .knowledge
      && knowledgeQuery == targetQuery
      && projectContextGeneration == contextGeneration
  }

  func searchKnowledge() async {
    let targetRepoId = repoId
    let targetCheckoutId = checkoutId
    let targetQuery = knowledgeQuery
    let trimmedQuery = targetQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    let contextGeneration = projectContextGeneration
    let requestGeneration = beginKnowledgeSearch()
    if targetRepoId == nil, trimmedQuery.isEmpty {
      knowledgeLoading = false
      knowledgeResult = KnowledgeAuditDetail(
        readonly: true,
        advisoryOnly: true,
        scopes: [],
        items: [],
        inspected: 0,
        truncated: false,
        gaps: []
      )
      error = nil
      return
    }
    knowledgeLoading = true
    knowledgeResult = nil
    defer {
      if knowledgeSearchRequestGeneration == requestGeneration {
        knowledgeLoading = false
      }
    }
    do {
      let parsed: KnowledgeAuditDetail
      if let targetRepoId {
        parsed = try await readKnowledge(
          repoId: targetRepoId, checkoutId: targetCheckoutId, query: targetQuery
        )
      } else {
        let recall = try await recallKnowledge(
          repoId: nil, checkoutId: nil, query: trimmedQuery
        )
        let projectedItems = recall.items.map { item in
          KnowledgeItemDetail(
            memory: KnowledgeMemoryDetail(
              id: item.memoryId,
              revision: item.revision,
              canonicalText: item.text,
              concepts: item.concepts ?? [],
              facets: item.facets ?? [],
              confidence: nil,
              scope: item.scope ?? KnowledgeScopeDetail(kind: "unknown", id: ""),
              provenance: item.provenance
            ),
            recentUsage: item.recentUsage
          )
        }
        parsed = KnowledgeAuditDetail(
          readonly: true,
          advisoryOnly: recall.advisoryOnly,
          scopes: [],
          items: projectedItems,
          inspected: projectedItems.count,
          truncated: false,
          gaps: recall.gaps
        )
      }
      guard
        knowledgeSearchRequestIsCurrent(
          requestGeneration, repoId: targetRepoId, checkoutId: targetCheckoutId, query: targetQuery,
          contextGeneration: contextGeneration
        )
      else { return }
      knowledgeResult = parsed
      error = nil
    } catch {
      guard
        knowledgeSearchRequestIsCurrent(
          requestGeneration, repoId: targetRepoId, checkoutId: targetCheckoutId, query: targetQuery,
          contextGeneration: contextGeneration
        )
      else { return }
      knowledgeResult = nil
      self.error = error.localizedDescription
    }
  }
  func markKnowledgeStale(_ item: KnowledgeItemDetail) async -> Bool {
    guard let repoId, let checkoutId else {
      self.error = "请先选择项目，再更新记忆状态。"
      return false
    }
    let memory = item.memory
    guard memory.scope.kind != "unknown", !memory.scope.id.isEmpty else {
      self.error = "无法确认记忆归属，未提交反馈。"
      return false
    }
    do {
      let response = try await ForgeBridge.request(
        "record_knowledge_feedback",
        [
          "repoId": repoId,
          "checkoutId": checkoutId,
          "requestId": "native-knowledge-feedback-\(UUID().uuidString)",
          "scopeKind": memory.scope.kind,
          "scopeId": memory.scope.id,
          "memoryId": memory.id,
        ])
      guard response["recorded"] as? Bool == true else {
        throw ForgeBridgeError.invalidResponse
      }
      await searchKnowledge()
      self.error = nil
      return true
    } catch {
      self.error = "记忆反馈未确认：\(error.localizedDescription)"
      return false
    }
  }

  func invalidateKnowledgeSearchRequests() {
    knowledgeSearchRequestGeneration &+= 1
    knowledgeLoading = false
    knowledgeResult = nil
  }

}
