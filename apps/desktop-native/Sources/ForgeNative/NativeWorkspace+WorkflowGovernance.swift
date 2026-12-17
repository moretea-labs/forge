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
  func readWorkflowConfig(workflowId: String) async -> WorkflowConfigDetail? {
    await governanceStore.readWorkflowConfig(workflowId: workflowId)
  }

  @MainActor
  func executeWorkflow(
    _ workflow: WorkflowCatalogItem,
    inputs: [String: Any]
  ) async -> (ok: Bool, summary: String) {
    await governanceStore.executeWorkflow(workflow, inputs: inputs)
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
