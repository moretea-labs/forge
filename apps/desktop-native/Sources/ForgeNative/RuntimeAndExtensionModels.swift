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

  var isHighRisk: Bool {
    let lower = riskCeiling.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !lower.isEmpty else { return false }
    return lower != "readonly" && lower != "read_only" && lower != "low"
  }

  var formattedExpiresAt: String {
    Self.formatExpiryTimestamp(expiresAt)
  }

  nonisolated static func formatExpiryTimestamp(_ raw: String) -> String {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return "" }
    let isoFraction = ISO8601DateFormatter()
    isoFraction.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    let isoPlain = ISO8601DateFormatter()
    isoPlain.formatOptions = [.withInternetDateTime]
    if let date = isoFraction.date(from: trimmed) ?? isoPlain.date(from: trimmed) {
      let formatter = DateFormatter()
      formatter.dateFormat = "yyyy-MM-dd HH:mm"
      formatter.timeZone = .current
      return formatter.string(from: date)
    }
    return String(trimmed.replacingOccurrences(of: "T", with: " ").prefix(16))
  }
}

struct PluginAuthorizationSnapshot: Equatable {
  static let allPluginsScopeId = "*"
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
  let authOptional: Bool
  let hasKey: Bool
  let endpointReady: Bool
  let availableModels: [String]

  init(
    id: String,
    providerId: String,
    label: String,
    endpoint: String,
    model: String,
    apiProtocol: String,
    credentialRef: String? = nil,
    authOptional: Bool = false,
    hasKey: Bool,
    endpointReady: Bool,
    availableModels: [String] = []
  ) {
    self.id = id
    self.providerId = providerId
    self.label = label
    self.endpoint = endpoint
    self.model = model
    self.apiProtocol = apiProtocol
    self.credentialRef = credentialRef
    self.authOptional = authOptional
    self.hasKey = hasKey
    self.endpointReady = endpointReady
    self.availableModels = availableModels
  }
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
  case agent, requirement, plan, schedule, plugins, knowledge, assets, usage, settings
  var id: String { rawValue }
  var title: String { L10n.t("enum.nativePage.\(rawValue)") }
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
  var targetScopeId: String? = nil
  var targetRequirementId: String? = nil
  var id: String { requestId }

  /// Only a canonical product decision can be answered by the generic Inbox.
  /// Login, permissions and destructive confirmations belong to their trusted owner.
  var supportsGenericDecision: Bool {
    kind == "user_decision_request" && actionRequired == "product_decision"
      && !requestId.hasPrefix("subsystem:")
  }

  var localizedActionRequired: String {
    switch actionRequired.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
    case "grant_permission":
      return L10n.t("userRequest.actionRequired.grantPermission")
    case "login":
      return L10n.t("userRequest.actionRequired.login")
    case "confirm_destructive":
      return L10n.t("userRequest.actionRequired.confirmDestructive")
    case "product_decision":
      return L10n.t("userRequest.actionRequired.productDecision")
    case "approve_scope":
      return L10n.t("userRequest.actionRequired.approveScope")
    case "authorize_run":
      return L10n.t("userRequest.actionRequired.authorizeRun")
    default:
      return actionRequired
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
