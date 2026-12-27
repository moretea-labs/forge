import ForgeBrowserHost
import Foundation

@MainActor
extension NativeWorkspace {
  /// Captures a lightweight, non-blocking pre-turn checkpoint baseline from current
  /// Git snapshot and active browser tab.
  func capturePreTurnCheckpoint(
    turnId: String,
    repoId targetRepoId: String?,
    checkoutId targetCheckoutId: String?
  ) -> TurnCheckpointSnapshot {
    let matchingDiff: AgentGitDiff? = {
      guard let diff = gitContextStore.agentChanges,
            let targetRepoId,
            let targetCheckoutId,
            diff.repoId == targetRepoId,
            diff.checkoutId == targetCheckoutId
      else { return nil }
      return diff
    }()
    let preChanged = matchingDiff.map { $0.nameOnly + $0.untrackedFiles } ?? []
    let activeTab = ForgeBrowserStore.shared.activeTab
    let savedURL = activeTab?.url.trimmingCharacters(in: .whitespacesAndNewlines)
    return TurnCheckpointSnapshot(
      turnId: turnId,
      capturedAt: Date(),
      repoId: targetRepoId,
      checkoutId: targetCheckoutId,
      gitBranch: matchingDiff?.branch,
      gitHead: matchingDiff?.head,
      preTurnChangedPaths: preChanged,
      postTurnChangedPaths: nil,
      touchedPaths: [],
      browserTabId: activeTab?.id,
      browserURL: (savedURL?.isEmpty == false && savedURL != "about:blank") ? savedURL : nil,
      browserTitle: activeTab?.title,
      rewoundAt: nil
    )
  }

  /// Enriches a completed turn's checkpoint after the post-turn git diff refreshes
  /// so the turn records exact newly-touched files and HEAD/branch identity.
  func enrichTurnCheckpointAfterDiffRefresh(threadId: String, turnId: String) async {
    guard let threadIdx = threads.firstIndex(where: { $0.id == threadId }),
          let msgIdx = threads[threadIdx].messages.lastIndex(where: {
            $0.role == "assistant" && $0.clientTurnId == turnId
          }),
          var checkpoint = threads[threadIdx].messages[msgIdx].checkpoint
    else { return }

    guard let diff = gitContextStore.agentChanges,
          let cpRepo = checkpoint.repoId,
          let cpCheckout = checkpoint.checkoutId,
          diff.repoId == cpRepo,
          diff.checkoutId == cpCheckout
    else { return }

    let postChanged = diff.nameOnly + diff.untrackedFiles
    if checkpoint.gitBranch == nil || checkpoint.gitBranch?.isEmpty == true {
      checkpoint.gitBranch = diff.branch
    }
    if checkpoint.gitHead == nil || checkpoint.gitHead?.isEmpty == true {
      checkpoint.gitHead = diff.head
    }
    checkpoint.postTurnChangedPaths = postChanged
    checkpoint.touchedPaths = TurnCheckpointSnapshot.computeTouchedPaths(
      preTurn: checkpoint.preTurnChangedPaths,
      postTurn: postChanged,
      activityEvents: threads[threadIdx].messages[msgIdx].activityEvents ?? []
    )
    threads[threadIdx].messages[msgIdx].checkpoint = checkpoint
    dirtyThreadIds.insert(threadId)
    _ = await persistDurable()
  }

  /// Safely rewinds to a turn's checkpoint across code (CAS-verified git restore),
  /// browser tab URL, and/or conversation history.
  func rewindToCheckpoint(
    messageId: String,
    revertCode: Bool,
    rewindConversation: Bool,
    restoreBrowser: Bool
  ) async -> TurnRewindResult {
    guard !isActiveThreadBusy else {
      let msg = L10n.t("workspace.composer.stopRunningSessionFirst")
      self.error = msg
      return TurnRewindResult(
        revertedCodePaths: [], failedCodePaths: [], browserRestored: false,
        conversationRewound: false, errorMessage: msg
      )
    }
    guard let threadId = selectedThreadId,
          let threadIdx = threads.firstIndex(where: { $0.id == threadId }),
          let msgIdx = threads[threadIdx].messages.firstIndex(where: { $0.id == messageId })
    else {
      return TurnRewindResult(
        revertedCodePaths: [], failedCodePaths: [], browserRestored: false,
        conversationRewound: false, errorMessage: L10n.t("turnCheckpoint.error.notFound")
      )
    }

    let message = threads[threadIdx].messages[msgIdx]
    let checkpoint = message.checkpoint

    var revertedPaths: [String] = []
    var failedPaths: [String] = []

    if revertCode, let checkpoint {
      await refreshAgentChanges(staged: false)
      let store = ForgeBrowserStore.shared
      let currentTabURL: String? = {
        if let savedTabId = checkpoint.browserTabId,
           let matched = store.tabs.first(where: { $0.id == savedTabId })
        {
          return matched.url
        }
        return store.activeTab?.url
      }()
      let plan = TurnCheckpointSnapshot.rewindPlan(
        for: checkpoint,
        currentDiff: gitContextStore.agentChanges,
        currentBrowserURL: currentTabURL
      )
      for path in plan.restorableCodePaths {
        if let reviewed = await reviewAgentChanges(paths: [path], staged: false),
           Self.reviewedChangesAreRestorable(reviewed, repoId: repoId, checkoutId: checkoutId),
           await restoreAgentChanges(reviewed)
        {
          revertedPaths.append(path)
        } else {
          failedPaths.append(path)
        }
      }
    }

    var browserRestored = false
    if restoreBrowser,
       let savedURL = checkpoint?.browserURL?.trimmingCharacters(in: .whitespacesAndNewlines),
       !savedURL.isEmpty
    {
      let store = ForgeBrowserStore.shared
      let targetTabId: String? = {
        if let savedTabId = checkpoint?.browserTabId,
           store.tabs.contains(where: { $0.id == savedTabId })
        {
          return savedTabId
        }
        return store.activeTab?.id
      }()
      if let targetTabId {
        if (try? await store.navigate(tabId: targetTabId, urlString: savedURL)) != nil {
          browserRestored = true
        }
      }
    }

    var conversationRewound = false
    if TurnCheckpointSnapshot.shouldRewindConversation(
         requested: rewindConversation,
         failedCodePaths: failedPaths
       ),
       let freshThreadIdx = threads.firstIndex(where: { $0.id == threadId }),
       let freshMsgIdx = threads[freshThreadIdx].messages.firstIndex(where: { $0.id == messageId })
    {
      let turnId = threads[freshThreadIdx].messages[freshMsgIdx].clientTurnId
      let cutIndex: Int = {
        if let turnId,
           let userIdx = threads[freshThreadIdx].messages[..<freshMsgIdx].lastIndex(where: {
             $0.role == "user" && $0.clientTurnId == turnId
           })
        {
          return userIdx
        }
        if freshMsgIdx > 0 && threads[freshThreadIdx].messages[freshMsgIdx - 1].role == "user" {
          return freshMsgIdx - 1
        }
        return freshMsgIdx
      }()
      let restoredUserPrompt: String? =
        cutIndex < threads[freshThreadIdx].messages.count
          && threads[freshThreadIdx].messages[cutIndex].role == "user"
        ? threads[freshThreadIdx].messages[cutIndex].text : nil
      threads[freshThreadIdx].messages = Array(threads[freshThreadIdx].messages.prefix(cutIndex))
      threads[freshThreadIdx].updatedAt = Date()
      if let restoredUserPrompt, !restoredUserPrompt.isEmpty {
        composerState.text = restoredUserPrompt
        threads[freshThreadIdx].pendingDraft = restoredUserPrompt
      }
      dirtyThreadIds.insert(threadId)
      _ = await persistDurable()
      conversationRewound = true
    } else if TurnCheckpointSnapshot.shouldMarkRewound(
                revertedCodePaths: revertedPaths,
                failedCodePaths: failedPaths,
                browserRestored: browserRestored
              ),
              let freshThreadIdx = threads.firstIndex(where: { $0.id == threadId }),
              let freshMsgIdx = threads[freshThreadIdx].messages.firstIndex(where: { $0.id == messageId })
    {
      threads[freshThreadIdx].messages[freshMsgIdx].checkpoint?.rewoundAt = Date()
      dirtyThreadIds.insert(threadId)
      _ = await persistDurable()
    }

    return TurnRewindResult(
      revertedCodePaths: revertedPaths,
      failedCodePaths: failedPaths,
      browserRestored: browserRestored,
      conversationRewound: conversationRewound,
      errorMessage: nil
    )
  }

  /// Safely reverts all currently tracked uncommitted files in the bound checkout
  /// via per-file CAS-verified `reviewAgentChanges` + `restoreAgentChanges`.
  func revertAllTrackedAgentChanges() async -> (reverted: Int, failed: Int) {
    guard !isActiveThreadBusy else { return (0, 0) }
    guard let diff = gitContextStore.agentChanges,
          !diff.staged,
          !diff.truncated,
          !diff.nameOnly.isEmpty
    else { return (0, 0) }
    let paths = diff.nameOnly
    var reverted = 0
    var failed = 0
    for path in paths {
      if let reviewed = await reviewAgentChanges(paths: [path], staged: false),
         Self.reviewedChangesAreRestorable(reviewed, repoId: repoId, checkoutId: checkoutId),
         await restoreAgentChanges(reviewed)
      {
        reverted += 1
      } else {
        failed += 1
      }
    }
    return (reverted, failed)
  }
}
