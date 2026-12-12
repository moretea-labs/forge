import Foundation

enum WorkflowConfigValue: Equatable {
  case string(String)
  case number(Double)
  case bool(Bool)
  case json(String)

  var stringValue: String {
    switch self {
    case .string(let s): return s
    case .number(let n):
      if n.truncatingRemainder(dividingBy: 1) == 0 {
        return String(Int64(n))
      }
      return String(n)
    case .bool(let b): return b ? "true" : "false"
    case .json(let j): return j
    }
  }

  var boolValue: Bool {
    switch self {
    case .bool(let b): return b
    case .string(let s): return s.lowercased() == "true"
    case .number(let n): return n != 0
    case .json: return false
    }
  }

  func toAny(forType fieldType: String) -> Any? {
    switch fieldType {
    case "boolean":
      return boolValue
    case "number":
      switch self {
      case .number(let n): return n
      case .string(let s): return Double(s.trimmingCharacters(in: .whitespacesAndNewlines))
      case .bool(let b): return b ? 1.0 : 0.0
      case .json: return nil
      }
    case "json":
      let raw = stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !raw.isEmpty, let data = raw.data(using: .utf8),
        let obj = try? JSONSerialization.jsonObject(with: data)
      else { return nil }
      return obj
    default:
      return stringValue
    }
  }

  static func fromAny(_ raw: Any) -> WorkflowConfigValue {
    if let b = raw as? Bool {
      return .bool(b)
    }
    if let num = raw as? NSNumber {
      if CFGetTypeID(num) == CFBooleanGetTypeID() {
        return .bool(num.boolValue)
      }
      return .number(num.doubleValue)
    }
    if let s = raw as? String {
      return .string(s)
    }
    if JSONSerialization.isValidJSONObject(raw),
      let data = try? JSONSerialization.data(withJSONObject: raw, options: [.sortedKeys]),
      let jsonStr = String(data: data, encoding: .utf8)
    {
      return .json(jsonStr)
    }
    return .string(String(describing: raw))
  }
}

struct WorkflowConfigFieldSpec: Identifiable, Equatable {
  let key: String
  let type: String
  let title: String
  let description: String?
  let required: Bool
  let defaultValue: WorkflowConfigValue?
  let enumOptions: [String]
  let secret: Bool

  var id: String { key }
}

struct WorkflowBindingSpec: Identifiable, Equatable {
  let key: String
  let kind: String
  let title: String
  let description: String?
  let required: Bool
  let capability: String?
  let scopes: [String]

  var id: String { key }
}

struct WorkflowConfigState: Equatable {
  var values: [String: WorkflowConfigValue]
  var bindings: [String: String]
  let updatedAt: String?
}

struct WorkflowConfigDetail: Equatable {
  let workflowId: String
  let configSchema: [WorkflowConfigFieldSpec]
  let configUiJSON: String?
  let bindingsContract: [WorkflowBindingSpec]
  let permissions: [String]
  let config: WorkflowConfigState
}

struct WorkflowCatalogItem: Identifiable, Equatable {
  let workflowId: String
  let version: String
  let engine: String
  let title: String?
  let description: String?
  let scopeKind: String
  let scopeProjectId: String?
  let status: String
  let packageStatus: String?
  let tags: [String]
  let publisherKind: String?
  let riskLevel: String?
  let requiresApproval: Bool
  let capabilityDependencies: [String]
  let childWorkflowDependencies: [String]
  let missingCapabilityBindings: [String]
  let missingChildWorkflows: [String]
  let revision: Int?
  let configSchema: [WorkflowConfigFieldSpec]
  let configUiJSON: String?
  let bindingsContract: [WorkflowBindingSpec]
  let permissions: [String]
  let config: WorkflowConfigState?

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

  var hasConfigOrBindings: Bool {
    !configSchema.isEmpty || !bindingsContract.isEmpty || configUiJSON != nil || !permissions.isEmpty
  }

  var boundCount: Int {
    guard !bindingsContract.isEmpty else { return 0 }
    let bindings = config?.bindings ?? [:]
    return bindingsContract.filter { spec in
      guard let val = bindings[spec.key]?.trimmingCharacters(in: .whitespacesAndNewlines) else {
        return false
      }
      return !val.isEmpty
    }.count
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

extension NativeWorkspace {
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
      let revision = (entry["revision"] as? NSNumber)?.intValue
      let configSchema = parseConfigSchema(descriptor["configSchema"])
      let configUiJSON = parseConfigUiJSON(descriptor["configUi"])
      let bindingsContract = parseBindingsContract(descriptor["bindings"])
      let permissions = (descriptor["permissions"] as? [String]) ?? []
      let config = parseConfigState(entry["config"])
      return WorkflowCatalogItem(
        workflowId: workflowId,
        version: version,
        engine: engine,
        title: title,
        description: description,
        scopeKind: scopeKind,
        scopeProjectId: scopeProjectId,
        status: status,
        packageStatus: packageStatus,
        tags: tags,
        publisherKind: publisherKind,
        riskLevel: riskLevel,
        requiresApproval: requiresApproval,
        capabilityDependencies: capabilityDependencies,
        childWorkflowDependencies: childWorkflowDependencies,
        missingCapabilityBindings: missingCapabilityBindings,
        missingChildWorkflows: missingChildWorkflows,
        revision: revision,
        configSchema: configSchema,
        configUiJSON: configUiJSON,
        bindingsContract: bindingsContract,
        permissions: permissions,
        config: config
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

  @MainActor
  func loadWorkflowGovernance() async {
    workflowGovernanceLoading = true
    defer { workflowGovernanceLoading = false }
    var errors: [String] = []
    let projectId = project?.id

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

    do {
      let dict = try await ForgeBridge.request("read_event_rules", ["limit": 50])
      eventRules = Self.eventAutomationRules(dict)
    } catch {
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
  func uninstallWorkflow(
    workflowId: String,
    expectedRevision: Int? = nil
  ) async -> Bool {
    workflowGovernanceLoading = true
    defer { workflowGovernanceLoading = false }
    var args: [String: Any] = [
      "workflowId": workflowId,
    ]
    if let projectId = project?.id, !projectId.isEmpty {
      args["projectId"] = projectId
    }
    if let expectedRevision {
      args["expectedRevision"] = expectedRevision
    }
    do {
      _ = try await ForgeBridge.request("uninstall_workflow", args)
      workflowGovernanceError = nil
      await loadWorkflowGovernance()
      return true
    } catch {
      workflowGovernanceError = "卸载 Workflow 失败：\(error.localizedDescription)"
      return false
    }
  }

  @MainActor
  @discardableResult
  func installWorkflowPackage(bundle: [String: Any]) async -> Bool {
    workflowGovernanceLoading = true
    defer { workflowGovernanceLoading = false }
    var args: [String: Any] = [
      "bundle": bundle,
    ]
    if let projectId = project?.id, !projectId.isEmpty {
      args["projectId"] = projectId
    }
    do {
      _ = try await ForgeBridge.request("install_workflow_package", args)
      workflowGovernanceError = nil
      await loadWorkflowGovernance()
      return true
    } catch {
      workflowGovernanceError = "安装 Workflow 包失败：\(error.localizedDescription)"
      return false
    }
  }

  @MainActor
  func readWorkflowConfig(workflowId: String) async -> WorkflowConfigDetail? {
    var args: [String: Any] = ["workflowId": workflowId]
    if let projectId = project?.id, !projectId.isEmpty {
      args["projectId"] = projectId
    }
    do {
      let dict = try await ForgeBridge.request("read_workflow_config", args)
      let configSchema = Self.parseConfigSchema(dict["configSchema"])
      let configUiJSON = Self.parseConfigUiJSON(dict["configUi"])
      let bindingsContract = Self.parseBindingsContract(dict["bindingsContract"])
      let permissions = (dict["permissions"] as? [String]) ?? []
      let config = Self.parseConfigState(dict["config"])
        ?? WorkflowConfigState(values: [:], bindings: [:], updatedAt: nil)
      workflowGovernanceError = nil
      return WorkflowConfigDetail(
        workflowId: (dict["workflowId"] as? String) ?? workflowId,
        configSchema: configSchema,
        configUiJSON: configUiJSON,
        bindingsContract: bindingsContract,
        permissions: permissions,
        config: config
      )
    } catch {
      workflowGovernanceError = "读取 Workflow 配置失败：\(error.localizedDescription)"
      return nil
    }
  }

  @MainActor
  func saveWorkflowConfig(
    workflowId: String,
    values: [String: Any]?,
    bindings: [String: String]?
  ) async -> Bool {
    workflowGovernanceLoading = true
    defer { workflowGovernanceLoading = false }
    var args: [String: Any] = ["workflowId": workflowId]
    if let values {
      args["values"] = values
    }
    if let bindings {
      args["bindings"] = bindings
    }
    if let projectId = project?.id, !projectId.isEmpty {
      args["projectId"] = projectId
    }
    do {
      _ = try await ForgeBridge.request("save_workflow_config", args)
      workflowGovernanceError = nil
      await loadWorkflowGovernance()
      return true
    } catch {
      workflowGovernanceError = "保存 Workflow 配置失败：\(error.localizedDescription)"
      return false
    }
  }
}
