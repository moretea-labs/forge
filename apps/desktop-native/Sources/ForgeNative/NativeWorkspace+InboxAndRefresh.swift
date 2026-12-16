import Combine
import Foundation

@MainActor
extension NativeWorkspace {
  nonisolated static func decodeProjects(_ result: [String: Any]) throws -> [ForgeProject] {
    guard let rows = result["repositories"] as? [[String: Any]] else {
      throw ForgeBridgeError.invalidResponse
    }
    let bytes = try JSONSerialization.data(withJSONObject: rows)
    return try JSONDecoder().decode([ForgeProject].self, from: bytes)
  }

  nonisolated static func decodeSemanticProjects(_ result: [String: Any]) throws
    -> [ForgeSemanticProject]
  {
    let data = result["data"] as? [String: Any] ?? result
    guard let rows = data["projects"] as? [[String: Any]] else {
      throw ForgeBridgeError.invalidResponse
    }
    let bytes = try JSONSerialization.data(withJSONObject: rows)
    return try JSONDecoder().decode([ForgeSemanticProject].self, from: bytes)
  }

  nonisolated static func decodeSemanticProject(_ result: [String: Any]) throws
    -> ForgeSemanticProject
  {
    let data = result["data"] as? [String: Any] ?? result
    guard let row = data["project"] as? [String: Any] else {
      throw ForgeBridgeError.invalidResponse
    }
    let bytes = try JSONSerialization.data(withJSONObject: row)
    return try JSONDecoder().decode(ForgeSemanticProject.self, from: bytes)
  }

  nonisolated static func decodeSemanticProjectDetail(_ result: [String: Any]) throws
    -> ForgeSemanticProjectDetail
  {
    let data = result["data"] as? [String: Any] ?? result
    guard data["project"] as? [String: Any] != nil,
      data["requirements"] as? [[String: Any]] != nil,
      data["revisionHistory"] as? [[String: Any]] != nil
    else {
      throw ForgeBridgeError.invalidResponse
    }
    let bytes = try JSONSerialization.data(withJSONObject: data)
    return try JSONDecoder().decode(ForgeSemanticProjectDetail.self, from: bytes)
  }

  func readSemanticProjectDetail(projectId: String, offset: Int = 0) async throws
    -> ForgeSemanticProjectDetail
  {
    let normalizedId = projectId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !normalizedId.isEmpty,
      let project = semanticProjects.first(where: { $0.projectId == normalizedId })
    else {
      throw ForgeBridgeError.invalidResponse
    }
    var arguments: [String: Any] = [
      "projectId": normalizedId,
      "detailLevel": "detail",
      "limit": 100,
      "offset": max(0, min(offset, 100_000)),
    ]
    if let workspaceId = project.workspaceId { arguments["workspaceId"] = workspaceId }
    let result = try await ForgeBridge.request("project_get", arguments)
    let detail = try Self.decodeSemanticProjectDetail(result)
    guard detail.project.projectId == normalizedId,
      project.workspaceId == nil || detail.project.workspaceId == project.workspaceId
    else {
      throw ForgeBridgeError.invalidResponse
    }
    return detail
  }

  func beginSemanticProjectListRefresh() -> Int {
    semanticProjectListRequestGeneration &+= 1
    return semanticProjectListRequestGeneration
  }

  func semanticProjectListRequestIsCurrent(_ generation: Int) -> Bool {
    semanticProjectListRequestGeneration == generation
  }

  @discardableResult
  func refreshSemanticProjects() async -> [ForgeSemanticProject]? {
    let generation = beginSemanticProjectListRefresh()
    semanticProjectsLoading = true
    semanticProjectsError = nil
    defer {
      if semanticProjectListRequestIsCurrent(generation) {
        semanticProjectsLoading = false
      }
    }
    do {
      let result = try await ForgeBridge.request("project_list", ["limit": 100, "offset": 0])
      guard semanticProjectListRequestIsCurrent(generation) else { return nil }
      let refreshedProjects = try Self.decodeSemanticProjects(result)
      semanticProjects = refreshedProjects
      if selectedProjectId == nil, let repoId {
        let matches = refreshedProjects.filter { $0.repositoryIds.contains(repoId) }
        if matches.count == 1, let match = matches.first {
          await selectSemanticProject(match.projectId)
        }
      }
      return refreshedProjects
    } catch {
      guard semanticProjectListRequestIsCurrent(generation) else { return nil }
      semanticProjectsError = error.localizedDescription
      return nil
    }
  }

  nonisolated static func projectRepositorySelection(
    currentRepoId: String?, requestedRepoId: String?, availableRepoIds: [String],
    projectScope: Bool = false
  ) -> String? {
    if projectScope { return nil }
    if let requestedRepoId {
      return availableRepoIds.contains(requestedRepoId) ? requestedRepoId : nil
    }
    return currentRepoId.flatMap { availableRepoIds.contains($0) ? $0 : nil }
  }

  nonisolated static func registeredProjectRepository(
    for repositoryId: String?, repositories: [ForgeProject]
  ) -> ForgeProject? {
    guard let repositoryId else { return nil }
    return repositories.first { $0.repoId == repositoryId }
  }

  nonisolated static func agentThreadMatchesContext(
    _ thread: ChatThread?, repoId: String?, checkoutId: String?, projectId: String?
  ) -> Bool {
    guard let thread else { return false }
    return thread.repoId == repoId && thread.checkoutId == checkoutId
      && thread.projectId == projectId
  }

  nonisolated static func projectDetailRequirementScopeIsValid(
    project: ForgeSemanticProject, repositoryId: String?
  ) -> Bool {
    guard project.status == "active" else { return false }
    guard let repositoryId else { return true }
    return project.repositoryIds.contains(repositoryId)
  }

  func selectSemanticProject(
    _ projectId: String, repositoryId requestedRepoId: String? = nil, projectScope: Bool = false
  ) async {
    guard !busy else {
      error = "请先停止正在运行的会话，再切换项目。"
      return
    }
    guard let project = semanticProjects.first(where: { $0.projectId == projectId }),
      project.status == "active"
    else {
      error = "项目已归档、不存在或尚未加载，请刷新项目列表。"
      return
    }
    let targetRepoId = Self.projectRepositorySelection(
      currentRepoId: repoId, requestedRepoId: requestedRepoId,
      availableRepoIds: project.repositoryIds, projectScope: projectScope
    )
    if let requestedRepoId, targetRepoId != requestedRepoId {
      error = "该仓库不属于所选项目。"
      return
    }
    // A Project placement is a semantic task scope. A registered repository
    // and verified checkout are needed only for repository-bound execution.
    let localRepository = Self.registeredProjectRepository(
      for: targetRepoId, repositories: projects)
    let projectChanged = selectedProjectId != projectId
    let repositoryContextChanged =
      repoId != targetRepoId
      || (targetRepoId == nil && checkoutId != nil)
      || (targetRepoId != nil && localRepository == nil
        && (checkoutId != nil || checkoutRoot != nil || checkoutBranch != nil
          || checkoutContextLoading || repositoryAccessMode != "request" || agentChanges != nil))
    let refreshLocalRepository =
      targetRepoId != nil && localRepository != nil
      && (repositoryContextChanged || checkoutId == nil)
    guard projectChanged || repositoryContextChanged || refreshLocalRepository else { return }
    guard !rejectConversationMutationDuringZenRefinement() else { return }
    let targetCheckoutId = repositoryContextChanged ? localRepository?.checkoutId : checkoutId
    invalidateProjectContextRequests()
    if repositoryContextChanged || refreshLocalRepository {
      invalidateRepositoryAccessRequests()
      invalidateAgentChangesRequests(clearSnapshot: true)
      repoId = targetRepoId
      checkoutId = targetCheckoutId
      checkoutRoot = nil
      checkoutBranch = nil
      checkoutContextLoading = localRepository != nil
      zenGitHubBoardItems = []
      zenGitHubBoardConfigured = nil
      zenGitHubBoardError = nil
      planningAutopilotStatuses = [:]
    }
    selectedProjectId = projectId
    if let index = threads.firstIndex(where: { $0.id == selectedThreadId }),
      threads[index].messages.isEmpty, !threads[index].hasUnsentContent
    {
      threads[index].projectId = projectId
      threads[index].repoId = targetRepoId
      threads[index].checkoutId = targetCheckoutId
      threads[index].updatedAt = Date()
    }
    persist()
    clearRecordSelection()
    records = []
    detail = ""
    error = nil
    if refreshLocalRepository {
      await refreshProject()
    } else if [.requirement, .plan].contains(page) {
      await loadPage()
    }
  }

  nonisolated static func availableProjectPlacementRepositories(
    repositories: [ForgeProject], semanticProjects: [ForgeSemanticProject]
  ) -> [ForgeProject] {
    let assigned = Set(semanticProjects.flatMap(\.repositoryIds))
    return repositories.filter { !assigned.contains($0.repoId) }.sorted {
      $0.label.localizedStandardCompare($1.label) == .orderedAscending
    }
  }

  nonisolated static func semanticProjectCreationArguments(
    projectId: String, displayName: String, repositoryId: String?
  ) -> [String: Any] {
    var arguments: [String: Any] = ["projectId": projectId, "displayName": displayName]
    if let repositoryId { arguments["repoId"] = repositoryId }
    return arguments
  }

  nonisolated static func semanticProjectCreationReadbackMatches(
    _ project: ForgeSemanticProject, projectId: String, displayName: String, repositoryId: String?
  ) -> Bool {
    guard project.projectId == projectId, project.displayName == displayName else { return false }
    let expectedRepositoryIds = repositoryId.map { [$0] } ?? []
    return project.repositoryIds.count == expectedRepositoryIds.count
      && Set(project.repositoryIds) == Set(expectedRepositoryIds)
  }

  func createSemanticProject(displayName: String, repositoryId: String? = nil) async -> Bool {
    guard !busy else {
      error = "请先停止正在运行的会话。"
      return false
    }
    let name = displayName.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !name.isEmpty else {
      error = "项目名称不能为空。"
      return false
    }
    if let repositoryId {
      guard projects.contains(where: { $0.repoId == repositoryId }) else {
        error = "所选仓库当前不可用，请刷新仓库列表。"
        return false
      }
      guard !semanticProjects.contains(where: { $0.repositoryIds.contains(repositoryId) }) else {
        error = "该仓库已关联到其他项目，请选择未关联的仓库。"
        return false
      }
    }
    let projectId = Self.semanticRecordId(prefix: "PROJECT")
    let contextGeneration = projectContextGeneration
    let arguments = Self.semanticProjectCreationArguments(
      projectId: projectId, displayName: name, repositoryId: repositoryId
    )
    do {
      let receipt = try await ForgeBridge.request("project_create", arguments)
      let created = try Self.decodeSemanticProject(receipt)
      guard created.projectId == projectId, created.displayName == name else {
        throw ForgeBridgeError.invalidResponse
      }

      let readbackProjects = await refreshSemanticProjects()
      guard let readback = readbackProjects?.first(where: { $0.projectId == projectId }),
        Self.semanticProjectCreationReadbackMatches(
          readback, projectId: projectId, displayName: name, repositoryId: repositoryId
        )
      else {
        if !semanticProjects.contains(where: { $0.projectId == projectId }) {
          semanticProjects.insert(created, at: 0)
        }
        error =
          repositoryId == nil
          ? "项目已创建，但尚未从项目列表确认。请刷新核对，不要重复创建。"
          : "项目已创建，但仓库关联尚未从项目列表确认。请刷新核对，不要重复创建。"
        return true
      }

      if let repositoryId, projectContextGeneration == contextGeneration {
        await selectSemanticProject(projectId, repositoryId: repositoryId)
      } else {
        error = nil
      }
      return true
    } catch {
      self.error = "项目创建未确认：\(error.localizedDescription)"
      return false
    }
  }

  func reviseSemanticProject(
    projectId: String, expectedRevision: Int, displayName: String? = nil, status: String? = nil
  ) async -> Bool {
    guard !busy, expectedRevision > 0,
      displayName?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty != true,
      displayName != nil || status != nil
    else {
      error = "无法确认项目修改内容或版本。"
      return false
    }
    var arguments: [String: Any] = ["projectId": projectId, "expectedRevision": expectedRevision]
    if let displayName {
      arguments["displayName"] = displayName.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    if let status { arguments["projectStatus"] = status }
    do {
      let receipt = try await ForgeBridge.request("project_revise", arguments)
      let changed = try Self.decodeSemanticProject(receipt)
      guard changed.projectId == projectId, changed.revision == expectedRevision + 1,
        displayName == nil
          || changed.displayName == displayName?.trimmingCharacters(in: .whitespacesAndNewlines),
        status == nil || changed.status == status
      else {
        throw ForgeBridgeError.invalidResponse
      }
      if let index = semanticProjects.firstIndex(where: { $0.projectId == projectId }) {
        semanticProjects[index] = changed
      }
      error = nil
      Task { await refreshSemanticProjects() }
      return true
    } catch {
      self.error = "项目修改未确认：\(error.localizedDescription)"
      return false
    }
  }

  func beginProjectListRefresh() -> Int {
    projectListRequestGeneration &+= 1
    return projectListRequestGeneration
  }

  func projectListRequestIsCurrent(_ generation: Int) -> Bool {
    projectListRequestGeneration == generation
  }

  nonisolated static func projectCheckoutRequestIsCurrent(
    requestGeneration: Int, currentGeneration: Int,
    requestedRepoId: String, expandedRepoId: String?
  ) -> Bool {
    requestGeneration == currentGeneration && requestedRepoId == expandedRepoId
  }

  func refreshProjects() async {
    let requestGeneration = beginProjectListRefresh()
    projectsLoading = true
    projectsError = nil
    defer { if projectListRequestIsCurrent(requestGeneration) { projectsLoading = false } }
    do {
      let result = try await ForgeBridge.request("read_projects")
      guard projectListRequestIsCurrent(requestGeneration) else { return }
      projects = try Self.decodeProjects(result)
    } catch {
      guard projectListRequestIsCurrent(requestGeneration) else { return }
      projectsError = error.localizedDescription
    }
  }

  func beginWorkspaceRefresh() -> Int {
    workspaceRefreshRequestGeneration &+= 1
    return workspaceRefreshRequestGeneration
  }

  func workspaceRefreshRequestIsCurrent(_ generation: Int) -> Bool {
    generation == workspaceRefreshRequestGeneration
  }

  func invalidateWorkspaceRefreshRequests() {
    workspaceRefreshRequestGeneration &+= 1
  }

  func refresh() async {
    let requestGeneration = beginWorkspaceRefresh()
    async let repositoryRefresh: Void = refreshProjects()
    async let semanticRefresh = refreshSemanticProjects()
    _ = await (repositoryRefresh, semanticRefresh)
    guard workspaceRefreshRequestIsCurrent(requestGeneration) else { return }

    let shouldLoadSettings = !settingsLoading
    async let settingsTask: [String: Any]? = shouldLoadSettings
      ? (try? await ForgeBridge.request("read_local_api_settings")) : nil
    async let projectTask: Void = refreshProject()
    async let requestsTask: Void = loadUserRequests()
    let (settingsValue, _, _) = await (settingsTask, projectTask, requestsTask)
    guard workspaceRefreshRequestIsCurrent(requestGeneration) else { return }
    if let settingsValue, let parsed = Self.localApiSettingsDetail(settingsValue) {
      localApiSettings = parsed
    }
    initialRefreshCompleted = true
    error = nil

    // Defer slow controller connection probe (which invokes external CLI/tunnel checks)
    // so it never blocks workspace startup or stalls concurrent page queries.
    if shouldLoadSettings && connectionStatus == nil {
      Task { @MainActor [weak self] in
        guard let self, self.workspaceRefreshRequestIsCurrent(requestGeneration) else { return }
        let connectionValue = try? await ForgeBridge.request("read_connection_status")
        guard self.workspaceRefreshRequestIsCurrent(requestGeneration) else { return }
        if let connectionValue, let parsed = Self.controllerConnectionDetail(connectionValue) {
          self.connectionStatus = parsed
        }
      }
    }
  }

  func beginZenGitHubBoardRefresh() -> Int {
    zenGitHubBoardRequestGeneration &+= 1
    zenGitHubBoardLoading = true
    zenGitHubBoardError = nil
    return zenGitHubBoardRequestGeneration
  }

  func zenGitHubBoardRequestIsCurrent(_ generation: Int, repoId targetRepoId: String) -> Bool {
    Self.projectScopedRequestIsCurrent(
      requestRepoId: targetRepoId, currentRepoId: repoId,
      requestGeneration: generation, currentGeneration: zenGitHubBoardRequestGeneration
    )
  }

  func finishZenGitHubBoardRefresh(_ generation: Int) {
    guard zenGitHubBoardRequestGeneration == generation else { return }
    zenGitHubBoardLoading = false
  }

  func loadZenGitHubBoard() async {
    guard let repoId = projectRepositoryId else {
      zenGitHubBoardRequestGeneration &+= 1
      zenGitHubBoardLoading = false
      zenGitHubBoardItems = []
      zenGitHubBoardConfigured = nil
      zenGitHubBoardTruncated = false
      zenGitHubBoardError = nil
      return
    }
    let requestGeneration = beginZenGitHubBoardRefresh()
    defer { finishZenGitHubBoardRefresh(requestGeneration) }
    do {
      let data = try await ForgeBridge.request("read_github_project_items", ["repoId": repoId])
      guard zenGitHubBoardRequestIsCurrent(requestGeneration, repoId: repoId) else { return }
      guard let configured = data["configured"] as? Bool,
        let rows = data["items"] as? [[String: Any]],
        JSONSerialization.isValidJSONObject(rows)
      else {
        throw ForgeBridgeError.invalidResponse
      }
      let bytes = try JSONSerialization.data(withJSONObject: rows)
      let items = try JSONDecoder().decode([ZenGitHubBoardItem].self, from: bytes)
      zenGitHubBoardConfigured = configured
      zenGitHubBoardItems = configured ? items : []
      zenGitHubBoardTruncated = data["truncated"] as? Bool ?? false
      zenGitHubBoardError = nil
    } catch {
      guard zenGitHubBoardRequestIsCurrent(requestGeneration, repoId: repoId) else { return }
      zenGitHubBoardConfigured = nil
      zenGitHubBoardItems = []
      zenGitHubBoardError = error.localizedDescription
    }
  }
}
