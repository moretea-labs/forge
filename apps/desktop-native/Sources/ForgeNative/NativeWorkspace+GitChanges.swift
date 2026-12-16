import Combine
import ForgeExtensionHost
import Foundation
import SwiftUI

@MainActor
extension NativeWorkspace {
  func loadAgentChanges(paths: [String]? = nil, staged: Bool = false) async throws
    -> AgentGitDiff
  {
    guard let repoId, let checkoutId else {
      throw NSError(
        domain: "ForgeNative", code: 1,
        userInfo: [
          NSLocalizedDescriptionKey: "当前会话未绑定 repository / checkout。"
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

  func agentChangesRequestIsCurrent(generation: Int, repoId: String, checkoutId: String) -> Bool {
    agentChangesRequestGeneration == generation
      && self.repoId == repoId
      && self.checkoutId == checkoutId
  }

  func finishAgentChangesMutation(generation: Int, repoId: String, checkoutId: String) -> Bool {
    guard
      agentChangesRequestIsCurrent(
        generation: generation, repoId: repoId, checkoutId: checkoutId
      )
    else { return false }
    self.error = nil
    agentChanges = nil
    changesLoading = false
    return true
  }

  func refreshAgentChanges(staged: Bool = false) async {
    guard let targetRepoId = repoId, let targetCheckoutId = checkoutId else {
      invalidateAgentChangesRequests(clearSnapshot: true)
      return
    }
    if changesLoading && gitContextStore.changesLoadingStaged == staged { return }
    agentChangesRequestGeneration &+= 1
    let requestGeneration = agentChangesRequestGeneration
    agentChanges = nil
    changesLoading = true
    gitContextStore.changesLoadingStaged = staged
    defer {
      if agentChangesRequestGeneration == requestGeneration {
        changesLoading = false
        gitContextStore.changesLoadingStaged = nil
      }
    }
    do {
      let changes = try await loadAgentChanges(staged: staged)
      guard agentChangesRequestGeneration == requestGeneration,
        repoId == targetRepoId, checkoutId == targetCheckoutId
      else { return }
      guard changes.repoId == targetRepoId, changes.checkoutId == targetCheckoutId else {
        self.error = "当前工作区已切换，请重新读取改动。"
        return
      }
      agentChanges = changes
    } catch {
      guard agentChangesRequestGeneration == requestGeneration,
        repoId == targetRepoId, checkoutId == targetCheckoutId
      else { return }
      self.error = error.localizedDescription
    }
  }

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

  func reviewAgentChanges(paths: [String], staged: Bool = false) async -> AgentGitDiff? {
    guard let targetRepoId = repoId, let targetCheckoutId = checkoutId else {
      self.error = "当前会话未绑定 repository / checkout。"
      return nil
    }
    guard !changesLoading else { return nil }
    let requestGeneration = agentChangesRequestGeneration
    do {
      let changes = try await loadAgentChanges(paths: paths, staged: staged)
      guard agentChangesRequestGeneration == requestGeneration,
        repoId == targetRepoId, checkoutId == targetCheckoutId,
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
        self.error = "文件改动已变化，请刷新后重新查看。"
        return nil
      }
      return changes
    } catch {
      guard agentChangesRequestGeneration == requestGeneration,
        repoId == targetRepoId, checkoutId == targetCheckoutId
      else { return nil }
      self.error = error.localizedDescription
      return nil
    }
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

  func restoreAgentChanges(_ changes: AgentGitDiff) async -> Bool {
    guard let targetRepoId = repoId, let targetCheckoutId = checkoutId, !changesLoading,
      let currentChanges = agentChanges,
      Self.reviewedChangesMatchSnapshot(changes, current: currentChanges),
      Self.reviewedChangesAreRestorable(
        changes, repoId: targetRepoId, checkoutId: targetCheckoutId
      )
    else {
      self.error = "这些改动已变化或不再可放弃，请刷新后重试。"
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
          generation: requestGeneration, repoId: targetRepoId, checkoutId: targetCheckoutId
        )
      else { return false }
      await refreshAgentChanges()
      return true
    } catch {
      guard
        agentChangesRequestIsCurrent(
          generation: requestGeneration, repoId: targetRepoId, checkoutId: targetCheckoutId
        )
      else { return false }
      changesLoading = false
      self.error = error.localizedDescription
      await refreshAgentChanges()
      return false
    }
  }

  func commitAgentChanges(_ changes: AgentGitDiff, message: String) async -> Bool {
    guard let targetRepoId = repoId, let targetCheckoutId = checkoutId, !changesLoading,
      let currentChanges = agentChanges,
      Self.reviewedChangesMatchSnapshot(changes, current: currentChanges),
      !changes.truncated, !changes.nameOnly.isEmpty, !changes.patch.isEmpty
    else {
      self.error = "这些改动已变化或无法提交，请刷新后重试。"
      return false
    }
    let message = message.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !message.isEmpty else { return false }
    let requestGeneration = agentChangesRequestGeneration
    changesLoading = true
    do {
      _ = try await ForgeBridge.request(
        "commit_agent_git_files",
        [
          "repoId": targetRepoId,
          "checkoutId": targetCheckoutId,
          "message": message,
          "paths": changes.nameOnly,
          "staged": changes.staged,
          "expectedPatch": changes.patch,
          "expectedHead": changes.head,
          "expectedBranch": changes.branch,
        ])
      guard
        finishAgentChangesMutation(
          generation: requestGeneration, repoId: targetRepoId, checkoutId: targetCheckoutId
        )
      else { return false }
      await refreshAgentChanges(staged: changes.staged)
      return true
    } catch {
      guard
        agentChangesRequestIsCurrent(
          generation: requestGeneration, repoId: targetRepoId, checkoutId: targetCheckoutId
        )
      else { return false }
      changesLoading = false
      self.error = error.localizedDescription
      await refreshAgentChanges(staged: changes.staged)
      return false
    }
  }
  static let agentImageExtensions = Set(["png", "jpg", "jpeg", "webp", "gif"])

}
