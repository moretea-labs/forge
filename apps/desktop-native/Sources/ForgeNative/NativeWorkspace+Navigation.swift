import Combine
import Foundation

@MainActor
extension NativeWorkspace {
  func openWorkbench() {
    zenMode = true
    zenScreen = .board
    zenFocusedRequirementId = nil
    show(.requirement)
  }

  func show(_ page: NativePage) {
    guard self.page != page else {
      if page != .requirement { zenMode = false }
      return
    }
    pushNavigationOrigin()
    if page != .requirement { zenMode = false }
    error = nil
    self.page = page
    if page == .agent, let thread, !zenRefinementActive {
      activateThreadContext(thread)
    } else if page != .agent {
      Task { await loadPage() }
    }
  }

  func goBack() {
    guard let target = navigationBackStack.last else { return }
    let threadChanged = target.threadId != selectedThreadId
    let contextChangedBeforeActivation =
      selectedProjectId != target.projectId
      || repoId != target.repoId
      || checkoutId != target.checkoutId
    if zenRefinementActive && (threadChanged || contextChangedBeforeActivation) {
      _ = rejectConversationMutationDuringZenRefinement()
      return
    }
    navigationBackStack.removeLast()
    restoreNavigationEntry(target)
  }

  func restoreNavigationEntry(_ target: NativeNavigationEntry) {
    let threadChanged = target.threadId != selectedThreadId
    let contextChangedBeforeActivation =
      selectedProjectId != target.projectId
      || repoId != target.repoId
      || checkoutId != target.checkoutId
    if let targetThreadId = target.threadId,
      let targetThread = threads.first(where: { $0.id == targetThreadId }),
      !zenRefinementActive
    {
      activateThreadContext(targetThread, refreshProjectContext: false)
    }
    let contextChanged =
      selectedProjectId != target.projectId
      || repoId != target.repoId
      || checkoutId != target.checkoutId
    if contextChanged {
      if repoId != target.repoId {
        invalidateRepositoryAccessRequests()
        repositoryAccessMode = "request"
      }
      invalidateProjectContextRequests()
      invalidateAgentChangesRequests(clearSnapshot: true)
      checkoutRoot = nil
      checkoutBranch = nil
      repoId = target.repoId
      checkoutId = target.checkoutId
      clearRecordSelection()
      records = []
      detail = ""
      planningAutopilotStatuses = [:]
      planningAutopilotStatusError = nil
      zenGitHubBoardItems = []
      zenGitHubBoardConfigured = nil
      zenGitHubBoardTruncated = false
      zenGitHubBoardError = nil
    }
    selectedProjectId = target.projectId
    zenMode = target.zenMode
    zenScreen = target.zenScreen
    zenFocusedRequirementId = target.focusedRequirementId
    clearRecordSelection()
    error = nil
    page = target.page
    persist()
    let shouldRefreshProject =
      repoId != nil
      && (threadChanged || contextChangedBeforeActivation || contextChanged || checkoutRoot == nil)
    checkoutContextLoading = shouldRefreshProject
    Task {
      if shouldRefreshProject {
        await refreshProject()
      } else if target.page != .agent {
        await loadPage()
      }
      if let recordId = target.recordId,
        [.requirement, .plan].contains(target.page),
        records.contains(where: { $0.id == recordId })
      {
        await openRecord(recordId)
      }
    }
  }

  func clearRecordSelection() {
    invalidateAutopilotRequests()
    selectedRecord = nil
    recordDetail = nil
  }
  func toggleConversationSearch() {
    show(.agent)
    showSearch.toggle()
    if !showSearch { search = "" }
  }
}
