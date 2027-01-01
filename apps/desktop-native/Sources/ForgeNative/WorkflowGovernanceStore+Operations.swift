import Foundation

@MainActor
extension WorkflowGovernanceStore {
  nonisolated static func parseConfigSchema(_ raw: Any?) -> [WorkflowConfigFieldSpec] {
    guard let dict = raw as? [String: Any] else { return [] }
    return dict.keys.sorted().compactMap { key in
      guard let spec = dict[key] as? [String: Any] else { return nil }
      let type = (spec["type"] as? String) ?? "string"
      let title = (spec["title"] as? String) ?? key
      let description = spec["description"] as? String
      let required = (spec["required"] as? Bool) ?? false
      let defaultValue = spec["default"].map { WorkflowConfigValue.fromAny($0) }
      let enumOptions = (spec["enum"] as? [Any])?.map { String(describing: $0) } ?? []
      let secret = (spec["secret"] as? Bool) ?? false
      return WorkflowConfigFieldSpec(
        key: key,
        type: type,
        title: title,
        description: description,
        required: required,
        defaultValue: defaultValue,
        enumOptions: enumOptions,
        secret: secret
      )
    }
  }

  nonisolated static func parseBindingsContract(_ raw: Any?) -> [WorkflowBindingSpec] {
    guard let dict = raw as? [String: Any] else { return [] }
    return dict.keys.sorted().compactMap { key in
      guard let spec = dict[key] as? [String: Any] else { return nil }
      let kind = (spec["kind"] as? String) ?? "capability"
      let title = (spec["title"] as? String) ?? key
      let description = spec["description"] as? String
      let required = (spec["required"] as? Bool) ?? false
      let capability = spec["capability"] as? String
      let scopes = (spec["scopes"] as? [String]) ?? []
      return WorkflowBindingSpec(
        key: key,
        kind: kind,
        title: title,
        description: description,
        required: required,
        capability: capability,
        scopes: scopes
      )
    }
  }

  nonisolated static func parseConfigUiJSON(_ raw: Any?) -> String? {
    guard let raw, !(raw is NSNull) else { return nil }
    if let str = raw as? String {
      return str.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : str
    }
    guard JSONSerialization.isValidJSONObject(raw),
      let data = try? JSONSerialization.data(withJSONObject: raw, options: [.sortedKeys]),
      let str = String(data: data, encoding: .utf8)
    else {
      return nil
    }
    return str
  }

  nonisolated static func parseConfigState(_ raw: Any?) -> WorkflowConfigState? {
    guard let dict = raw as? [String: Any] else { return nil }
    let rawValues = (dict["values"] as? [String: Any]) ?? [:]
    var values: [String: WorkflowConfigValue] = [:]
    for (k, v) in rawValues {
      values[k] = WorkflowConfigValue.fromAny(v)
    }
    let rawBindings = (dict["bindings"] as? [String: Any]) ?? [:]
    var bindings: [String: String] = [:]
    for (k, v) in rawBindings {
      bindings[k] = String(describing: v)
    }
    let updatedAt = dict["updatedAt"] as? String
    return WorkflowConfigState(values: values, bindings: bindings, updatedAt: updatedAt)
  }

  nonisolated static func workflowCatalogItems(_ raw: [String: Any]) -> [WorkflowCatalogItem] {
    let entries = (raw["workflows"] as? [[String: Any]]) ?? []
    return entries.compactMap { entry -> WorkflowCatalogItem? in
      let descriptor = (entry["descriptor"] as? [String: Any]) ?? [:]
      guard
        let workflowId = (descriptor["workflowId"] as? String ?? entry["workflowId"] as? String)?
          .trimmingCharacters(in: .whitespacesAndNewlines),
        !workflowId.isEmpty
      else {
        return nil
      }
      let version = (descriptor["version"] as? String) ?? "1.0"
      let engine = (descriptor["engine"] as? String) ?? "forge"
      let title = descriptor["title"] as? String
      let description = descriptor["description"] as? String
      let scope = (entry["scope"] as? [String: Any]) ?? [:]
      let scopeKind = (scope["kind"] as? String) ?? "controller"
      let scopeProjectId = scope["projectId"] as? String
      let status = (entry["status"] as? String) ?? "inactive"
      let packageStatus = entry["packageStatus"] as? String
      let packageMeta = (entry["package"] as? [String: Any]) ?? [:]
      let tags = (packageMeta["tags"] as? [String]) ?? []
      let publisher = packageMeta["publisher"] as? [String: Any]
      let publisherKind = publisher?["kind"] as? String
      let risk = packageMeta["risk"] as? [String: Any]
      let riskLevel = risk?["level"] as? String
      let requiresApproval = (risk?["requiresApproval"] as? Bool) ?? false
      let capabilityDependencies = (descriptor["capabilityDependencies"] as? [String]) ?? []
      let childWorkflowDependencies = (descriptor["childWorkflowDependencies"] as? [String]) ?? []
      let missingCapabilityBindings = (entry["missingCapabilityBindings"] as? [String]) ?? []
      let missingChildWorkflows = (entry["missingChildWorkflows"] as? [String]) ?? []
      let revision = (entry["revision"] as? NSNumber).flatMap {
        CFGetTypeID($0) == CFBooleanGetTypeID() ? nil : $0.intValue
      }
      let inputContract = parseConfigSchema(descriptor["inputContract"])
      let configSchema = parseConfigSchema(descriptor["configSchema"])
      let configUiJSON = parseConfigUiJSON(descriptor["configUi"])
      let bindingsContract = parseBindingsContract(descriptor["bindings"])
      let permissions = (descriptor["permissions"] as? [String]) ?? []
      let config = parseConfigState(entry["config"])
      let graph = NativeWorkspace.parseGraphSpec(entry["graph"])
      let origin = WorkflowPromotionDraft.parseOriginLineage(
        entry: entry,
        descriptor: descriptor,
        packageMeta: packageMeta,
        tags: tags
      )
      return WorkflowCatalogItem(
        workflowId: workflowId, version: version, engine: engine, title: title,
        description: description, scopeKind: scopeKind, scopeProjectId: scopeProjectId,
        status: status, packageStatus: packageStatus, tags: tags, publisherKind: publisherKind,
        riskLevel: riskLevel, requiresApproval: requiresApproval,
        capabilityDependencies: capabilityDependencies,
        childWorkflowDependencies: childWorkflowDependencies,
        missingCapabilityBindings: missingCapabilityBindings,
        missingChildWorkflows: missingChildWorkflows, revision: revision,
        inputContract: inputContract, configSchema: configSchema, configUiJSON: configUiJSON,
        bindingsContract: bindingsContract, permissions: permissions, config: config, graph: graph,
        originMemoryId: origin.memoryId, originRunId: origin.runId
      )
    }
  }

  nonisolated static func eventAutomationRules(_ raw: [String: Any]) -> [EventAutomationRuleItem] {
    let entries = (raw["rules"] as? [[String: Any]]) ?? []
    return entries.enumerated().map { idx, entry in
      let id =
        (entry["ruleId"] as? String)
        ?? (entry["id"] as? String)
        ?? "rule-\(idx)"
      let name =
        (entry["name"] as? String)
        ?? (entry["title"] as? String)
        ?? id
      let eventType =
        (entry["eventType"] as? String)
        ?? (entry["trigger"] as? String)
        ?? "event"
      let enabled =
        (entry["enabled"] as? Bool)
        ?? ((entry["status"] as? String)?.lowercased() != "disabled")
      let targetSummary =
        (entry["targetWorkflowId"] as? String)
        ?? (entry["action"] as? String)
        ?? (entry["description"] as? String)
      return EventAutomationRuleItem(
        id: id,
        name: name,
        eventType: eventType,
        enabled: enabled,
        targetSummary: targetSummary
      )
    }
  }

  nonisolated static func mergeWorkflowCatalogs(
    controller: [WorkflowCatalogItem],
    project: [WorkflowCatalogItem]
  ) -> [WorkflowCatalogItem] {
    var byId: [String: WorkflowCatalogItem] = [:]
    var order: [String] = []
    for item in controller + project {
      if byId[item.workflowId] == nil { order.append(item.workflowId) }
      byId[item.workflowId] = item
    }
    return order.compactMap { byId[$0] }
  }

  nonisolated static func localizedOperationNotice(
    _ error: Error,
    templateKey: String,
    language: ForgeAppLanguage = L10n.currentLanguage
  ) -> ForgeBridgeErrorLocalizer.LocalizedNotice {
    let raw = error.localizedDescription.trimmingCharacters(in: .whitespacesAndNewlines)
    let inner = ForgeBridgeErrorLocalizer.contextualNotice(
      raw,
      fallbackKey: "bridge.error.generic",
      language: language
    )
    return ForgeBridgeErrorLocalizer.LocalizedNotice(
      message: L10n.t(templateKey, language: language, inner.message),
      diagnosticDetail: inner.diagnosticDetail ?? (raw.isEmpty ? nil : raw)
    )
  }

  nonisolated static func localizedOperationError(
    _ error: Error,
    templateKey: String,
    language: ForgeAppLanguage = L10n.currentLanguage
  ) -> String {
    localizedOperationNotice(error, templateKey: templateKey, language: language).message
  }

  private func scopeProjectIdForWorkflow(_ workflowId: String) -> String? {
    if let item = workflowCatalog.first(where: { $0.workflowId == workflowId }) {
      return item.scopeKind == "project" ? item.scopeProjectId : nil
    }
    return nil
  }

  func loadWorkflowGovernance(projectId: String?) async {
    requestGeneration &+= 1
    let generation = requestGeneration
    loading = true
    defer {
      if requestGeneration == generation {
        loading = false
      }
    }
    async let controllerResult: Result<[String: Any], Error> = {
      do { return .success(try await ForgeBridge.request("read_workflow_catalog", [:])) } catch {
        return .failure(error)
      }
    }()
    async let projectResult: [String: Any]? = {
      guard let projectId, !projectId.isEmpty else { return nil }
      return try? await ForgeBridge.request("read_workflow_catalog", ["projectId": projectId])
    }()
    async let rulesResult: Result<[String: Any], Error> = {
      do { return .success(try await ForgeBridge.request("read_event_rules", ["limit": 50])) } catch
      { return .failure(error) }
    }()
    let (controllerOutcome, projDict, rulesOutcome) = await (
      controllerResult, projectResult, rulesResult
    )
    guard requestGeneration == generation else { return }

    var errors: [String] = []
    var diagnostics: [String] = []
    switch controllerOutcome {
    case .success(let controllerDict):
      let controllerItems = Self.workflowCatalogItems(controllerDict)
      let projectItems = projDict.map(Self.workflowCatalogItems) ?? []
      workflowCatalog = Self.mergeWorkflowCatalogs(
        controller: controllerItems, project: projectItems)
    case .failure(let error):
      let notice = Self.localizedOperationNotice(
        error, templateKey: "workflow.governance.catalogUnavailable")
      errors.append(notice.message)
      if let diag = notice.diagnosticDetail, !diag.isEmpty { diagnostics.append(diag) }
    }

    switch rulesOutcome {
    case .success(let dict):
      eventRules = Self.eventAutomationRules(dict)
    case .failure(let error):
      if errors.isEmpty {
        let notice = Self.localizedOperationNotice(
          error, templateKey: "workflow.governance.eventRulesUnavailable")
        errors.append(notice.message)
        if let diag = notice.diagnosticDetail, !diag.isEmpty { diagnostics.append(diag) }
      }
    }

    error = errors.isEmpty ? nil : errors.joined(separator: " · ")
    errorDiagnostic = diagnostics.isEmpty ? nil : diagnostics.joined(separator: "\n")
  }

  func setWorkflowLifecycle(
    workflowId: String,
    action: String,
    expectedRevision: Int? = nil,
    projectId: String?
  ) async {
    loading = true
    defer { loading = false }
    var args: [String: Any] = ["workflowId": workflowId, "action": action]
    if let scopePid = scopeProjectIdForWorkflow(workflowId), !scopePid.isEmpty {
      args["projectId"] = scopePid
    }
    if let expectedRevision { args["expectedRevision"] = expectedRevision }
    do {
      _ = try await ForgeBridge.request("set_workflow_lifecycle", args)
      error = nil
      errorDiagnostic = nil
      await loadWorkflowGovernance(projectId: projectId)
    } catch {
      let notice = Self.localizedOperationNotice(
        error, templateKey: "workflow.governance.toggleStatusFailed")
      self.error = notice.message
      self.errorDiagnostic = notice.diagnosticDetail
    }
  }

  func uninstallWorkflow(
    workflowId: String,
    expectedRevision: Int? = nil,
    projectId: String?
  ) async -> Bool {
    loading = true
    defer { loading = false }
    var args: [String: Any] = ["workflowId": workflowId]
    if let scopePid = scopeProjectIdForWorkflow(workflowId), !scopePid.isEmpty {
      args["projectId"] = scopePid
    }
    if let expectedRevision { args["expectedRevision"] = expectedRevision }
    do {
      _ = try await ForgeBridge.request("uninstall_workflow", args)
      error = nil
      errorDiagnostic = nil
      await loadWorkflowGovernance(projectId: projectId)
      return true
    } catch {
      let notice = Self.localizedOperationNotice(
        error, templateKey: "workflow.governance.uninstallFailed")
      self.error = notice.message
      self.errorDiagnostic = notice.diagnosticDetail
      return false
    }
  }

  @discardableResult
  func installWorkflowPackage(bundle: [String: Any], projectId: String?) async -> Bool {
    loading = true
    defer { loading = false }
    // `workflow.control.install_package` is controller-scoped; passing `projectId` triggers
    // `WORKFLOW_CAPABILITY_PROJECT_INSTALL_REQUIRES_PROJECT_CONTENT_AUTHORITY` whenever a project
    // is open. Use `projectId` only to refresh the combined catalog afterward.
    let args: [String: Any] = ["bundle": bundle]
    do {
      _ = try await ForgeBridge.request("install_workflow_package", args)
      error = nil
      errorDiagnostic = nil
      await loadWorkflowGovernance(projectId: projectId)
      return true
    } catch {
      let notice = Self.localizedOperationNotice(
        error, templateKey: "workflow.governance.installPackageFailed")
      self.error = notice.message
      self.errorDiagnostic = notice.diagnosticDetail
      return false
    }
  }

  @discardableResult
  func updateWorkflowPackage(
    workflowId: String,
    bundle: [String: Any],
    expectedRevision: Int? = nil,
    projectId: String?
  ) async -> Bool {
    loading = true
    defer { loading = false }
    // `workflow.control.update_package` is controller-scoped; never forward `projectId` here.
    var args: [String: Any] = [
      "workflowId": workflowId,
      "bundle": bundle,
    ]
    if let expectedRevision { args["expectedRevision"] = expectedRevision }
    do {
      _ = try await ForgeBridge.request("update_workflow_package", args)
      error = nil
      errorDiagnostic = nil
      await loadWorkflowGovernance(projectId: projectId)
      return true
    } catch {
      let notice = Self.localizedOperationNotice(
        error, templateKey: "workflow.governance.updatePackageFailed")
      self.error = notice.message
      self.errorDiagnostic = notice.diagnosticDetail
      return false
    }
  }

  func exportWorkflowPackage(
    workflowId: String,
    metadata: [String: Any]? = nil
  ) async -> Result<String, Error> {
    var args: [String: Any] = ["workflowId": workflowId]
    if let scopePid = scopeProjectIdForWorkflow(workflowId), !scopePid.isEmpty {
      args["projectId"] = scopePid
    }
    if let metadata, !metadata.isEmpty {
      args["metadata"] = metadata
    }
    do {
      let dict = try await ForgeBridge.request("export_workflow_package", args)
      let payload = (dict["bundle"] as? [String: Any]) ?? dict
      let data = try JSONSerialization.data(
        withJSONObject: payload, options: [.prettyPrinted, .sortedKeys])
      let text = String(data: data, encoding: .utf8) ?? "{}"
      error = nil
      errorDiagnostic = nil
      return .success(text)
    } catch {
      let notice = Self.localizedOperationNotice(
        error, templateKey: "workflow.governance.exportPackageFailed")
      self.error = notice.message
      self.errorDiagnostic = notice.diagnosticDetail
      return .failure(error)
    }
  }

  func readWorkflowConfig(workflowId: String) async -> WorkflowConfigDetail? {
    var args: [String: Any] = ["workflowId": workflowId]
    if let scopePid = scopeProjectIdForWorkflow(workflowId), !scopePid.isEmpty {
      args["projectId"] = scopePid
    }
    do {
      let dict = try await ForgeBridge.request("read_workflow_config", args)
      let config =
        Self.parseConfigState(dict["config"])
        ?? WorkflowConfigState(values: [:], bindings: [:], updatedAt: nil)
      error = nil
      errorDiagnostic = nil
      return WorkflowConfigDetail(
        workflowId: (dict["workflowId"] as? String) ?? workflowId,
        configSchema: Self.parseConfigSchema(dict["configSchema"]),
        configUiJSON: Self.parseConfigUiJSON(dict["configUi"]),
        bindingsContract: Self.parseBindingsContract(dict["bindingsContract"]),
        permissions: (dict["permissions"] as? [String]) ?? [],
        config: config
      )
    } catch {
      let notice = Self.localizedOperationNotice(
        error, templateKey: "workflow.governance.loadConfigFailed")
      self.error = notice.message
      self.errorDiagnostic = notice.diagnosticDetail
      return nil
    }
  }

  func executeWorkflow(
    _ workflow: WorkflowCatalogItem,
    inputs: [String: Any]
  ) async -> WorkflowExecutionOutcome {
    var args: [String: Any] = ["workflowId": workflow.workflowId]
    if workflow.scopeKind == "project", let pid = workflow.scopeProjectId, !pid.isEmpty {
      args["projectId"] = pid
    }
    if !inputs.isEmpty { args["inputs"] = inputs }
    do {
      let dict = try await ForgeBridge.request("execute_workflow", args)
      return WorkflowExecutionOutcome.parse(from: dict)
    } catch {
      return WorkflowExecutionOutcome(
        ok: false,
        summary: Self.localizedOperationError(error, templateKey: "workflow.governance.executionFailed")
      )
    }
  }

  func reconcileWorkflow(
    _ workflow: WorkflowCatalogItem,
    runId: String
  ) async -> WorkflowExecutionOutcome {
    var args: [String: Any] = [
      "workflowId": workflow.workflowId,
      "runId": runId,
    ]
    if workflow.scopeKind == "project", let pid = workflow.scopeProjectId, !pid.isEmpty {
      args["projectId"] = pid
    }
    do {
      let dict = try await ForgeBridge.request("reconcile_workflow", args)
      return WorkflowExecutionOutcome.parse(from: dict)
    } catch {
      return WorkflowExecutionOutcome(
        ok: false,
        summary: Self.localizedOperationError(error, templateKey: "workflow.governance.reconcileFailed"),
        runId: runId,
        status: "reconcile_required",
        requiresReconciliation: true
      )
    }
  }

  func saveWorkflowConfig(
    workflowId: String,
    values: [String: Any]?,
    bindings: [String: String]?,
    projectId: String?
  ) async -> Bool {
    loading = true
    defer { loading = false }
    var args: [String: Any] = ["workflowId": workflowId]
    if let values { args["values"] = values }
    if let bindings { args["bindings"] = bindings }
    if let scopePid = scopeProjectIdForWorkflow(workflowId), !scopePid.isEmpty {
      args["projectId"] = scopePid
    }
    do {
      _ = try await ForgeBridge.request("save_workflow_config", args)
      error = nil
      errorDiagnostic = nil
      await loadWorkflowGovernance(projectId: projectId)
      return true
    } catch {
      let notice = Self.localizedOperationNotice(
        error, templateKey: "workflow.governance.saveConfigFailed")
      self.error = notice.message
      self.errorDiagnostic = notice.diagnosticDetail
      return false
    }
  }

  func syncFirstPartyWorkflows(
    projectId: String?,
    reinstallUninstalled: Bool = false
  ) async -> WorkflowFirstPartySyncResult {
    loading = true
    defer { loading = false }
    var args: [String: Any] = [:]
    if reinstallUninstalled {
      args["reinstallUninstalled"] = true
    }
    do {
      let dict = try await ForgeBridge.request("sync_first_party_workflows", args)
      let parsed = WorkflowFirstPartySyncResult.parse(from: dict)
      error = nil
      errorDiagnostic = nil
      await loadWorkflowGovernance(projectId: projectId)
      return parsed
    } catch {
      let notice = Self.localizedOperationNotice(
        error, templateKey: "workflow.governance.syncFirstPartyFailed")
      self.error = notice.message
      self.errorDiagnostic = notice.diagnosticDetail
      return WorkflowFirstPartySyncResult(ok: false, installedWorkflowIds: [], errorMessage: notice.message)
    }
  }
}

struct WorkflowFirstPartySyncResult: Equatable, Sendable {
  let ok: Bool
  let installedWorkflowIds: [String]
  let errorMessage: String?

  var installedCount: Int { installedWorkflowIds.count }

  static func parse(from dict: [String: Any]) -> WorkflowFirstPartySyncResult {
    let data = dict["data"] as? [String: Any]
    let explicitOk = (dict["ok"] as? Bool) ?? (data?["ok"] as? Bool)
    let rawStatus = (dict["status"] as? String) ?? (data?["status"] as? String)
    let statusFailed = rawStatus?.lowercased() == "error" || rawStatus?.lowercased() == "failed"
    let installedRaw =
      (dict["installed"] as? [[String: Any]])
      ?? (data?["installed"] as? [[String: Any]])
      ?? []
    let ids = installedRaw.compactMap { entry -> String? in
      let id = (entry["workflowId"] as? String) ?? (entry["workflow_id"] as? String)
      let trimmed = id?.trimmingCharacters(in: .whitespacesAndNewlines)
      return (trimmed?.isEmpty == false) ? trimmed : nil
    }
    let errorMsg = (dict["error"] as? String) ?? (data?["error"] as? String)
    let isOk = (explicitOk ?? !statusFailed) && !statusFailed
    return WorkflowFirstPartySyncResult(ok: isOk, installedWorkflowIds: ids, errorMessage: isOk ? nil : errorMsg)
  }
}
