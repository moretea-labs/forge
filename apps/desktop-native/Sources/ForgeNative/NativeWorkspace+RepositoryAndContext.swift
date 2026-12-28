import Combine
import ForgeExtensionHost
import Foundation
import SwiftUI

@MainActor
extension NativeWorkspace {
  func openProject(_ id: String) {
    guard !rejectConversationMutationDuringZenRefinement() else { return }
    guard !busy else {
      self.error = L10n.t("workspace.composer.stopRunningSessionFirst")
      return
    }
    if let recent =
      activeBotThreads
      .filter({ $0.repoId == id && $0.isArchived != true })
      .sorted(by: { $0.updatedAt > $1.updatedAt })
      .first
    {
      selectThread(recent.id)
    } else {
      newThread(inProject: id)
    }
  }

  func selectProject(_ id: String) {
    openProject(id)
  }

  nonisolated static func zenRefinementAllowsConversationContextMutation(refinementActive: Bool)
    -> Bool
  {
    !refinementActive
  }

  nonisolated static func zenRefinementAllowsThreadSelection(
    refinementActive: Bool, refinementThreadId: String?, requestedThreadId: String
  ) -> Bool {
    !refinementActive || (refinementThreadId != nil && requestedThreadId == refinementThreadId)
  }

  nonisolated static func zenRefinementAllowsThreadDeletion(
    refinementActive: Bool, refinementThreadId: String?, selectedThreadId: String?,
    targetThreadId: String
  ) -> Bool {
    !refinementActive
      || (refinementThreadId != nil
        && targetThreadId != refinementThreadId
        && targetThreadId != selectedThreadId)
  }

  func isZenRefinementThread(_ id: String) -> Bool {
    zenRefinementActive && zenRefinementThreadId == id
  }

  func rejectConversationMutationDuringZenRefinement() -> Bool {
    guard
      !Self.zenRefinementAllowsConversationContextMutation(refinementActive: zenRefinementActive)
    else {
      return false
    }
    error = L10n.t("workspace.repository.pressEscBeforeSessionAction")
    return true
  }

  static func zenProjectSwitchAllowed(busy: Bool, refinementActive: Bool) -> Bool {
    !busy && !refinementActive
  }

  var canSwitchZenProject: Bool {
    Self.zenProjectSwitchAllowed(busy: busy, refinementActive: zenRefinementActive)
  }

  var zenProjectSwitchBlockReason: String? {
    if zenRefinementActive { return L10n.t("workspace.repository.pressEscBeforeSwitch") }
    if busy { return L10n.t("workspace.repository.stopAgentBeforeSwitch") }
    return nil
  }

  // Zen switches the Repository context without creating a conversation.
  // The existing thread remains untouched until the user enters Agent Mode.
  func focusZenProject(_ id: String, requestedCheckoutId: String? = nil) {
    guard canSwitchZenProject else {
      error =
        zenRefinementActive
        ? L10n.t("workspace.repository.stopAutoRefineBeforeSwitch")
        : L10n.t("workspace.composer.stopRunningSessionFirst")
      return
    }
    guard let target = projects.first(where: { $0.repoId == id }) else { return }
    zenMode = true
    zenScreen = .board
    zenFocusedRequirementId = nil
    // An explicit Zen project selection also supersedes an in-flight
    // Agent checkout lookup, even when it reselects the current context.
    invalidateProjectContextRequests()
    if semanticProject?.status != "active" || semanticProject?.repositoryIds.contains(id) != true {
      let matches = semanticProjects.filter {
        $0.status == "active" && $0.repositoryIds.contains(id)
      }
      // A Repository is only execution context. Never guess a semantic Project
      // when it has multiple placements or no canonical Project association.
      selectedProjectId = matches.count == 1 ? matches.first?.projectId : nil
    }
    if repoId != id { invalidateRepositoryAccessRequests() }
    if repoId == id && (requestedCheckoutId == nil || checkoutId == requestedCheckoutId) {
      persist()
      if page == .requirement {
        Task { await loadPage() }
      } else {
        show(.requirement)
      }
      return
    }
    invalidateAgentChangesRequests(clearSnapshot: true)
    repoId = id
    checkoutId = requestedCheckoutId ?? target.checkoutId
    checkoutRoot = nil
    checkoutBranch = nil
    checkoutContextLoading = true
    records = []
    planningAutopilotStatuses = [:]
    clearRecordSelection()
    page = .requirement
    error = nil
    persist()
    Task { await refreshProject() }
  }

  func openCheckout(inProject id: String, checkoutId targetCheckoutId: String) {
    guard !rejectConversationMutationDuringZenRefinement() else { return }
    guard !busy else {
      self.error = L10n.t("workspace.composer.stopRunningSessionFirst")
      return
    }
    if let recent =
      threads
      .filter({ $0.repoId == id && $0.checkoutId == targetCheckoutId })
      .max(by: { $0.updatedAt < $1.updatedAt })
    {
      selectThread(recent.id)
    } else {
      newThread(inProject: id, checkoutId: targetCheckoutId)
    }
  }

  func newThread(inProject id: String, checkoutId requestedCheckoutId: String? = nil) {
    guard !rejectConversationMutationDuringZenRefinement() else { return }
    guard !busy else {
      self.error = L10n.t("workspace.composer.stopRunningSessionFirst")
      return
    }
    if repoId == id, checkoutId != nil,
      requestedCheckoutId == nil || requestedCheckoutId == checkoutId
    {
      newThread()
      return
    }
    let sourceThreadId = selectedThreadId
    let sourceProvider = selectedProvider
    invalidateProjectContextRequests()
    let requestGeneration = projectContextGeneration
    Task {
      do {
        let result = try await ForgeBridge.request("read_project_repository", ["repoId": id])
        guard
          projectContextRequestIsCurrent(
            generation: requestGeneration, sourceThreadId: sourceThreadId
          )
        else { return }
        guard !rejectConversationMutationDuringZenRefinement() else { return }
        let context = Self.repositoryCheckoutContext(
          result, requestedCheckoutId: requestedCheckoutId
        )
        guard let targetCheckoutId = context.checkoutId,
          let root = context.checkoutRoot,
          Self.checkoutPathIsGitWorktree(root)
        else {
          self.error = L10n.t("workspace.repository.noValidCheckoutForSession")
          return
        }
        // Resolve first, then create a new conversation identity. The old selected
        // ChatThread remains the sole context authority until this exact point.
        if repoId != id { invalidateRepositoryAccessRequests() }
        let matchedProjects = semanticProjects.filter { $0.repositoryIds.contains(id) }
        selectedProjectId = matchedProjects.count == 1 ? matchedProjects.first?.projectId : nil
        repoId = id
        checkoutId = targetCheckoutId
        checkoutRoot = context.checkoutRoot
        checkoutBranch = context.checkoutBranch
        newThread(provider: sourceProvider)
        await loadRepositoryAccess(for: id)
      } catch {
        guard
          projectContextRequestIsCurrent(
            generation: requestGeneration, sourceThreadId: sourceThreadId
          )
        else { return }
        self.error = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      }
    }
  }

  func registerProject(path: String, openConversation: Bool = true) async -> Bool {
    guard !rejectConversationMutationDuringZenRefinement() else { return false }
    guard !registeringProject else { return false }
    guard !busy else {
      let message = L10n.t("workspace.composer.stopRunningSessionFirst")
      self.error = message
      self.projectRegistrationError = message
      return false
    }
    registeringProject = true
    projectRegistrationError = nil
    defer { registeringProject = false }
    let target = URL(fileURLWithPath: path)
      .resolvingSymlinksInPath().standardizedFileURL
    do {
      let value = try await ForgeBridge.request("register_project", ["path": target.path])
      guard let repository = value["repository"] as? [String: Any],
        let registeredRepoId = repository["repoId"] as? String,
        let registeredCheckoutId = repository["activeCheckoutId"] as? String
      else {
        let message = L10n.t("workspace.repository.missingIdentityOnRegister")
        self.error = message
        self.projectRegistrationError = message
        return false
      }
      await refreshProjects()
      guard projects.contains(where: { $0.repoId == registeredRepoId }) else {
        let message = L10n.t("workspace.repository.notInRegistryYet")
        self.error = message
        self.projectRegistrationError = message
        return false
      }
      // A linked worktree may share the primary repository's display
      // root. Always select the checkout returned by the canonical
      // registration receipt rather than comparing localRoot strings.
      if openConversation {
        newThread(inProject: registeredRepoId, checkoutId: registeredCheckoutId)
      } else {
        focusZenProject(registeredRepoId, requestedCheckoutId: registeredCheckoutId)
      }
      projectRegistrationError = nil
      return true
    } catch {
      self.error = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      self.projectRegistrationError = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      return false
    }
  }

  nonisolated static func repositoryCheckoutContext(
    _ result: [String: Any], requestedCheckoutId: String?
  ) -> RepositoryCheckoutContext {
    let repository = result["repository"] as? [String: Any] ?? [:]
    let targetCheckoutId = requestedCheckoutId ?? repository["activeCheckoutId"] as? String
    let checkouts = repository["checkouts"] as? [[String: Any]] ?? []
    let target = checkouts.first {
      $0["checkoutId"] as? String == targetCheckoutId
        && ($0["lifecycle"] as? String ?? "active") == "active"
    }
    let root = target.flatMap { $0["path"] as? String }
      .map { URL(fileURLWithPath: $0).resolvingSymlinksInPath().standardizedFileURL }
    return RepositoryCheckoutContext(
      checkoutId: targetCheckoutId,
      checkoutRoot: root,
      checkoutBranch: target?["branch"] as? String
    )
  }

  // Resolve labels from the canonical repository checkout projection. ChatThread keeps
  // only the checkout identity; branch/path metadata is never copied into conversation state.
  nonisolated static func repositoryCheckoutLabels(
    _ result: [String: Any], requestedCheckoutIds: [String]
  ) -> [String: String] {
    let repository = result["repository"] as? [String: Any] ?? [:]
    let rows = repository["checkouts"] as? [[String: Any]] ?? []
    let requested = Set(requestedCheckoutIds)
    let activeRows: [(id: String, path: String, branch: String?)] = rows.compactMap { row in
      guard let id = row["checkoutId"] as? String, !id.isEmpty,
        let path = row["path"] as? String, !path.isEmpty,
        (row["lifecycle"] as? String ?? "active") == "active"
      else { return nil }
      return (id, path, row["branch"] as? String)
    }

    func baseLabel(_ checkout: (id: String, path: String, branch: String?)) -> String {
      let branch = (checkout.branch ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
      if !branch.isEmpty { return branch }
      let directory = URL(fileURLWithPath: checkout.path).lastPathComponent
      return directory.isEmpty ? String(checkout.id.prefix(8)) : directory
    }

    let baseCounts = Dictionary(grouping: activeRows, by: baseLabel).mapValues { $0.count }
    var labels: [String: String] = [:]
    for checkout in activeRows where requested.contains(checkout.id) {
      var label = baseLabel(checkout)
      if baseCounts[label, default: 0] > 1 {
        let directory = URL(fileURLWithPath: checkout.path).lastPathComponent
        label +=
          " · "
          + (directory.isEmpty || directory == label
            ? String(checkout.id.prefix(8))
            : directory)
      }
      if labels.values.contains(label) {
        label += " · " + String(checkout.id.prefix(8))
      }
      labels[checkout.id] = label
    }
    return labels
  }

  nonisolated static func repositoryAccessMode(_ result: [String: Any], repoId: String) -> String? {
    guard let repository = result["repository"] as? [String: Any],
      repository["repoId"] as? String == repoId,
      let policy = result["repositoryPolicy"] as? [String: Any],
      policy["repoId"] as? String == repoId,
      let mode = policy["mode"] as? String,
      mode == "request" || mode == "full_access"
    else { return nil }
    return mode
  }

  nonisolated static func isRepositoryAccessError(_ message: String?) -> Bool {
    message?.hasPrefix(L10n.t("workspace.repository.projectPermissions")) == true
  }

  func invalidateRepositoryAccessRequests() {
    repositoryAccessRequestGeneration += 1
    repositoryAccessLoading = false
    repositoryAccessMode = "request"
  }

  func repositoryAccessOperationIsCurrent(_ generation: Int, repoId targetRepoId: String)
    -> Bool
  {
    Self.projectScopedRequestIsCurrent(
      requestRepoId: targetRepoId, currentRepoId: repoId,
      requestGeneration: generation, currentGeneration: repositoryAccessRequestGeneration
    )
  }

  func finishRepositoryAccessOperation(_ generation: Int, repoId targetRepoId: String) {
    guard repositoryAccessOperationIsCurrent(generation, repoId: targetRepoId) else { return }
    repositoryAccessLoading = false
  }

  func loadRepositoryAccess(for targetRepoId: String? = nil) async {
    guard let targetRepoId = targetRepoId ?? repoId else {
      invalidateRepositoryAccessRequests()
      repositoryAccessMode = "request"
      return
    }
    guard repoId == targetRepoId, !repositoryAccessLoading else { return }
    repositoryAccessRequestGeneration += 1
    let requestGeneration = repositoryAccessRequestGeneration
    repositoryAccessLoading = true
    defer { finishRepositoryAccessOperation(requestGeneration, repoId: targetRepoId) }
    do {
      let value = try await ForgeBridge.request("read_repository_access", ["repoId": targetRepoId])
      guard repositoryAccessOperationIsCurrent(requestGeneration, repoId: targetRepoId) else {
        return
      }
      guard let mode = Self.repositoryAccessMode(value, repoId: targetRepoId) else {
        repositoryAccessMode = "request"
        self.error = L10n.t("workspace.repository.permissionStateUnconfirmed")
        return
      }
      repositoryAccessMode = mode
      if Self.isRepositoryAccessError(self.error) { self.error = nil }
    } catch {
      guard repositoryAccessOperationIsCurrent(requestGeneration, repoId: targetRepoId) else {
        return
      }
      repositoryAccessMode = "request"
      self.error = L10n.t(
        "workspace.repository.permissionReadFailed",
        ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      )
    }
  }

  func setRepositoryAccessMode(_ mode: String) async -> Bool {
    guard let repoId else {
      repositoryAccessMode = "request"
      self.error = L10n.t("workspace.autopilot.selectProjectFirst")
      return false
    }
    guard mode == "request" || mode == "full_access" else { return false }
    guard !repositoryAccessLoading else { return false }
    repositoryAccessRequestGeneration += 1
    let requestGeneration = repositoryAccessRequestGeneration
    repositoryAccessLoading = true
    defer { finishRepositoryAccessOperation(requestGeneration, repoId: repoId) }
    do {
      let value = try await ForgeBridge.request(
        "set_repository_access",
        [
          "repoId": repoId, "mode": mode,
        ])
      guard repositoryAccessOperationIsCurrent(requestGeneration, repoId: repoId) else {
        return false
      }
      guard let confirmedMode = Self.repositoryAccessMode(value, repoId: repoId),
        confirmedMode == mode
      else {
        repositoryAccessMode = "request"
        self.error = L10n.t("workspace.repository.permissionSwitchUnconfirmed")
        return false
      }
      repositoryAccessMode = confirmedMode
      self.error = nil
      return true
    } catch {
      guard repositoryAccessOperationIsCurrent(requestGeneration, repoId: repoId) else {
        return false
      }
      repositoryAccessMode = "request"
      self.error = L10n.t(
        "workspace.repository.permissionSwitchFailed",
        ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      )
      return false
    }
  }

}
