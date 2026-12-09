import Foundation

struct WorkflowCatalogItem: Identifiable, Equatable {
  let workflowId: String
  let version: String
  let engine: String
  let title: String?
  let description: String?
  let scopeKind: String
  let scopeProjectId: String?
  let status: String
  let capabilityDependencies: [String]
  let childWorkflowDependencies: [String]
  let missingCapabilityBindings: [String]
  let missingChildWorkflows: [String]
  let revision: Int?

  var id: String { workflowId }

  var displayTitle: String {
    if let title, !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      return title
    }
    return workflowId
  }

  var isActive: Bool {
    status.lowercased() == "active"
  }

  var hasMissingDependencies: Bool {
    !missingCapabilityBindings.isEmpty || !missingChildWorkflows.isEmpty
  }

  var scopeLabel: String {
    if scopeKind == "project", let scopeProjectId, !scopeProjectId.isEmpty {
      return "项目 · \(scopeProjectId)"
    }
    return "全局 Controller"
  }
}

struct EventAutomationRuleItem: Identifiable, Equatable {
  let id: String
  let name: String
  let eventType: String
  let enabled: Bool
  let targetSummary: String?
}

struct WorkflowExecutionPolicyItem: Identifiable, Equatable {
  let workflowId: String
  let allowAutoLogin: Bool
  let requireApprovalBeforeExternalWrite: Bool
  let notes: String?
  let updatedAtMs: Int64?

  var id: String { workflowId }
}

extension NativeWorkspace {
  nonisolated static func workflowCatalogItems(_ raw: [String: Any]) -> [WorkflowCatalogItem] {
    let entries = (raw["workflows"] as? [[String: Any]]) ?? []
    return entries.compactMap { entry in
      let descriptor = (entry["descriptor"] as? [String: Any]) ?? [:]
      guard let workflowId = (descriptor["workflowId"] as? String ?? entry["workflowId"] as? String)?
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
      let capabilityDependencies = (descriptor["capabilityDependencies"] as? [String]) ?? []
      let childWorkflowDependencies = (descriptor["childWorkflowDependencies"] as? [String]) ?? []
      let missingCapabilityBindings = (entry["missingCapabilityBindings"] as? [String]) ?? []
      let missingChildWorkflows = (entry["missingChildWorkflows"] as? [String]) ?? []
      let revision = (entry["revision"] as? NSNumber)?.intValue
      return WorkflowCatalogItem(
        workflowId: workflowId,
        version: version,
        engine: engine,
        title: title,
        description: description,
        scopeKind: scopeKind,
        scopeProjectId: scopeProjectId,
        status: status,
        capabilityDependencies: capabilityDependencies,
        childWorkflowDependencies: childWorkflowDependencies,
        missingCapabilityBindings: missingCapabilityBindings,
        missingChildWorkflows: missingChildWorkflows,
        revision: revision
      )
    }
  }

  nonisolated static func eventAutomationRules(_ raw: [String: Any]) -> [EventAutomationRuleItem] {
    let entries = (raw["rules"] as? [[String: Any]]) ?? []
    return entries.enumerated().map { idx, entry in
      let id = (entry["ruleId"] as? String)
        ?? (entry["id"] as? String)
        ?? "rule-\(idx)"
      let name = (entry["name"] as? String)
        ?? (entry["title"] as? String)
        ?? id
      let eventType = (entry["eventType"] as? String)
        ?? (entry["trigger"] as? String)
        ?? "event"
      let enabled = (entry["enabled"] as? Bool)
        ?? ((entry["status"] as? String)?.lowercased() != "disabled")
      let targetSummary = (entry["targetWorkflowId"] as? String)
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

  nonisolated static func workflowExecutionPolicies(_ raw: [String: Any]) -> [WorkflowExecutionPolicyItem] {
    let entries = (raw["policies"] as? [[String: Any]]) ?? []
    return entries.compactMap { entry in
      guard let workflowId = (entry["workflowId"] as? String)?
        .trimmingCharacters(in: .whitespacesAndNewlines),
        !workflowId.isEmpty
      else {
        return nil
      }
      let allowAutoLogin = (entry["allowAutoLogin"] as? Bool) ?? false
      let requireApprovalBeforeExternalWrite =
        (entry["requireApprovalBeforeExternalWrite"] as? Bool) ?? true
      let notes = entry["notes"] as? String
      let updatedAtMs = (entry["updatedAtMs"] as? NSNumber)?.int64Value
      return WorkflowExecutionPolicyItem(
        workflowId: workflowId,
        allowAutoLogin: allowAutoLogin,
        requireApprovalBeforeExternalWrite: requireApprovalBeforeExternalWrite,
        notes: notes,
        updatedAtMs: updatedAtMs
      )
    }
  }

  @MainActor
  func workflowPolicy(for workflowId: String) -> WorkflowExecutionPolicyItem {
    if let existing = workflowPolicies.first(where: { $0.workflowId == workflowId }) {
      return existing
    }
    return WorkflowExecutionPolicyItem(
      workflowId: workflowId,
      allowAutoLogin: false,
      requireApprovalBeforeExternalWrite: true,
      notes: nil,
      updatedAtMs: nil
    )
  }

  @MainActor
  func loadWorkflowGovernance() async {
    workflowGovernanceLoading = true
    defer { workflowGovernanceLoading = false }
    var errors: [String] = []
    let projectId = project?.id

    // 1. Load persisted local policies (always available even when runtime is offline)
    do {
      let dict = try await ForgeBridge.request("read_workflow_policies", [:])
      workflowPolicies = Self.workflowExecutionPolicies(dict)
    } catch {
      errors.append("策略读取失败：\(error.localizedDescription)")
    }

    // 2. Load live registered workflow catalog from Forge runtime
    do {
      var args: [String: Any] = [:]
      if let projectId, !projectId.isEmpty {
        args["projectId"] = projectId
      }
      let dict = try await ForgeBridge.request("read_workflow_catalog", args)
      workflowCatalog = Self.workflowCatalogItems(dict)
    } catch {
      errors.append("Workflow 目录暂不可用：\(error.localizedDescription)")
    }

    // 3. Load live event automation rules from Forge runtime
    do {
      let dict = try await ForgeBridge.request("read_event_rules", ["limit": 50])
      eventRules = Self.eventAutomationRules(dict)
    } catch {
      // Event rules are optional in some runtime builds; keep catalog error primary
      if errors.isEmpty {
        errors.append("事件规则暂不可用：\(error.localizedDescription)")
      }
    }

    workflowGovernanceError = errors.isEmpty ? nil : errors.joined(separator: " · ")
  }

  @MainActor
  func setWorkflowLifecycle(
    workflowId: String,
    action: String,
    expectedRevision: Int? = nil
  ) async {
    workflowGovernanceLoading = true
    defer { workflowGovernanceLoading = false }
    var args: [String: Any] = [
      "workflowId": workflowId,
      "action": action,
    ]
    if let projectId = project?.id, !projectId.isEmpty {
      args["projectId"] = projectId
    }
    if let expectedRevision {
      args["expectedRevision"] = expectedRevision
    }
    do {
      _ = try await ForgeBridge.request("set_workflow_lifecycle", args)
      workflowGovernanceError = nil
      await loadWorkflowGovernance()
    } catch {
      workflowGovernanceError = "切换 Workflow 状态失败：\(error.localizedDescription)"
    }
  }

  @MainActor
  func saveWorkflowPolicy(
    workflowId: String,
    allowAutoLogin: Bool,
    requireApprovalBeforeExternalWrite: Bool,
    notes: String? = nil
  ) async {
    workflowGovernanceLoading = true
    defer { workflowGovernanceLoading = false }
    var args: [String: Any] = [
      "workflowId": workflowId,
      "allowAutoLogin": allowAutoLogin,
      "requireApprovalBeforeExternalWrite": requireApprovalBeforeExternalWrite,
    ]
    if let notes, !notes.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      args["notes"] = notes
    }
    do {
      let dict = try await ForgeBridge.request("save_workflow_policy", args)
      workflowPolicies = Self.workflowExecutionPolicies(dict)
      workflowGovernanceError = nil
    } catch {
      workflowGovernanceError = "保存 Workflow 授权策略失败：\(error.localizedDescription)"
    }
  }
}
