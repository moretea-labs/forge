import Foundation

extension NativeWorkspace {
  nonisolated static func parseConfigSchema(_ raw: Any?) -> [WorkflowConfigFieldSpec] {
    WorkflowGovernanceStore.parseConfigSchema(raw)
  }

  nonisolated static func parseBindingsContract(_ raw: Any?) -> [WorkflowBindingSpec] {
    WorkflowGovernanceStore.parseBindingsContract(raw)
  }

  nonisolated static func parseConfigUiJSON(_ raw: Any?) -> String? {
    WorkflowGovernanceStore.parseConfigUiJSON(raw)
  }

  nonisolated static func parseConfigState(_ raw: Any?) -> WorkflowConfigState? {
    WorkflowGovernanceStore.parseConfigState(raw)
  }

  nonisolated static func workflowCatalogItems(_ raw: [String: Any]) -> [WorkflowCatalogItem] {
    WorkflowGovernanceStore.workflowCatalogItems(raw)
  }

  nonisolated static func eventAutomationRules(_ raw: [String: Any]) -> [EventAutomationRuleItem] {
    WorkflowGovernanceStore.eventAutomationRules(raw)
  }

  nonisolated static func mergeWorkflowCatalogs(
    controller: [WorkflowCatalogItem],
    project: [WorkflowCatalogItem]
  ) -> [WorkflowCatalogItem] {
    WorkflowGovernanceStore.mergeWorkflowCatalogs(controller: controller, project: project)
  }

  @MainActor
  func loadWorkflowGovernance() async {
    await governanceStore.loadWorkflowGovernance(projectId: project?.id)
  }

  @MainActor
  func setWorkflowLifecycle(workflowId: String, action: String, expectedRevision: Int? = nil) async
  {
    await governanceStore.setWorkflowLifecycle(
      workflowId: workflowId,
      action: action,
      expectedRevision: expectedRevision,
      projectId: project?.id
    )
  }

  @MainActor
  func uninstallWorkflow(workflowId: String, expectedRevision: Int? = nil) async -> Bool {
    await governanceStore.uninstallWorkflow(
      workflowId: workflowId,
      expectedRevision: expectedRevision,
      projectId: project?.id
    )
  }

  @MainActor
  @discardableResult
  func installWorkflowPackage(bundle: [String: Any]) async -> Bool {
    await governanceStore.installWorkflowPackage(bundle: bundle, projectId: project?.id)
  }

  @MainActor
  @discardableResult
  func updateWorkflowPackage(
    workflowId: String,
    bundle: [String: Any],
    expectedRevision: Int? = nil
  ) async -> Bool {
    await governanceStore.updateWorkflowPackage(
      workflowId: workflowId,
      bundle: bundle,
      expectedRevision: expectedRevision,
      projectId: project?.id
    )
  }

  @MainActor
  func exportWorkflowPackage(
    workflowId: String,
    metadata: [String: Any]? = nil
  ) async -> Result<String, Error> {
    await governanceStore.exportWorkflowPackage(workflowId: workflowId, metadata: metadata)
  }

  @MainActor
  @discardableResult
  func syncFirstPartyWorkflows(
    reinstallUninstalled: Bool = false
  ) async -> WorkflowFirstPartySyncResult {
    await governanceStore.syncFirstPartyWorkflows(
      projectId: project?.id,
      reinstallUninstalled: reinstallUninstalled
    )
  }

  @MainActor
  func readWorkflowConfig(workflowId: String) async -> WorkflowConfigDetail? {
    await governanceStore.readWorkflowConfig(workflowId: workflowId)
  }

  @MainActor
  func executeWorkflow(
    _ workflow: WorkflowCatalogItem,
    inputs: [String: Any]
  ) async -> WorkflowExecutionOutcome {
    await governanceStore.executeWorkflow(workflow, inputs: inputs)
  }

  @MainActor
  func reconcileWorkflow(
    _ workflow: WorkflowCatalogItem,
    runId: String
  ) async -> WorkflowExecutionOutcome {
    await governanceStore.reconcileWorkflow(workflow, runId: runId)
  }

  /// Shared navigation handler for opening a launched Bot or Workflow run from
  /// WorkflowsWorkspaceView, WorkflowRunSheet, or SettingsBotSection.
  @MainActor
  func openLaunchedBotRun(botId: String?, runId: String) {
    let cleanRunId = runId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanRunId.isEmpty else { return }
    if let botId, bots.contains(where: { $0.id == botId }) {
      selectBot(botId)
    }
    let resolvedBotId = botId ?? activeBot.id
    registerLaunchedBotRun(
      RuntimeBotRunSummary(
        runId: cleanRunId,
        botId: resolvedBotId,
        repoId: repoId,
        status: "active",
        activePhaseId: nil,
        activeRequirementId: nil,
        totalTurns: 0,
        updatedAt: ForgeISO8601.nowString(),
        summary: nil
      )
    )
    Task { @MainActor in
      await refreshStandaloneBotRuns()
    }
    ForgeWindowRouter.shared.navigate(to: .bot)
    ForgeWindowRouter.shared.openActivityPanel(itemId: cleanRunId)
  }

  /// Captures a successful workflow run outcome directly into Cognitive memory.
  @MainActor
  func recordWorkflowOutcomeToMemory(
    workflow: WorkflowCatalogItem,
    runId: String?,
    summary: String,
    inputsSummary: String? = nil
  ) async -> Bool {
    var parts: [String] = [
      "Workflow \(workflow.displayTitle) (`\(workflow.workflowId)`): \(summary)"
    ]
    if let runId, !runId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      parts.append("Run ID: `\(runId)`")
    }
    if let inputsSummary, !inputsSummary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      parts.append("Inputs: \(inputsSummary)")
    }
    let hasBoundProject = (repoId?.isEmpty == false) && (checkoutId?.isEmpty == false)
    var args: [String: Any] = [
      "requestId": "ui-workflow-outcome-\(UUID().uuidString.lowercased())",
      "scope": hasBoundProject ? "project" : "workspace",
      "summary": parts.joined(separator: "\n"),
      "concept": "workflow.\(workflow.workflowId)",
    ]
    if let repoId, !repoId.isEmpty {
      args["repoId"] = repoId
      if let checkoutId, !checkoutId.isEmpty {
        args["checkoutId"] = checkoutId
      }
    }
    do {
      _ = try await ForgeBridge.request("record_user_knowledge", args)
      return true
    } catch {
      return false
    }
  }

  @MainActor
  func saveWorkflowConfig(workflowId: String, values: [String: Any]?, bindings: [String: String]?)
    async -> Bool
  {
    await governanceStore.saveWorkflowConfig(
      workflowId: workflowId,
      values: values,
      bindings: bindings,
      projectId: project?.id
    )
  }
}
