import Foundation

@MainActor
extension GitContextStore {
  static let agentImageExtensions = Set(["png", "jpg", "jpeg", "webp", "gif"])

  nonisolated static func reviewedChangesMatchPaths(_ changes: AgentGitDiff, paths: [String])
    -> Bool
  {
    let requested = Set(paths.filter { !$0.isEmpty })
    return !requested.isEmpty && !changes.truncated
      && Set(changes.nameOnly) == requested
      && !changes.patch.isEmpty
  }

  nonisolated static func agentChangesMatchContext(
    _ changes: AgentGitDiff,
    repoId: String,
    checkoutId: String,
    staged: Bool
  ) -> Bool {
    changes.repoId == repoId
      && changes.checkoutId == checkoutId
      && changes.staged == staged
  }

  nonisolated static func reviewedChangesMatchRequest(
    _ changes: AgentGitDiff,
    repoId: String,
    checkoutId: String,
    staged: Bool,
    paths: [String]
  ) -> Bool {
    agentChangesMatchContext(
      changes, repoId: repoId, checkoutId: checkoutId, staged: staged
    ) && reviewedChangesMatchPaths(changes, paths: paths)
  }

  nonisolated static func reviewedChangesMatchSnapshot(
    _ changes: AgentGitDiff, current: AgentGitDiff
  ) -> Bool {
    agentChangesMatchContext(
      changes, repoId: current.repoId, checkoutId: current.checkoutId, staged: current.staged
    ) && changes.branch == current.branch && changes.head == current.head
  }

  static func reviewedChangesAreRestorable(
    _ changes: AgentGitDiff, repoId: String?, checkoutId: String?
  ) -> Bool {
    guard let repoId, let checkoutId else { return false }
    return changes.repoId == repoId && changes.checkoutId == checkoutId
      && !changes.staged && !changes.truncated
      && !changes.nameOnly.isEmpty && !changes.patch.isEmpty
      && !changes.head.isEmpty && !changes.branch.isEmpty
  }

  func loadAgentChanges(
    repoId: String?,
    checkoutId: String?,
    paths: [String]? = nil,
    staged: Bool = false
  ) async throws -> AgentGitDiff {
    guard let repoId, let checkoutId else {
      throw NSError(
        domain: "ForgeNative", code: 1,
        userInfo: [
          NSLocalizedDescriptionKey: L10n.t("git.error.noCheckoutBound")
        ])
    }
    var arguments: [String: Any] = [
      "repoId": repoId,
      "checkoutId": checkoutId,
      "staged": staged,
    ]
    if let paths, !paths.isEmpty { arguments["paths"] = paths }
    let value = try await ForgeBridge.request("read_agent_git_diff", arguments)
    let bytes = try JSONSerialization.data(withJSONObject: value)
    return try JSONDecoder().decode(AgentGitDiff.self, from: bytes)
  }

  func invalidateAgentChangesRequests(clearSnapshot: Bool) {
    agentChangesRequestGeneration &+= 1
    changesLoading = false
    if clearSnapshot { agentChanges = nil }
  }

  func finishAgentChangesMutation(
    generation: Int,
    isCurrent: @MainActor (Int) -> Bool,
    onClearError: @MainActor () -> Void
  ) -> Bool {
    guard isCurrent(generation) else { return false }
    onClearError()
    agentChanges = nil
    changesLoading = false
    return true
  }

  func refreshAgentChanges(
    repoId targetRepoId: String?,
    checkoutId targetCheckoutId: String?,
    staged: Bool = false,
    isCurrent: @MainActor (Int, String, String) -> Bool,
    onError: @MainActor (String) -> Void
  ) async {
    guard let targetRepoId, let targetCheckoutId else {
      invalidateAgentChangesRequests(clearSnapshot: true)
      return
    }
    if changesLoading && changesLoadingStaged == staged { return }
    agentChangesRequestGeneration &+= 1
    let requestGeneration = agentChangesRequestGeneration
    agentChanges = nil
    changesLoading = true
    changesLoadingStaged = staged
    defer {
      if agentChangesRequestGeneration == requestGeneration {
        changesLoading = false
        changesLoadingStaged = nil
      }
    }
    do {
      let changes = try await loadAgentChanges(
        repoId: targetRepoId, checkoutId: targetCheckoutId, staged: staged
      )
      guard isCurrent(requestGeneration, targetRepoId, targetCheckoutId) else { return }
      guard changes.repoId == targetRepoId, changes.checkoutId == targetCheckoutId else {
        onError(L10n.t("git.error.workspaceSwitched"))
        return
      }
      agentChanges = changes
    } catch {
      guard isCurrent(requestGeneration, targetRepoId, targetCheckoutId) else { return }
      onError(ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message)
    }
  }

  func reviewAgentChanges(
    repoId targetRepoId: String?,
    checkoutId targetCheckoutId: String?,
    paths: [String],
    staged: Bool = false,
    isCurrent: @MainActor (Int, String, String) -> Bool,
    onError: @MainActor (String) -> Void
  ) async -> AgentGitDiff? {
    guard let targetRepoId, let targetCheckoutId else {
      onError(L10n.t("git.error.noCheckoutBound"))
      return nil
    }
    guard !changesLoading else { return nil }
    let requestGeneration = agentChangesRequestGeneration
    do {
      let changes = try await loadAgentChanges(
        repoId: targetRepoId, checkoutId: targetCheckoutId, paths: paths, staged: staged
      )
      guard isCurrent(requestGeneration, targetRepoId, targetCheckoutId),
        !changesLoading,
        let currentChanges = agentChanges,
        Self.reviewedChangesMatchSnapshot(changes, current: currentChanges)
      else { return nil }
      guard
        Self.reviewedChangesMatchRequest(
          changes,
          repoId: targetRepoId,
          checkoutId: targetCheckoutId,
          staged: staged,
          paths: paths
        )
      else {
        onError(L10n.t("git.error.changesUpdated"))
        return nil
      }
      return changes
    } catch {
      guard isCurrent(requestGeneration, targetRepoId, targetCheckoutId) else { return nil }
      onError(ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message)
      return nil
    }
  }

  func restoreAgentChanges(
    _ changes: AgentGitDiff,
    repoId targetRepoId: String?,
    checkoutId targetCheckoutId: String?,
    isCurrent: @MainActor (Int, String, String) -> Bool,
    onError: @MainActor (String?) -> Void,
    onRefresh: @MainActor () async -> Void
  ) async -> Bool {
    guard let targetRepoId, let targetCheckoutId, !changesLoading,
      let currentChanges = agentChanges,
      Self.reviewedChangesMatchSnapshot(changes, current: currentChanges),
      Self.reviewedChangesAreRestorable(
        changes, repoId: targetRepoId, checkoutId: targetCheckoutId
      )
    else {
      onError(L10n.t("git.error.cannotDiscard"))
      return false
    }
    let requestGeneration = agentChangesRequestGeneration
    changesLoading = true
    do {
      _ = try await ForgeBridge.request(
        "restore_agent_git_files",
        [
          "repoId": targetRepoId,
          "checkoutId": targetCheckoutId,
          "paths": changes.nameOnly,
          "expectedPatch": changes.patch,
          "expectedHead": changes.head,
          "expectedBranch": changes.branch,
        ])
      guard
        finishAgentChangesMutation(
          generation: requestGeneration,
          isCurrent: { isCurrent($0, targetRepoId, targetCheckoutId) },
          onClearError: { onError(nil) }
        )
      else { return false }
      await onRefresh()
      return true
    } catch {
      guard isCurrent(requestGeneration, targetRepoId, targetCheckoutId) else { return false }
      changesLoading = false
      onError(ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message)
      await onRefresh()
      return false
    }
  }

  func commitAgentChanges(
    _ changes: AgentGitDiff,
    message: String,
    repoId targetRepoId: String?,
    checkoutId targetCheckoutId: String?,
    isCurrent: @MainActor (Int, String, String) -> Bool,
    onError: @MainActor (String?) -> Void,
    onRefresh: @MainActor (Bool) async -> Void
  ) async -> Bool {
    guard let targetRepoId, let targetCheckoutId, !changesLoading,
      let currentChanges = agentChanges,
      Self.reviewedChangesMatchSnapshot(changes, current: currentChanges),
      !changes.truncated, !changes.nameOnly.isEmpty, !changes.patch.isEmpty
    else {
      onError(L10n.t("git.error.cannotCommit"))
      return false
    }
    let trimmedMessage = message.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedMessage.isEmpty else { return false }
    let requestGeneration = agentChangesRequestGeneration
    changesLoading = true
    do {
      _ = try await ForgeBridge.request(
        "commit_agent_git_files",
        [
          "repoId": targetRepoId,
          "checkoutId": targetCheckoutId,
          "message": trimmedMessage,
          "paths": changes.nameOnly,
          "staged": changes.staged,
          "expectedPatch": changes.patch,
          "expectedHead": changes.head,
          "expectedBranch": changes.branch,
        ])
      guard
        finishAgentChangesMutation(
          generation: requestGeneration,
          isCurrent: { isCurrent($0, targetRepoId, targetCheckoutId) },
          onClearError: { onError(nil) }
        )
      else { return false }
      await onRefresh(changes.staged)
      return true
    } catch {
      guard isCurrent(requestGeneration, targetRepoId, targetCheckoutId) else { return false }
      changesLoading = false
      onError(ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message)
      await onRefresh(changes.staged)
      return false
    }
  }

  func stageAgentFiles(
    paths: [String],
    repoId targetRepoId: String?,
    checkoutId targetCheckoutId: String?,
    stagedView: Bool,
    isCurrent: @MainActor (Int, String, String) -> Bool,
    onError: @MainActor (String?) -> Void,
    onRefresh: @MainActor (Bool) async -> Void
  ) async -> Bool {
    await mutateStagedState(
      method: "stage_agent_git_files",
      paths: paths,
      repoId: targetRepoId,
      checkoutId: targetCheckoutId,
      stagedView: stagedView,
      isCurrent: isCurrent,
      onError: onError,
      onRefresh: onRefresh
    )
  }

  func unstageAgentFiles(
    paths: [String],
    repoId targetRepoId: String?,
    checkoutId targetCheckoutId: String?,
    stagedView: Bool,
    isCurrent: @MainActor (Int, String, String) -> Bool,
    onError: @MainActor (String?) -> Void,
    onRefresh: @MainActor (Bool) async -> Void
  ) async -> Bool {
    await mutateStagedState(
      method: "unstage_agent_git_files",
      paths: paths,
      repoId: targetRepoId,
      checkoutId: targetCheckoutId,
      stagedView: stagedView,
      isCurrent: isCurrent,
      onError: onError,
      onRefresh: onRefresh
    )
  }

  private func mutateStagedState(
    method: String,
    paths: [String],
    repoId targetRepoId: String?,
    checkoutId targetCheckoutId: String?,
    stagedView: Bool,
    isCurrent: @MainActor (Int, String, String) -> Bool,
    onError: @MainActor (String?) -> Void,
    onRefresh: @MainActor (Bool) async -> Void
  ) async -> Bool {
    let cleaned = Array(Set(paths.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty })).sorted()
    guard let targetRepoId, let targetCheckoutId, !cleaned.isEmpty, !changesLoading else {
      return false
    }
    let requestGeneration = agentChangesRequestGeneration
    changesLoading = true
    do {
      _ = try await ForgeBridge.request(
        method,
        [
          "repoId": targetRepoId,
          "checkoutId": targetCheckoutId,
          "paths": cleaned,
        ])
      guard
        finishAgentChangesMutation(
          generation: requestGeneration,
          isCurrent: { isCurrent($0, targetRepoId, targetCheckoutId) },
          onClearError: { onError(nil) }
        )
      else { return false }
      await onRefresh(stagedView)
      return true
    } catch {
      guard isCurrent(requestGeneration, targetRepoId, targetCheckoutId) else { return false }
      changesLoading = false
      onError(ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message)
      await onRefresh(stagedView)
      return false
    }
  }

  func commitAgentPaths(
    paths: [String],
    staged: Bool,
    message: String,
    repoId targetRepoId: String?,
    checkoutId targetCheckoutId: String?,
    isCurrent: @MainActor (Int, String, String) -> Bool,
    onError: @MainActor (String?) -> Void,
    onRefresh: @MainActor (Bool) async -> Void
  ) async -> Bool {
    let cleaned = Array(Set(paths.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty })).sorted()
    let trimmedMessage = message.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let targetRepoId, let targetCheckoutId, !cleaned.isEmpty, !trimmedMessage.isEmpty, !changesLoading else {
      onError(L10n.t("git.error.cannotCommit"))
      return false
    }
    let requestGeneration = agentChangesRequestGeneration
    changesLoading = true
    do {
      let reviewed = try await loadAgentChanges(
        repoId: targetRepoId,
        checkoutId: targetCheckoutId,
        paths: cleaned,
        staged: staged
      )
      guard isCurrent(requestGeneration, targetRepoId, targetCheckoutId) else { return false }
      guard !reviewed.truncated, !reviewed.nameOnly.isEmpty, !reviewed.patch.isEmpty else {
        changesLoading = false
        onError(
          reviewed.truncated
            ? L10n.t("diffViewer.commitDisabledTruncated")
            : L10n.t("git.error.cannotCommit")
        )
        return false
      }
      _ = try await ForgeBridge.request(
        "commit_agent_git_files",
        [
          "repoId": targetRepoId,
          "checkoutId": targetCheckoutId,
          "message": trimmedMessage,
          "paths": reviewed.nameOnly,
          "staged": reviewed.staged,
          "expectedPatch": reviewed.patch,
          "expectedHead": reviewed.head,
          "expectedBranch": reviewed.branch,
        ])
      guard
        finishAgentChangesMutation(
          generation: requestGeneration,
          isCurrent: { isCurrent($0, targetRepoId, targetCheckoutId) },
          onClearError: { onError(nil) }
        )
      else { return false }
      await onRefresh(staged)
      return true
    } catch {
      guard isCurrent(requestGeneration, targetRepoId, targetCheckoutId) else { return false }
      changesLoading = false
      onError(ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message)
      await onRefresh(staged)
      return false
    }
  }
}
