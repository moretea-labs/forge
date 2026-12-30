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
    if let num = raw as? NSNumber {
      if CFGetTypeID(num) == CFBooleanGetTypeID() {
        return .bool(num.boolValue)
      }
      return .number(num.doubleValue)
    }
    if let b = raw as? Bool {
      return .bool(b)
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
  let inputContract: [WorkflowConfigFieldSpec]
  let configSchema: [WorkflowConfigFieldSpec]
  let configUiJSON: String?
  let bindingsContract: [WorkflowBindingSpec]
  let permissions: [String]
  let config: WorkflowConfigState?
  let graph: WorkflowGraphSpec?
  let originMemoryId: String?
  let originRunId: String?

  init(
    workflowId: String,
    version: String,
    engine: String,
    title: String?,
    description: String?,
    scopeKind: String,
    scopeProjectId: String?,
    status: String,
    packageStatus: String?,
    tags: [String],
    publisherKind: String?,
    riskLevel: String?,
    requiresApproval: Bool,
    capabilityDependencies: [String],
    childWorkflowDependencies: [String],
    missingCapabilityBindings: [String],
    missingChildWorkflows: [String],
    revision: Int?,
    inputContract: [WorkflowConfigFieldSpec],
    configSchema: [WorkflowConfigFieldSpec],
    configUiJSON: String?,
    bindingsContract: [WorkflowBindingSpec],
    permissions: [String],
    config: WorkflowConfigState?,
    graph: WorkflowGraphSpec?,
    originMemoryId: String? = nil,
    originRunId: String? = nil
  ) {
    self.workflowId = workflowId
    self.version = version
    self.engine = engine
    self.title = title
    self.description = description
    self.scopeKind = scopeKind
    self.scopeProjectId = scopeProjectId
    self.status = status
    self.packageStatus = packageStatus
    self.tags = tags
    self.publisherKind = publisherKind
    self.riskLevel = riskLevel
    self.requiresApproval = requiresApproval
    self.capabilityDependencies = capabilityDependencies
    self.childWorkflowDependencies = childWorkflowDependencies
    self.missingCapabilityBindings = missingCapabilityBindings
    self.missingChildWorkflows = missingChildWorkflows
    self.revision = revision
    self.inputContract = inputContract
    self.configSchema = configSchema
    self.configUiJSON = configUiJSON
    self.bindingsContract = bindingsContract
    self.permissions = permissions
    self.config = config
    self.graph = graph
    self.originMemoryId = originMemoryId
    self.originRunId = originRunId
  }

  var hasOriginLineage: Bool {
    (originMemoryId?.isEmpty == false) || (originRunId?.isEmpty == false)
  }

  var id: String { workflowId }

  var displayTitle: String {
    switch workflowId.lowercased() {
    case "agentmail.mail-watch-event":
      return L10n.t("workflow.catalog.builtin.agentmailWatch.title")
    case "appstore.observe-release":
      return L10n.t("workflow.catalog.builtin.appstoreObserve.title")
    case "x.observe-post-metrics":
      return L10n.t("workflow.catalog.builtin.xObserveMetrics.title")
    case "x.publish-post":
      return L10n.t("workflow.catalog.builtin.xPublishPost.title")
    case "x.reply-to-comment":
      return L10n.t("workflow.catalog.builtin.xReplyToComment.title")
    default:
      if let title, !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        return title
      }
      return workflowId
    }
  }

  var localizedDescription: String? {
    switch workflowId.lowercased() {
    case "agentmail.mail-watch-event":
      return L10n.t("workflow.catalog.builtin.agentmailWatch.desc")
    case "appstore.observe-release":
      return L10n.t("workflow.catalog.builtin.appstoreObserve.desc")
    case "x.observe-post-metrics":
      return L10n.t("workflow.catalog.builtin.xObserveMetrics.desc")
    case "x.publish-post":
      return L10n.t("workflow.catalog.builtin.xPublishPost.desc")
    case "x.reply-to-comment":
      return L10n.t("workflow.catalog.builtin.xReplyToComment.desc")
    default:
      if let desc = description?.trimmingCharacters(in: .whitespacesAndNewlines), !desc.isEmpty {
        return desc
      }
      return nil
    }
  }

  var isActive: Bool {
    status.lowercased() == "active"
  }

  /// First-party workflows that perform irreversible remote social writes and must
  /// be reconciled rather than re-submitted when an outcome is uncertain.
  var isRemoteWriteEffectWorkflow: Bool {
    switch workflowId.lowercased() {
    case "x.publish-post", "x.reply-to-comment":
      return true
    default:
      return false
    }
  }

  var hasMissingDependencies: Bool {
    !missingCapabilityBindings.isEmpty || !missingChildWorkflows.isEmpty
  }

  var hasConfigOrBindings: Bool {
    !configSchema.isEmpty || !bindingsContract.isEmpty || configUiJSON != nil
      || !permissions.isEmpty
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
      return L10n.t("workflow.governance.projectScopeFormat", "\(scopeProjectId)")
    }
    return L10n.t("workflow.governance.globalController")
  }
}

struct EventAutomationRuleItem: Identifiable, Equatable {
  let id: String
  let name: String
  let eventType: String
  let enabled: Bool
  let targetSummary: String?
}
