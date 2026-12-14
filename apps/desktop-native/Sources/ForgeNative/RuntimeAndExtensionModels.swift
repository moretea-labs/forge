import Foundation

struct RuntimeStatusDetail {
  let running: Bool
  let ready: Bool
  let stale: Bool
  let label: String
  let detail: String
  let pid: Int?
  let releaseId: String?
  let endpoint: String?
  let observedAt: String?
  let reasonCount: Int
}

struct RuntimeProbeDetail: Identifiable {
  let id: String
  let label: String
  let ok: Bool
}

struct RuntimeDiagnosticsDetail {
  let ok: Bool
  let checkedAt: String?
  let passed: Int
  let failed: Int
  let probes: [RuntimeProbeDetail]
}

struct ConnectionComponentDetail {
  let ready: Bool
  let title: String
  let detail: String
}

struct PluginManagementItem: Identifiable {
  let pluginId: String
  let name: String
  let version: String
  let description: String
  let compatible: Bool
  let compatibilityReason: String?
  let installedVersion: String?
  let enabled: Bool?
  let authorizationCount: Int
  let authorizationExpiresAt: String?
  var id: String { pluginId }
}

struct AgentSkillExtensionItem: Identifiable, Equatable {
  let id: String
  let name: String
  let scope: String
  let source: String
  let filePath: String
  let description: String?
}

struct AgentCommandExtensionItem: Identifiable, Equatable {
  let id: String
  let name: String
  let scope: String
  let source: String
  let filePath: String
  let description: String?
  let argumentHint: String?
}

struct AgentProfileExtensionItem: Identifiable, Equatable {
  let id: String
  let name: String
  let description: String
  let scope: String
  let source: String
  let filePath: String
  let model: String?
}

struct AgentProfileConsultationContext: Equatable {
  let id: String
  let name: String
  let description: String
  let scope: String
  let source: String
  let instructions: String
  let model: String?
  let contentSha256: String
}

struct AgentInvokedCommandContext: Equatable {
  let id: String
  let name: String
  let scope: String
  let source: String
  let prompt: String
  let description: String?
  let argumentHint: String?
  let contentSha256: String
}

struct AgentHookExtensionItem: Identifiable, Equatable {
  let id: String
  let event: String
  let routeId: String
  let matcher: String?
  let scripts: [String]
  let presentScriptCount: Int
  let configured: Bool
  let source: String
}

struct AgentSelectedSkillContext: Equatable {
  let id: String
  let name: String
  let scope: String
  let source: String
  let instructions: String
  let contentSha256: String
}

struct AgentExecutorExtensionItem: Identifiable, Equatable {
  let id: String
  let name: String
  let found: Bool
  let ready: Bool
  let authenticationReadiness: String
  let version: String?
  let lastProbeAt: String?
}

struct AgentExtensionInventory: Equatable {
  let repoId: String
  let checkoutId: String?
  let skills: [AgentSkillExtensionItem]
  let projectSkillCount: Int
  let personalSkillCount: Int
  let agents: [AgentExecutorExtensionItem]
  let readyAgentCount: Int
  let agentStatus: String
  let snapshotUpdatedAt: String?
  let agentProfiles: [AgentProfileExtensionItem]
  let projectAgentProfileCount: Int
  let personalAgentProfileCount: Int
  let commands: [AgentCommandExtensionItem]
  let projectCommandCount: Int
  let personalCommandCount: Int
  let hooks: [AgentHookExtensionItem]
  let configuredHookRouteCount: Int
  let hookEventCount: Int
}

struct ToolSurfaceDetail: Equatable {
  let toolSurface: String
  let version: String
  let fingerprint: String?
  let capabilityCount: Int
  let exposedToolCount: Int
  let staleConnector: Bool
}

struct PluginAuthorizationItem: Identifiable, Equatable {
  let grantId: String
  let pluginId: String
  let capabilityId: String
  let targetKind: String
  let targetId: String
  let scopes: [String]
  let riskCeiling: String
  let expiresAt: String
  var id: String { grantId }
}

struct PluginAuthorizationSnapshot: Equatable {
  let pluginId: String
  let items: [PluginAuthorizationItem]
  let totalCount: Int
  let truncated: Bool
}

struct ConnectionSetupNextDetail {
  let status: String
  let id: String?
  let summary: String?
  let risk: String?
  let requiresUser: Bool
}

struct ControllerConnectionDetail {
  let configured: Bool
  let ready: Bool
  let controller: ConnectionComponentDetail
  let tunnel: ConnectionComponentDetail
  let repairAvailable: Bool
  let repairLabel: String
  let setup: ConnectionSetupNextDetail?
}
struct KnowledgeScopeDetail: Codable {
  let kind: String
  let id: String
}

struct KnowledgeProvenanceDetail: Codable {
  let sourceKind: String?
  let recordedAt: String?
}

struct KnowledgeMemoryDetail: Codable, Identifiable {
  let id: String
  let revision: Int
  let canonicalText: String
  let concepts: [String]
  let facets: [String]
  let confidence: Double
  let scope: KnowledgeScopeDetail
  let provenance: KnowledgeProvenanceDetail?
}

struct KnowledgeItemDetail: Codable {
  let memory: KnowledgeMemoryDetail
  let recentUsage: KnowledgeRecallUsageDetail?
}

struct KnowledgeAuditDetail: Codable {
  let readonly: Bool
  let advisoryOnly: Bool
  let scopes: [KnowledgeScopeDetail]
  let items: [KnowledgeItemDetail]
  let inspected: Int
  let truncated: Bool
  let gaps: [String]
}

struct KnowledgeRecallItemDetail: Codable {
  let memoryId: String
  let layer: String?
  let text: String
  let provenance: KnowledgeProvenanceDetail?
  let recentUsage: KnowledgeRecallUsageDetail?

  init(
    memoryId: String,
    layer: String? = nil,
    text: String,
    provenance: KnowledgeProvenanceDetail?,
    recentUsage: KnowledgeRecallUsageDetail?
  ) {
    self.memoryId = memoryId
    self.layer = layer
    self.text = text
    self.provenance = provenance
    self.recentUsage = recentUsage
  }
}

struct KnowledgeResolvedEntityDetail: Codable {
  let projectId: String
  let displayName: String?
  let repositoryId: String?
}

struct KnowledgeEntityResolutionDetail: Codable {
  let mode: String
  let ambiguous: Bool
  let resolved: KnowledgeResolvedEntityDetail?
}

struct KnowledgeRecallUsageDetail: Codable {
  let rejectedCount: Int
  let staleCount: Int
}

struct KnowledgeRepositoryGuidanceDetail: Codable {
  let path: String
  let content: String
  let truncated: Bool
}

struct KnowledgeRecallDetail: Codable {
  let advisoryOnly: Bool
  let scopePolicy: String?
  let entityResolution: KnowledgeEntityResolutionDetail?
  let items: [KnowledgeRecallItemDetail]
  let gaps: [String]
  let repositoryGuidance: [KnowledgeRepositoryGuidanceDetail]?

  init(
    advisoryOnly: Bool,
    items: [KnowledgeRecallItemDetail],
    gaps: [String],
    repositoryGuidance: [KnowledgeRepositoryGuidanceDetail]? = nil,
    scopePolicy: String? = nil,
    entityResolution: KnowledgeEntityResolutionDetail? = nil
  ) {
    self.advisoryOnly = advisoryOnly
    self.scopePolicy = scopePolicy
    self.entityResolution = entityResolution
    self.items = items
    self.gaps = gaps
    self.repositoryGuidance = repositoryGuidance
  }
}

struct ManagedApiCredentialDetail: Identifiable, Equatable {
  let credentialRef: String
  let label: String
  let endpoint: String
  let hasSecret: Bool
  let authorized: Bool
  let expiresAt: String?
  var id: String { credentialRef }
}

struct ApiProviderProfileDetail: Identifiable, Equatable {
  let id: String
  let providerId: String
  let label: String
  let endpoint: String
  let model: String
  let apiProtocol: String
  let credentialRef: String?
  let hasKey: Bool
  let endpointReady: Bool
}

struct LocalApiSettingsDetail {
  let schemaVersion: Int
  let defaultProvider: String
  let profiles: [ApiProviderProfileDetail]

  init(
    schemaVersion: Int = 2,
    defaultProvider: String,
    profiles: [ApiProviderProfileDetail]
  ) {
    self.schemaVersion = schemaVersion
    self.defaultProvider = defaultProvider
    self.profiles = profiles
  }

  // Test/backward-construction compatibility only. Persisted settings use
  // schema v2 profiles and never write the historical single-slot shape.
  init(
    provider: String,
    endpoint: String,
    model: String,
    apiProtocol: String,
    credentialRef: String? = nil,
    hasKey: Bool,
    endpointReady: Bool
  ) {
    let profile = ApiProviderProfileDetail(
      id: "legacy-api", providerId: "api:legacy-api", label: "Compatible API",
      endpoint: endpoint, model: model, apiProtocol: apiProtocol, credentialRef: credentialRef,
      hasKey: hasKey, endpointReady: endpointReady
    )
    self.init(
      defaultProvider: provider == "api" || provider == "codex" ? profile.providerId : provider,
      profiles: [profile]
    )
  }

  func profile(providerId: String) -> ApiProviderProfileDetail? {
    if providerId == "api" {
      if let selectedId = defaultProvider.split(separator: ":", maxSplits: 1).dropFirst().first {
        return profiles.first { $0.id == String(selectedId) }
      }
      return profiles.first
    }
    guard providerId.hasPrefix("api:") else { return nil }
    return profiles.first { $0.providerId == providerId }
  }
  var defaultApiProfile: ApiProviderProfileDetail? {
    profile(providerId: defaultProvider) ?? profiles.first
  }
  // Compatibility projections are read-only; no writer persists the old shape.
  var provider: String { defaultProvider.hasPrefix("api:") ? "api" : defaultProvider }
  var endpoint: String { defaultApiProfile?.endpoint ?? "https://api.openai.com/v1" }
  var model: String { defaultApiProfile?.model ?? "" }
  var apiProtocol: String { defaultApiProfile?.apiProtocol ?? "openai" }
  var credentialRef: String? { defaultApiProfile?.credentialRef }
  var hasKey: Bool { defaultApiProfile?.hasKey ?? false }
  var endpointReady: Bool { defaultApiProfile?.endpointReady ?? false }
}
struct RepositoryCheckoutContext {
  let checkoutId: String?
  let checkoutRoot: URL?
  let checkoutBranch: String?
}
enum ZenScreen: Equatable {
  case board, canvas
}

enum NativePage: String, CaseIterable, Identifiable {
  case agent = "会话"
  case requirement = "规划"
  case plan = "Plan"
  case
    schedule = "计划任务"
  case plugins = "项目插件"
  case knowledge = "记忆"
  case
    assets = "资源"
  case usage = "消耗统计"
  case settings = "设置"
  var id: String { rawValue }
  var accessibilityId: String {
    switch self {
    case .agent: return "nav.agent"
    case .usage: return "nav.usage"
    case .assets: return "nav.assets"
    case .requirement: return "nav.requirement"
    case .plan: return "nav.plan"
    case .schedule: return "nav.schedule"
    case .plugins: return "nav.plugins"
    case .knowledge: return "nav.knowledge"
    case .settings: return "nav.settings"
    }
  }
  var symbol: String {
    switch self {
    case .agent: return "bubble.left.and.bubble.right"
    case .usage: return "chart.bar.xaxis"
    case .assets: return "photo.on.rectangle.angled"
    case .requirement: return "point.3.connected.trianglepath.dotted"
    case .plan: return "list.bullet.rectangle"
    case .schedule: return "calendar.badge.clock"
    case .plugins: return "puzzlepiece.extension"
    case .knowledge: return "books.vertical"
    case .settings: return "gearshape"
    }
  }
  var recordIdKey: String {
    switch self {
    case .requirement: return "requirementId"
    case .plan: return "planId"
    default: return "id"
    }
  }
}

struct UserRequestDetail: Identifiable, Equatable {
  let requestId: String
  let kind: String
  let title: String
  let summary: String
  let actionRequired: String
  let status: String
  let targetRepoId: String?
  let targetScopeKind: String?
  let updatedAt: String?
  var id: String { requestId }

  var supportsGenericDecision: Bool {
    kind == "user_decision_request" && actionRequired == "product_decision"
      && !requestId.hasPrefix("subsystem:")
  }

  var nextStep: String {
    if requestId.hasPrefix("subsystem:") { return "请在对应扩展中处理此事项。" }
    switch actionRequired {
    case "login": return "请在对应服务中登录，再返回核对状态。"
    case "grant_permission", "authorize_run", "approve_scope": return "请在授权界面核对范围和有效期后决定。"
    case "confirm_destructive": return "请在原操作界面核对影响范围后确认。"
    case "product_decision" where supportsGenericDecision:
      return "选择会记录到这条请求。任务是否恢复请在活动中核对。"
    default: return "请在原任务中核对处理要求和结果。"
    }
  }
}

struct NativeNavigationEntry: Equatable {
  let page: NativePage
  let threadId: String?
  let recordId: String?
  let projectId: String?
  let repoId: String?
  let checkoutId: String?
  let zenMode: Bool
  let zenScreen: ZenScreen
  let focusedRequirementId: String?

  init(
    page: NativePage, threadId: String?, recordId: String?, projectId: String? = nil,
    repoId: String? = nil, checkoutId: String? = nil, zenMode: Bool = false,
    zenScreen: ZenScreen = .board, focusedRequirementId: String? = nil
  ) {
    self.page = page
    self.threadId = threadId
    self.recordId = recordId
    self.projectId = projectId
    self.repoId = repoId
    self.checkoutId = checkoutId
    self.zenMode = zenMode
    self.zenScreen = zenScreen
    self.focusedRequirementId = focusedRequirementId
  }
}

struct NativeProjectDetailReturnContext: Equatable {
  let projectId: String
  let repositoryId: String?
  let requirementId: String
  let sourceEntry: NativeNavigationEntry
}

struct ConversationScrollRequest: Equatable {
  let revision: Int
  let threadId: String
  let messageId: String?
}

struct AutopilotOutcomeContext: Hashable {
  let projectId: String?
  let repoId: String
  let checkoutId: String
  let requirementId: String
}

func resolveLocalContextFileURL(rootPath: String?, relativePath: String) -> URL? {
  guard let rootPath, !rootPath.isEmpty,
    !relativePath.isEmpty, !relativePath.hasPrefix("/")
  else { return nil }
  let root = URL(fileURLWithPath: rootPath, isDirectory: true)
    .resolvingSymlinksInPath().standardizedFileURL
  var rootIsDirectory: ObjCBool = false
  guard FileManager.default.fileExists(atPath: root.path, isDirectory: &rootIsDirectory),
    rootIsDirectory.boolValue
  else { return nil }
  let candidate = root.appendingPathComponent(relativePath)
    .resolvingSymlinksInPath().standardizedFileURL
  let rootPrefix = root.path.hasSuffix("/") ? root.path : root.path + "/"
  guard candidate.path.hasPrefix(rootPrefix) else { return nil }
  var isDirectory: ObjCBool = false
  guard FileManager.default.fileExists(atPath: candidate.path, isDirectory: &isDirectory),
    !isDirectory.boolValue
  else { return nil }
  return candidate
}

struct CodexChatgptStatus: Equatable {
  let installed: Bool
  let signedIn: Bool
  let accountType: String?
  let email: String?
  let planType: String?
  let executable: String?
}
