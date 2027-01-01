import Foundation
import OSLog

@MainActor
extension KnowledgeWorkspaceStore {
  private nonisolated static let logger = Logger(
    subsystem: "com.forge.desktop", category: "KnowledgeWorkspaceStore"
  )

  nonisolated static func knowledgeAuditDetail(_ result: [String: Any]) -> KnowledgeAuditDetail? {
    guard JSONSerialization.isValidJSONObject(result) else {
      logger.error("KnowledgeAuditDetail payload is not a valid JSON object")
      return nil
    }
    do {
      let bytes = try JSONSerialization.data(withJSONObject: result)
      return try JSONDecoder().decode(KnowledgeAuditDetail.self, from: bytes)
    } catch {
      logger.error("Failed to decode KnowledgeAuditDetail: \(error.localizedDescription, privacy: .public)")
      return nil
    }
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

  func readKnowledge(
    repoId: String?,
    checkoutId: String?,
    query: String,
    limit: Int = 50,
    offset: Int = 0,
    layer: String? = nil,
    collapseDerived: Bool = true
  ) async throws -> KnowledgeAuditDetail {
    var args: [String: Any] = [
      "query": query,
      "limit": limit,
      "offset": offset,
      "collapseDerived": collapseDerived,
    ]
    if let repoId, !repoId.isEmpty {
      args["repoId"] = repoId
      if let checkoutId, !checkoutId.isEmpty {
        args["checkoutId"] = checkoutId
      }
    }
    if let layer, !layer.isEmpty {
      args["layer"] = layer
    }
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
    guard JSONSerialization.isValidJSONObject(result) else {
      Self.logger.error("KnowledgeRecallDetail payload is not a valid JSON object")
      throw ForgeBridgeError.invalidResponse
    }
    let recall: KnowledgeRecallDetail
    do {
      let bytes = try JSONSerialization.data(withJSONObject: result)
      recall = try JSONDecoder().decode(KnowledgeRecallDetail.self, from: bytes)
    } catch {
      Self.logger.error("Failed to decode KnowledgeRecallDetail: \(error.localizedDescription, privacy: .public)")
      throw ForgeBridgeError.invalidResponse
    }
    guard recall.advisoryOnly else {
      Self.logger.error("KnowledgeRecallDetail response missing advisoryOnly flag")
      throw ForgeBridgeError.invalidResponse
    }
    return recall
  }

  func beginSearch() -> Int {
    searchRequestGeneration &+= 1
    return searchRequestGeneration
  }

  func invalidateSearchRequests() {
    searchRequestGeneration &+= 1
    loading = false
    loadingMore = false
    result = nil
  }

  func invalidateOverviewRequests() {
    overviewRequestGeneration &+= 1
    overviewLoading = false
    overview = nil
    overviewScopeKey = nil
  }

  nonisolated static func overviewScopeKey(
    repoId: String?,
    checkoutId: String?,
    currentProjectOnly: Bool
  ) -> String {
    guard currentProjectOnly, let repoId, !repoId.isEmpty else {
      return "workspace"
    }
    return "project:\(repoId):\(checkoutId ?? "")"
  }

  nonisolated static func feedbackRequestArgs(
    item: KnowledgeItemDetail,
    repoId: String?,
    checkoutId: String?,
    requestId: String
  ) -> [String: Any] {
    let memory = item.memory
    var args: [String: Any] = [
      "requestId": requestId,
      "scopeKind": memory.scope.kind,
      "scopeId": memory.scope.id,
      "memoryId": memory.id,
    ]
    if memory.scope.kind.lowercased() != "workspace", let repoId, !repoId.isEmpty {
      args["repoId"] = repoId
      if let checkoutId, !checkoutId.isEmpty {
        args["checkoutId"] = checkoutId
      }
    }
    return args
  }

  func searchKnowledge(
    repoId targetRepoId: String?,
    checkoutId targetCheckoutId: String?,
    forceCurrentProject: Bool = false,
    isCurrent: @MainActor (Int, String) -> Bool,
    onError: @MainActor (String?) -> Void
  ) async {
    let targetQuery = query
    let requestGeneration = beginSearch()
    let effectiveRepoId =
      ((forceCurrentProject || currentProjectOnly) && targetRepoId != nil) ? targetRepoId : nil
    let effectiveCheckoutId = effectiveRepoId != nil ? targetCheckoutId : nil
    loading = true
    loadingMore = false
    result = nil
    defer {
      if searchRequestGeneration == requestGeneration {
        loading = false
      }
    }
    do {
      let parsed = try await readKnowledge(
        repoId: effectiveRepoId,
        checkoutId: effectiveCheckoutId,
        query: targetQuery,
        limit: 50,
        offset: 0,
        layer: layerFilter,
        collapseDerived: collapseDerived
      )
      guard isCurrent(requestGeneration, targetQuery) else { return }
      result = parsed
      onError(nil)
    } catch {
      guard isCurrent(requestGeneration, targetQuery) else { return }
      result = nil
      onError(ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message)
    }
  }

  func loadMoreKnowledge(
    repoId targetRepoId: String?,
    checkoutId targetCheckoutId: String?,
    onError: @MainActor (String?) -> Void
  ) async {
    guard !loading, !loadingMore, let current = result, current.hasMore == true else { return }
    let requestGeneration = searchRequestGeneration
    let targetQuery = query
    let effectiveRepoId = (currentProjectOnly && targetRepoId != nil) ? targetRepoId : nil
    let effectiveCheckoutId = effectiveRepoId != nil ? targetCheckoutId : nil
    let nextOffset = current.items.count
    loadingMore = true
    defer {
      if searchRequestGeneration == requestGeneration {
        loadingMore = false
      }
    }
    do {
      let page = try await readKnowledge(
        repoId: effectiveRepoId,
        checkoutId: effectiveCheckoutId,
        query: targetQuery,
        limit: 50,
        offset: nextOffset,
        layer: layerFilter,
        collapseDerived: collapseDerived
      )
      guard searchRequestGeneration == requestGeneration else { return }
      var seenIds = Set(current.items.map { $0.memory.id })
      var merged = current.items
      for item in page.items where seenIds.insert(item.memory.id).inserted {
        merged.append(item)
      }
      result = KnowledgeAuditDetail(
        readonly: page.readonly,
        advisoryOnly: page.advisoryOnly,
        scopes: page.scopes.isEmpty ? current.scopes : page.scopes,
        items: merged,
        inspected: page.inspected,
        truncated: page.truncated,
        gaps: page.gaps,
        totalCount: page.totalCount ?? current.totalCount,
        offset: page.offset ?? nextOffset,
        hasMore: page.hasMore ?? false
      )
      onError(nil)
    } catch {
      guard searchRequestGeneration == requestGeneration else { return }
      onError(ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message)
    }
  }

  func markKnowledgeStale(
    _ item: KnowledgeItemDetail,
    repoId: String?,
    checkoutId: String?,
    bridgeRequest: @escaping (String, [String: Any]) async throws -> [String: Any] = {
      try await ForgeBridge.request($0, $1)
    },
    refresh: @MainActor () async -> Void
  ) async -> (ok: Bool, errorMessage: String?) {
    let memory = item.memory
    guard memory.scope.kind != "unknown", !memory.scope.id.isEmpty else {
      return (false, L10n.t("knowledge.memory.ownershipUnconfirmed"))
    }
    do {
      let args = Self.feedbackRequestArgs(
        item: item,
        repoId: repoId,
        checkoutId: checkoutId,
        requestId: "native-knowledge-feedback-\(UUID().uuidString)"
      )
      let response = try await bridgeRequest("record_knowledge_feedback", args)
      guard response["recorded"] as? Bool == true else {
        throw ForgeBridgeError.invalidResponse
      }
      await refresh()
      return (true, nil)
    } catch {
      return (
        false,
        L10n.t(
          "knowledge.memory.feedbackUnconfirmed",
          ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
        )
      )
    }
  }

  func loadMemoryOverview(
    repoId targetRepoId: String?,
    checkoutId targetCheckoutId: String?,
    forceRefresh: Bool = false,
    isCurrent: (@MainActor (Int) -> Bool)? = nil,
    bridgeRequest: @escaping (String, [String: Any]) async throws -> [String: Any] = {
      try await ForgeBridge.request($0, $1)
    }
  ) async {
    let effectiveRepoId = (currentProjectOnly && targetRepoId != nil) ? targetRepoId : nil
    let effectiveCheckoutId = effectiveRepoId != nil ? targetCheckoutId : nil
    let targetScopeKey = Self.overviewScopeKey(
      repoId: targetRepoId,
      checkoutId: targetCheckoutId,
      currentProjectOnly: currentProjectOnly
    )
    overviewRequestGeneration &+= 1
    let requestGeneration = overviewRequestGeneration
    let scopeChanged = overviewScopeKey != targetScopeKey
    if scopeChanged {
      overview = nil
      overviewScopeKey = targetScopeKey
    }
    overviewLoading = true
    defer {
      if overviewRequestGeneration == requestGeneration {
        overviewLoading = false
      }
    }
    var args: [String: Any] = ["forceRefresh": forceRefresh]
    if let effectiveRepoId, !effectiveRepoId.isEmpty {
      args["repoId"] = effectiveRepoId
      if let effectiveCheckoutId, !effectiveCheckoutId.isEmpty {
        args["checkoutId"] = effectiveCheckoutId
      }
    }
    do {
      let value = try await bridgeRequest("read_memory_overview", args)
      guard overviewRequestGeneration == requestGeneration,
        isCurrent?(requestGeneration) ?? true
      else { return }
      guard JSONSerialization.isValidJSONObject(value) else {
        Self.logger.error("MemoryOverviewSnapshotDetail payload is not a valid JSON object")
        if scopeChanged { overview = nil }
        return
      }
      let bytes = try JSONSerialization.data(withJSONObject: value)
      let parsed = try JSONDecoder().decode(MemoryOverviewSnapshotDetail.self, from: bytes)
      guard overviewRequestGeneration == requestGeneration,
        isCurrent?(requestGeneration) ?? true
      else { return }
      overviewScopeKey = targetScopeKey
      overview = parsed
    } catch {
      guard overviewRequestGeneration == requestGeneration,
        isCurrent?(requestGeneration) ?? true
      else { return }
      if scopeChanged || forceRefresh {
        overview = nil
      }
      // Overview is advisory; log failures without disrupting the primary memory canvas.
      Self.logger.warning("Failed to load or decode memory overview: \(error.localizedDescription, privacy: .public)")
    }
  }
}
