import Foundation

@MainActor
extension NativeWorkspace {
  nonisolated static func knowledgeAuditDetail(_ result: [String: Any]) -> KnowledgeAuditDetail? {
    KnowledgeWorkspaceStore.knowledgeAuditDetail(result)
  }

  func readKnowledge(repoId: String, checkoutId: String?, query: String) async throws
    -> KnowledgeAuditDetail
  {
    try await knowledgeStore.readKnowledge(repoId: repoId, checkoutId: checkoutId, query: query)
  }

  func recallKnowledge(repoId: String?, checkoutId: String?, query: String) async throws
    -> KnowledgeRecallDetail
  {
    try await knowledgeStore.recallKnowledge(repoId: repoId, checkoutId: checkoutId, query: query)
  }

  nonisolated static func shouldRecallContextOnTurn(
    messageCount: Int, alreadyRecalledInSession: Bool
  ) -> Bool {
    KnowledgeWorkspaceStore.shouldRecallContextOnTurn(
      messageCount: messageCount, alreadyRecalledInSession: alreadyRecalledInSession
    )
  }

  nonisolated static func advisoryKnowledgeText(_ recall: KnowledgeRecallDetail) -> String? {
    KnowledgeWorkspaceStore.advisoryKnowledgeText(recall)
  }

  func beginKnowledgeSearch() -> Int {
    knowledgeStore.beginSearch()
  }

  func knowledgeSearchRequestIsCurrent(
    _ generation: Int, repoId targetRepoId: String?, checkoutId targetCheckoutId: String?,
    query targetQuery: String, contextGeneration: Int,
    requireKnowledgePage: Bool = true
  ) -> Bool {
    generation == knowledgeStore.searchRequestGeneration
      && repoId == targetRepoId
      && checkoutId == targetCheckoutId
      && (!requireKnowledgePage || page == .knowledge)
      && knowledgeQuery == targetQuery
      && projectContextGeneration == contextGeneration
  }

  func searchKnowledge(
    requireKnowledgePage: Bool = true,
    forceCurrentProject: Bool = false
  ) async {
    let targetRepoId = repoId
    let targetCheckoutId = checkoutId
    let contextGeneration = projectContextGeneration
    await knowledgeStore.searchKnowledge(
      repoId: targetRepoId,
      checkoutId: targetCheckoutId,
      forceCurrentProject: forceCurrentProject,
      isCurrent: { [weak self] generation, targetQuery in
        self?.knowledgeSearchRequestIsCurrent(
          generation,
          repoId: targetRepoId,
          checkoutId: targetCheckoutId,
          query: targetQuery,
          contextGeneration: contextGeneration,
          requireKnowledgePage: requireKnowledgePage
        ) ?? false
      },
      onError: { [weak self] message in
        self?.error = message
      }
    )
  }

  func knowledgeOverviewRequestIsCurrent(
    _ generation: Int,
    repoId targetRepoId: String?,
    checkoutId targetCheckoutId: String?,
    currentProjectOnly targetCurrentProjectOnly: Bool,
    contextGeneration: Int
  ) -> Bool {
    generation == knowledgeStore.overviewRequestGeneration
      && repoId == targetRepoId
      && checkoutId == targetCheckoutId
      && knowledgeStore.currentProjectOnly == targetCurrentProjectOnly
      && projectContextGeneration == contextGeneration
  }

  func markKnowledgeStale(_ item: KnowledgeItemDetail) async -> Bool {
    let outcome = await knowledgeStore.markKnowledgeStale(
      item,
      repoId: repoId,
      checkoutId: checkoutId,
      refresh: { [weak self] in
        await self?.searchKnowledge(requireKnowledgePage: false)
      }
    )
    self.error = outcome.errorMessage
    return outcome.ok
  }

  func invalidateKnowledgeSearchRequests() {
    knowledgeStore.invalidateSearchRequests()
    knowledgeStore.invalidateOverviewRequests()
  }
}
