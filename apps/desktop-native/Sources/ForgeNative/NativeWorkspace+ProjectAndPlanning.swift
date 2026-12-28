import Combine
import ForgeExtensionHost
import Foundation
import SwiftUI

@MainActor
extension NativeWorkspace {
  func beginProjectRepositoryRefresh() -> Int {
    projectRepositoryRequestGeneration &+= 1
    return projectRepositoryRequestGeneration
  }

  func projectRepositoryRequestIsCurrent(
    _ generation: Int, repoId targetRepoId: String, requestedCheckoutId: String?
  ) -> Bool {
    Self.projectScopedRequestIsCurrent(
      requestRepoId: targetRepoId, currentRepoId: repoId,
      requestGeneration: generation, currentGeneration: projectRepositoryRequestGeneration
    ) && self.checkoutId == requestedCheckoutId
  }

  // Resolve a conversation's exact checkout without mutating the currently selected
  // Agent/Zen repository context. Assets uses this only when opening a context file
  // whose checkout is not the repository's currently projected checkout.
  func resolveCheckoutRoot(repoId: String, checkoutId: String) async throws -> URL? {
    let result = try await ForgeBridge.request("read_project_repository", ["repoId": repoId])
    let context = Self.repositoryCheckoutContext(result, requestedCheckoutId: checkoutId)
    guard context.checkoutId == checkoutId,
      Self.checkoutPathIsGitWorktree(context.checkoutRoot)
    else { return nil }
    return context.checkoutRoot
  }

  /// Auto mode for a projectless first turn. Resolution is advisory until a unique high-confidence
  /// semantic Project also has one usable local repository placement. It never changes access policy.
  func autoResolveProjectContextIfNeeded(prompt: String, threadId: String) async {
    guard selectedThreadId == threadId,
      selectedProjectId == nil,
      repoId == nil,
      let index = threads.firstIndex(where: { $0.id == threadId }),
      threads[index].projectId == nil,
      threads[index].repoId == nil,
      threads[index].requirementId == nil,
      threads[index].planId == nil,
      threads[index].messages.isEmpty
    else { return }
    do {
      let result = try await ForgeBridge.request("project_resolve", ["query": prompt])
      guard result["confidence"] as? String == "high",
        result["ambiguous"] as? Bool != true,
        let project = result["project"] as? [String: Any],
        let projectId = project["projectId"] as? String,
        !projectId.isEmpty,
        let placement = result["placement"] as? [String: Any],
        let resolvedRepoId = placement["repositoryId"] as? String,
        !resolvedRepoId.isEmpty,
        let resolvedCheckoutId = placement["checkoutId"] as? String,
        !resolvedCheckoutId.isEmpty
      else { return }
      guard selectedThreadId == threadId,
        let currentIndex = threads.firstIndex(where: { $0.id == threadId }),
        threads[currentIndex].projectId == nil,
        threads[currentIndex].repoId == nil,
        threads[currentIndex].requirementId == nil,
        threads[currentIndex].planId == nil,
        threads[currentIndex].messages.isEmpty
      else { return }
      threads[currentIndex].projectId = projectId
      threads[currentIndex].repoId = resolvedRepoId
      threads[currentIndex].checkoutId = resolvedCheckoutId
      threads[currentIndex].updatedAt = Date()
      let rebound = threads[currentIndex]
      activateThreadContext(rebound, refreshProjectContext: false)
      await refreshProject()
      guard selectedThreadId == threadId,
        selectedProjectId == projectId,
        repoId == resolvedRepoId,
        let refreshedIndex = threads.firstIndex(where: { $0.id == threadId })
      else { return }
      threads[refreshedIndex].checkoutId = checkoutId
      threads[refreshedIndex].updatedAt = Date()
      persist()
    } catch {
      // Auto resolution is intentionally fail-open for conversation: no match/provider failure keeps
      // the thread global and therefore cannot accidentally grant repository effects.
    }
  }

  func refreshProject() async {
    guard let repoId else {
      projectRepositoryRequestGeneration &+= 1
      checkoutContextLoading = false
      return
    }
    let requestGeneration = beginProjectRepositoryRefresh()
    let requestedCheckoutId = checkoutId
    checkoutContextLoading = true
    do {
      let result = try await ForgeBridge.request("read_project_repository", ["repoId": repoId])
      guard
        projectRepositoryRequestIsCurrent(
          requestGeneration, repoId: repoId, requestedCheckoutId: requestedCheckoutId
        )
      else { return }
      let context = Self.repositoryCheckoutContext(result, requestedCheckoutId: requestedCheckoutId)
      checkoutId = context.checkoutId
      checkoutRoot = context.checkoutRoot
      checkoutBranch = context.checkoutBranch
      checkoutContextLoading = false
      projectRepositoryRefreshRevision &+= 1
      if page != .agent {
        async let accessTask: Void = loadRepositoryAccess(for: repoId)
        async let pageTask: Void = loadPage()
        _ = await (accessTask, pageTask)
      } else {
        await loadRepositoryAccess(for: repoId)
      }
    } catch {
      guard
        projectRepositoryRequestIsCurrent(
          requestGeneration, repoId: repoId, requestedCheckoutId: requestedCheckoutId
        )
      else { return }
      checkoutRoot = nil
      checkoutBranch = nil
      checkoutContextLoading = false
      projectRepositoryRefreshRevision &+= 1
      self.error = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
    }
  }
  nonisolated static func planningScopeArguments(projectId: String?, repoId: String?) -> [String:
    Any]
  {
    var arguments: [String: Any] = [:]
    if let projectId, !projectId.isEmpty { arguments["projectId"] = projectId }
    if let repoId, !repoId.isEmpty { arguments["repoId"] = repoId }
    return arguments
  }

  func readPlanningRecords(projectId: String?, repoId: String?) async throws -> [ForgeRecord] {
    let scope = Self.planningScopeArguments(projectId: projectId, repoId: repoId)
    async let requirementResultTask = ForgeBridge.request("read_project_requirement_list", scope)
    async let planResultTask = ForgeBridge.request("read_project_plan_list", scope)
    let (requirementResult, planResult) = try await (requirementResultTask, planResultTask)
    let requirementData = requirementResult["data"] as? [String: Any] ?? requirementResult
    guard let requirementRows = requirementData["requirements"] as? [[String: Any]] else {
      throw ForgeBridgeError.invalidResponse
    }
    let planData = planResult["data"] as? [String: Any] ?? planResult
    guard let planRows = planData["plans"] as? [[String: Any]] else {
      throw ForgeBridgeError.invalidResponse
    }
    return Self.planningRecords(requirementRows: requirementRows, planRows: planRows)
  }

  func readPlanRecordsOnly(projectId: String?, repoId: String?) async throws -> [ForgeRecord] {
    let scope = Self.planningScopeArguments(projectId: projectId, repoId: repoId)
    let planResult = try await ForgeBridge.request("read_project_plan_list", scope)
    let planData = planResult["data"] as? [String: Any] ?? planResult
    guard let planRows = planData["plans"] as? [[String: Any]] else {
      throw ForgeBridgeError.invalidResponse
    }
    return Self.planningRecords(requirementRows: [], planRows: planRows)
  }

  func beginPlanningPageRefresh() -> Int {
    planningPageRequestGeneration &+= 1
    return planningPageRequestGeneration
  }

  func planningPageRequestIsCurrent(
    _ generation: Int, repoId targetRepoId: String, page targetPage: NativePage,
    contextGeneration: Int
  ) -> Bool {
    Self.projectScopedRequestIsCurrent(
      requestRepoId: targetRepoId, currentRepoId: repoId,
      requestGeneration: generation, currentGeneration: planningPageRequestGeneration
    ) && page == targetPage && projectContextGeneration == contextGeneration
  }

  nonisolated static func projectPlanningScopeMatches(
    requestedProjectId: String?, currentProjectId: String?,
    requestedRepoId: String?, currentRepoId: String?
  ) -> Bool {
    currentProjectId == requestedProjectId && currentRepoId == requestedRepoId
  }

  func projectPlanningPageRequestIsCurrent(
    _ generation: Int, projectId targetProjectId: String?, repoId targetRepoId: String?,
    page targetPage: NativePage, contextGeneration: Int
  ) -> Bool {
    generation == planningPageRequestGeneration
      && Self.projectPlanningScopeMatches(
        requestedProjectId: targetProjectId, currentProjectId: selectedProjectId,
        requestedRepoId: targetRepoId, currentRepoId: projectRepositoryId ?? repoId
      )
      && page == targetPage
      && projectContextGeneration == contextGeneration
  }

  func loadPage() async {
    if page == .schedule {
      await loadSchedulePage()
      return
    }
    if page == .plugins {
      await loadPluginsPage()
      return
    }
    if page == .knowledge {
      await searchKnowledge()
      return
    }
    if page == .settings {
      await loadSettingsPage()
      return
    }
    guard [.requirement, .plan].contains(page) else { return }
    let targetProjectId = selectedProjectId
    let targetRepoId = projectRepositoryId ?? repoId
    guard targetProjectId != nil || targetRepoId != nil else {
      records = []
      selectedRecord = nil
      recordDetail = nil
      error = L10n.t("workspace.autopilot.selectProjectFirst")
      return
    }
    let targetPage = page
    let contextGeneration = projectContextGeneration
    let requestGeneration = beginPlanningPageRefresh()
    do {
      let planning: [ForgeRecord]
      if targetPage == .plan {
        planning = try await readPlanRecordsOnly(
          projectId: targetProjectId, repoId: targetRepoId
        )
      } else {
        planning = try await readPlanningRecords(
          projectId: targetProjectId, repoId: targetRepoId
        )
      }
      guard
        projectPlanningPageRequestIsCurrent(
          requestGeneration, projectId: targetProjectId, repoId: targetRepoId,
          page: targetPage, contextGeneration: contextGeneration
        )
      else { return }
      records = planning
      planningAutopilotStatuses = [:]
      planningAutopilotStatusError = nil
      detail = ""
      selectedRecord = nil
      recordDetail = nil
      error = nil
    } catch {
      guard
        projectPlanningPageRequestIsCurrent(
          requestGeneration, projectId: targetProjectId, repoId: targetRepoId,
          page: targetPage, contextGeneration: contextGeneration
        )
      else { return }
      self.error = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
    }
  }
  nonisolated static func planningRecords(
    requirementRows: [[String: Any]],
    planRows: [[String: Any]]
  ) -> [ForgeRecord] {
    struct PlanNode {
      let id: String
      let title: String
      let requirementId: String?
      let parentPlanId: String?
      let requirementBasisSpecRevision: Int?
    }
    let plans = planRows.compactMap { row -> PlanNode? in
      guard let id = row["planId"] as? String else { return nil }
      return PlanNode(
        id: id,
        title: row["goal"] as? String ?? row["objective"] as? String ?? id,
        requirementId: row["requirementId"] as? String,
        parentPlanId: row["parentPlanId"] as? String,
        requirementBasisSpecRevision: row["requirementBasisSpecRevision"] as? Int
      )
    }
    var result: [ForgeRecord] = []
    result.reserveCapacity(requirementRows.count + plans.count)
    var emitted = Set<String>()
    emitted.reserveCapacity(plans.count)

    func appendPlanTree(_ owned: [PlanNode], baseDepth: Int) {
      guard !owned.isEmpty else { return }
      let ids = Set(owned.map(\.id))
      var roots: [PlanNode] = []
      var childrenByParent: [String: [PlanNode]] = [:]
      for node in owned {
        if let parent = node.parentPlanId, ids.contains(parent) {
          childrenByParent[parent, default: []].append(node)
        } else {
          roots.append(node)
        }
      }
      func appendChildren(_ nodes: [PlanNode], depth: Int) {
        for node in nodes where !emitted.contains(node.id) {
          emitted.insert(node.id)
          result.append(
            ForgeRecord(
              recordId: node.id, title: node.title, state: "Plan", kind: .plan, depth: depth,
              requirementId: node.requirementId, parentPlanId: node.parentPlanId,
              requirementBasisSpecRevision: node.requirementBasisSpecRevision
            ))
          if let children = childrenByParent[node.id] {
            appendChildren(children, depth: depth + 1)
          }
        }
      }
      appendChildren(roots, depth: baseDepth)
      // A malformed/cyclic legacy relation must remain visible instead of disappearing.
      for node in owned where !emitted.contains(node.id) {
        emitted.insert(node.id)
        result.append(
          ForgeRecord(
            recordId: node.id, title: node.title, state: "Plan", kind: .plan, depth: baseDepth,
            requirementId: node.requirementId, parentPlanId: node.parentPlanId,
            requirementBasisSpecRevision: node.requirementBasisSpecRevision
          ))
      }
    }

    let requirementIds = Set(requirementRows.compactMap { $0["requirementId"] as? String })
    var plansByRequirementId: [String: [PlanNode]] = [:]
    var orphanPlans: [PlanNode] = []
    for plan in plans {
      if let requirementId = plan.requirementId, requirementIds.contains(requirementId) {
        plansByRequirementId[requirementId, default: []].append(plan)
      } else {
        orphanPlans.append(plan)
      }
    }
    for row in requirementRows {
      guard let requirementId = row["requirementId"] as? String else { continue }
      result.append(
        ForgeRecord(
          recordId: requirementId,
          title: row["title"] as? String ?? row["outcomeStatement"] as? String ?? requirementId,
          state: row["state"] as? String ?? "open",
          kind: .requirement, depth: 0, requirementId: requirementId, parentPlanId: nil,
          taskStatus: row["status"] as? String,
          priority: row["priority"] as? String,
          origin: row["origin"] as? String,
          triageStage: row["triageStage"] as? String,
          journeyTag: row["journeyTag"] as? String,
          verificationState: row["verificationState"] as? String,
          deferredUntil: row["deferredUntil"] as? String,
          deferReason: row["deferReason"] as? String,
          assignee: row["assignee"] as? String,
          projectId: row["projectId"] as? String,
          repositoryId: row["repoId"] as? String ?? row["repositoryId"] as? String,
          parentRequirementId: row["parentRequirementId"] as? String,
          progressSummary: row["progressSummary"] as? String ?? row["outcomeStatement"] as? String,
          observedUpdatedAt: row["updatedAt"] as? String,
          specRevision: row["specRevision"] as? Int,
          reconcileRequired: row["reconcileRequired"] as? Bool ?? false,
          reconcileSourceRequirementId: row["reconcileSourceRequirementId"] as? String,
          reconcileSourceSpecRevision: row["reconcileSourceSpecRevision"] as? Int
        ))
      if let owned = plansByRequirementId[requirementId] {
        appendPlanTree(owned, baseDepth: 1)
      }
    }
    appendPlanTree(orphanPlans, baseDepth: 0)
    return result
  }

  func loadRaw(_ operation: String, _ args: [String: Any]) async {
    do {
      let result = try await ForgeBridge.request(operation, args)
      detail = Self.prettyJSON(result)
      error = nil
    } catch { self.error = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message }
  }

  var effectiveActiveProjectName: String? {
    guard repoId != nil else { return nil }
    return project.map { ForgeProjectMetadataStore.shared.effectiveName(for: $0) }
      ?? semanticProject?.displayName
  }

  func switchToAssistantMainThread() {
    if let existing = threads.first(where: { $0.repoId == nil && $0.hasMessages })
      ?? threads.first(where: { $0.repoId == nil && $0.id != selectedThreadId })
    {
      selectThread(existing.id)
      return
    }
    repoId = nil
    checkoutId = nil
    checkoutRoot = nil
    checkoutBranch = nil
    selectedProjectId = nil
    if thread?.hasMessages == true {
      newThread()
    } else if let idx = threads.firstIndex(where: { $0.id == selectedThreadId }) {
      threads[idx].repoId = nil
      threads[idx].checkoutId = nil
      threads[idx].projectId = nil
      persist()
    }
  }

  func removeProjectFromList(_ targetRepoId: String) {
    projects.removeAll { $0.repoId == targetRepoId }
    if repoId == targetRepoId {
      repoId = nil
      selectedProjectId = nil
    }
  }
}
