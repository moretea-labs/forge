import Foundation

@MainActor
extension NativeWorkspace {
  static let agentImageExtensions = GitContextStore.agentImageExtensions

  func loadAgentChanges(paths: [String]? = nil, staged: Bool = false) async throws
    -> AgentGitDiff
  {
    try await gitContextStore.loadAgentChanges(
      repoId: repoId, checkoutId: checkoutId, paths: paths, staged: staged
    )
  }

  func invalidateAgentChangesRequests(clearSnapshot: Bool) {
    gitContextStore.invalidateAgentChangesRequests(clearSnapshot: clearSnapshot)
  }

  func agentChangesRequestIsCurrent(generation: Int, repoId: String, checkoutId: String) -> Bool {
    gitContextStore.agentChangesRequestGeneration == generation
      && self.repoId == repoId
      && self.checkoutId == checkoutId
  }

  func finishAgentChangesMutation(generation: Int, repoId: String, checkoutId: String) -> Bool {
    gitContextStore.finishAgentChangesMutation(
      generation: generation,
      isCurrent: { [weak self] gen in
        self?.agentChangesRequestIsCurrent(generation: gen, repoId: repoId, checkoutId: checkoutId)
          ?? false
      },
      onClearError: { [weak self] in self?.error = nil }
    )
  }

  func refreshAgentChanges(staged: Bool = false) async {
    await gitContextStore.refreshAgentChanges(
      repoId: repoId,
      checkoutId: checkoutId,
      staged: staged,
      isCurrent: { [weak self] gen, targetRepoId, targetCheckoutId in
        self?.agentChangesRequestIsCurrent(
          generation: gen, repoId: targetRepoId, checkoutId: targetCheckoutId
        ) ?? false
      },
      onError: { [weak self] message in self?.error = message }
    )
  }

  nonisolated static func reviewedChangesMatchPaths(_ changes: AgentGitDiff, paths: [String])
    -> Bool
  {
    GitContextStore.reviewedChangesMatchPaths(changes, paths: paths)
  }

  nonisolated static func agentChangesMatchContext(
    _ changes: AgentGitDiff,
    repoId: String,
    checkoutId: String,
    staged: Bool
  ) -> Bool {
    GitContextStore.agentChangesMatchContext(
      changes, repoId: repoId, checkoutId: checkoutId, staged: staged
    )
  }

  nonisolated static func reviewedChangesMatchRequest(
    _ changes: AgentGitDiff,
    repoId: String,
    checkoutId: String,
    staged: Bool,
    paths: [String]
  ) -> Bool {
    GitContextStore.reviewedChangesMatchRequest(
      changes, repoId: repoId, checkoutId: checkoutId, staged: staged, paths: paths
    )
  }

  nonisolated static func reviewedChangesMatchSnapshot(
    _ changes: AgentGitDiff, current: AgentGitDiff
  ) -> Bool {
    GitContextStore.reviewedChangesMatchSnapshot(changes, current: current)
  }

  func reviewAgentChanges(paths: [String], staged: Bool = false) async -> AgentGitDiff? {
    await gitContextStore.reviewAgentChanges(
      repoId: repoId,
      checkoutId: checkoutId,
      paths: paths,
      staged: staged,
      isCurrent: { [weak self] gen, targetRepoId, targetCheckoutId in
        self?.agentChangesRequestIsCurrent(
          generation: gen, repoId: targetRepoId, checkoutId: targetCheckoutId
        ) ?? false
      },
      onError: { [weak self] message in self?.error = message }
    )
  }

  static func reviewedChangesAreRestorable(
    _ changes: AgentGitDiff, repoId: String?, checkoutId: String?
  ) -> Bool {
    GitContextStore.reviewedChangesAreRestorable(
      changes, repoId: repoId, checkoutId: checkoutId
    )
  }

  func restoreAgentChanges(_ changes: AgentGitDiff) async -> Bool {
    await gitContextStore.restoreAgentChanges(
      changes,
      repoId: repoId,
      checkoutId: checkoutId,
      isCurrent: { [weak self] gen, targetRepoId, targetCheckoutId in
        self?.agentChangesRequestIsCurrent(
          generation: gen, repoId: targetRepoId, checkoutId: targetCheckoutId
        ) ?? false
      },
      onError: { [weak self] message in self?.error = message },
      onRefresh: { [weak self] in await self?.refreshAgentChanges() }
    )
  }

  func commitAgentChanges(_ changes: AgentGitDiff, message: String) async -> Bool {
    await gitContextStore.commitAgentChanges(
      changes,
      message: message,
      repoId: repoId,
      checkoutId: checkoutId,
      isCurrent: { [weak self] gen, targetRepoId, targetCheckoutId in
        self?.agentChangesRequestIsCurrent(
          generation: gen, repoId: targetRepoId, checkoutId: targetCheckoutId
        ) ?? false
      },
      onError: { [weak self] message in self?.error = message },
      onRefresh: { [weak self] staged in await self?.refreshAgentChanges(staged: staged) }
    )
  }

  func stageAgentFiles(paths: [String], stagedView: Bool = false) async -> Bool {
    await gitContextStore.stageAgentFiles(
      paths: paths,
      repoId: repoId,
      checkoutId: checkoutId,
      stagedView: stagedView,
      isCurrent: { [weak self] gen, targetRepoId, targetCheckoutId in
        self?.agentChangesRequestIsCurrent(
          generation: gen, repoId: targetRepoId, checkoutId: targetCheckoutId
        ) ?? false
      },
      onError: { [weak self] message in self?.error = message },
      onRefresh: { [weak self] staged in await self?.refreshAgentChanges(staged: staged) }
    )
  }

  func unstageAgentFiles(paths: [String], stagedView: Bool = true) async -> Bool {
    await gitContextStore.unstageAgentFiles(
      paths: paths,
      repoId: repoId,
      checkoutId: checkoutId,
      stagedView: stagedView,
      isCurrent: { [weak self] gen, targetRepoId, targetCheckoutId in
        self?.agentChangesRequestIsCurrent(
          generation: gen, repoId: targetRepoId, checkoutId: targetCheckoutId
        ) ?? false
      },
      onError: { [weak self] message in self?.error = message },
      onRefresh: { [weak self] staged in await self?.refreshAgentChanges(staged: staged) }
    )
  }

  func commitAgentPaths(paths: [String], staged: Bool, message: String) async -> Bool {
    await gitContextStore.commitAgentPaths(
      paths: paths,
      staged: staged,
      message: message,
      repoId: repoId,
      checkoutId: checkoutId,
      isCurrent: { [weak self] gen, targetRepoId, targetCheckoutId in
        self?.agentChangesRequestIsCurrent(
          generation: gen, repoId: targetRepoId, checkoutId: targetCheckoutId
        ) ?? false
      },
      onError: { [weak self] message in self?.error = message },
      onRefresh: { [weak self] staged in await self?.refreshAgentChanges(staged: staged) }
    )
  }
}
