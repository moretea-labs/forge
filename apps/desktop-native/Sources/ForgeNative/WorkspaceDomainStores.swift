import Combine
import Foundation

@MainActor
final class KnowledgeWorkspaceStore: ObservableObject {
  @Published var query = ""
  @Published var result: KnowledgeAuditDetail?
  @Published var loading = false
  @Published var loadingMore = false
  @Published var layerFilter: String? = nil
  @Published var collapseDerived = true
  @Published var currentProjectOnly = false
  @Published var overview: MemoryOverviewSnapshotDetail?
  @Published var overviewLoading = false
  @Published var overviewExpanded = false
  var searchRequestGeneration = 0
  var overviewRequestGeneration = 0
  var overviewScopeKey: String? = nil
}

@MainActor
final class WorkflowGovernanceStore: ObservableObject {
  @Published var workflowCatalog: [WorkflowCatalogItem] = []
  @Published var eventRules: [EventAutomationRuleItem] = []
  @Published var loading = false
  @Published var error: String?
  @Published var errorDiagnostic: String?
  @Published var securityScanReport: LocalSecurityScanReport?
  @Published var securityScanLoading = false
  @Published var securityScanError: String?
  var requestGeneration = 0
}

@MainActor
final class ExtensionsWorkspaceStore: ObservableObject {
  @Published var pluginManagement: [PluginManagementItem] = []
  @Published var pluginManagementLoading = false
  @Published var pluginManagementError: String?
  @Published var toolSurface: ToolSurfaceDetail?
  @Published var toolSurfaceLoading = false
  @Published var toolSurfaceError: String?
  @Published var agentExtensions: AgentExtensionInventory?
  @Published var agentExtensionsLoading = false
  @Published var agentExtensionsError: String?
  @Published var extensionCatalogLoading = false
  @Published var externalMcpServers: [ExternalMcpServerItem] = []
  @Published var externalMcpLoading = false
  @Published var externalMcpError: String?
  @Published var externalMcpProbeResults: [String: ExternalMcpProbeResult] = [:]
  @Published var externalMcpProbingIds: Set<String> = []
  @Published var pluginAuthorizationSnapshot: PluginAuthorizationSnapshot?
  @Published var pluginAuthorizationRequestedPluginId: String?
  @Published var pluginAuthorizationLoading = false
  @Published var pluginAuthorizationError: String?
  @Published var allPluginAuthorizationsSnapshot: PluginAuthorizationSnapshot?
  @Published var allPluginAuthorizationsLoading = false
  @Published var allPluginAuthorizationsError: String?
  @Published var revokingPluginAuthorizationIds: Set<String> = []
  @Published var agentProfileConsultingId: String?
  var agentExtensionsGeneration = 0
  var toolSurfaceGeneration = 0
  var pluginAuthorizationGeneration = 0
  var allPluginAuthorizationsGeneration = 0
}

struct McpServiceStatusDetail: Equatable {
  let installed: Bool
  let enabled: Bool
  let running: Bool
  let serviceLabel: String
  let host: String
  let port: Int
  let endpoint: String
  let tunnelInstalled: Bool
  let tunnelRunning: Bool
}

struct LocalDatabaseHealthDetail: Equatable {
  let available: Bool
  let dbPath: String
  let databaseBytes: Int64
  let requirementCount: Int
  let runtimeHistoryRowCount: Int
}

@MainActor
final class RuntimeConnectionStore: ObservableObject {
  @Published var runtimeStatus: RuntimeStatusDetail?
  @Published var runtimeDiagnostics: RuntimeDiagnosticsDetail?
  @Published var runtimeLoading = false
  @Published var connectionStatus: ControllerConnectionDetail?
  @Published var connectionLoading = false
  @Published var mcpServiceStatus: McpServiceStatusDetail?
  @Published var mcpServiceLoading = false
  @Published var mcpServiceError: String?
  @Published var mcpServiceErrorDiagnostic: String?
  @Published var localDatabaseHealth: LocalDatabaseHealthDetail?
}

@MainActor
final class SettingsWorkspaceStore: ObservableObject {
  @Published var localApiSettings: LocalApiSettingsDetail?
  @Published var codexChatgptStatus: CodexChatgptStatus?
  @Published var codexChatgptChecking = false
  @Published var codexChatgptLoggingIn = false
  @Published var loading = false
  @Published var brokeredCredentials: [BrokeredCredentialConnectionItem] = []
  @Published var brokeredCredentialsLoading = false
  @Published var brokeredCredentialsError: String?
  @Published var localVaultStatus: LocalVaultStatusSnapshot?
  @Published var localVaultEntries: [LocalVaultEntryItem] = []
  @Published var localVaultLoading = false
  private var localVaultActiveRequestCount = 0
  @Published var localVaultError: String?
  @Published var localVaultNotice: String?

  func beginLocalVaultRequest() {
    localVaultActiveRequestCount += 1
    localVaultLoading = true
  }

  func endLocalVaultRequest() {
    localVaultActiveRequestCount = max(0, localVaultActiveRequestCount - 1)
    localVaultLoading = localVaultActiveRequestCount > 0
  }
  @Published var managedApiCredentials: [ManagedApiCredentialDetail] = []
}

@MainActor
final class ZenGitHubBoardStore: ObservableObject {
  @Published var items: [ZenGitHubBoardItem] = []
  @Published var configured: Bool?
  @Published var truncated = false
  @Published var error: String?
  @Published var loading = false
}

@MainActor
final class AutomationWorkspaceStore: ObservableObject {
  @Published var schedules: [ProjectScheduleDetail] = []
  @Published var schedulesRepoId: String?
  @Published var schedulesError: String?
  @Published var schedulesReadLoading = false
  @Published var schedulesActionLoading = false
  var scheduleActionRepoId: String?
  var scheduleRequestGeneration = 0
  @Published var plugins: [ProjectPluginDetail] = []
  @Published var pluginsLoading = false
  @Published var autopilotStatus: AutopilotStatusDetail?
  @Published var planningAutopilotStatuses: [String: AutopilotStatusDetail] = [:]
  @Published var planningAutopilotStatusError: String?
  @Published var unresolvedAutopilotOutcomes: Set<AutopilotOutcomeContext> = []
  @Published var autopilotLoading = false
}

@MainActor
final class GlobalActivityStore: ObservableObject {
  @Published var records: [ForgeRecord] = [] { didSet { revision &+= 1 } }
  @Published var standaloneBotRuns: [RuntimeBotRunSummary] = [] { didSet { revision &+= 1 } }
  @Published var loading = false
  @Published var error: String?
  @Published var hasLoadedOnce = false
  @Published var lastLoadedAt: Date?
  @Published var totalCount: Int = 0
  @Published var archivedCount: Int = 0
  @Published var hasMore: Bool = false
  @Published var loadingMore: Bool = false
  @Published var nextOffset: Int = 0
  @Published var statusCounts: [String: Int] = [:]
  @Published var funnelCounts: [RequirementFunnelFilter: Int] = [:]
  @Published var journeyTags: [String] = []
  var activeQueryArguments: [String: Any] = [:]
  var revision: UInt64 = 0
  var cachedItemsKey: (UInt64, UInt64)?
  var cachedItems: [DetaillessActivityItem] = []
  var cachedRunningCount: Int = 0
  var cachedHasActiveOrWaiting: Bool = false
  var cachedItemIdByReqId: [String: String] = [:]
  var cachedTopologyByItemId: [String: ActivityTopologySnapshot] = [:]
  private var cachedRecordIndexesRevision: UInt64 = .max
  private var cachedRecordById: [String: ForgeRecord] = [:]
  private var cachedChildrenByParentId: [String: [ForgeRecord]] = [:]
  private var cachedChildCountsByParentId: [String: Int] = [:]

  private func ensureRecordIndexes() {
    guard cachedRecordIndexesRevision != revision else { return }
    var byId: [String: ForgeRecord] = [:]
    byId.reserveCapacity(records.count)
    var children: [String: [ForgeRecord]] = [:]
    for rec in records {
      byId[rec.recordId] = rec
      if let parentId = rec.parentRequirementId, !parentId.isEmpty {
        children[parentId, default: []].append(rec)
      }
    }
    cachedRecordById = byId
    cachedChildrenByParentId = children
    cachedChildCountsByParentId = children.mapValues(\.count)
    cachedRecordIndexesRevision = revision
  }

  func record(byId id: String) -> ForgeRecord? {
    ensureRecordIndexes()
    return cachedRecordById[id]
  }

  func childRecords(of parentId: String) -> [ForgeRecord] {
    ensureRecordIndexes()
    return cachedChildrenByParentId[parentId] ?? []
  }

  var childCountsByParentId: [String: Int] {
    ensureRecordIndexes()
    return cachedChildCountsByParentId
  }
}

@MainActor
final class GitContextStore: ObservableObject {
  @Published var checkoutRoot: URL? {
    didSet {
      guard checkoutRoot != oldValue else { return }
      worktreeCheckGeneration &+= 1
      worktreeCheckTask?.cancel()
      worktreeCheckTask = nil
      guard let root = checkoutRoot else {
        checkoutRootIsGitWorktree = false
        return
      }
      checkoutRootIsGitWorktree = false
      let generation = worktreeCheckGeneration
      worktreeCheckTask = Task.detached(priority: .utility) { [weak self] in
        let isWorktree = NativeWorkspace.checkoutPathIsGitWorktree(root)
        guard !Task.isCancelled else { return }
        await MainActor.run { [weak self] in
          guard let self, self.worktreeCheckGeneration == generation else { return }
          self.checkoutRootIsGitWorktree = isWorktree
        }
      }
    }
  }
  @Published private(set) var checkoutRootIsGitWorktree = false
  private var worktreeCheckGeneration: UInt64 = 0
  private var worktreeCheckTask: Task<Void, Never>?

  func updateCheckoutRoot(_ root: URL?) async {
    worktreeCheckGeneration &+= 1
    worktreeCheckTask?.cancel()
    worktreeCheckTask = nil
    checkoutRoot = root
    worktreeCheckTask?.cancel()
    worktreeCheckTask = nil
    guard let root else {
      checkoutRootIsGitWorktree = false
      return
    }
    let generation = worktreeCheckGeneration
    let isWorktree = await Task.detached(priority: .utility) {
      NativeWorkspace.checkoutPathIsGitWorktree(root)
    }.value
    guard worktreeCheckGeneration == generation else { return }
    checkoutRootIsGitWorktree = isWorktree
  }
  @Published var checkoutBranch: String?
  @Published var checkoutContextLoading = false
  @Published var agentChanges: AgentGitDiff?
  @Published var changesLoading = false
  var changesLoadingStaged: Bool?
  var agentChangesRequestGeneration = 0
}

@MainActor
final class ZenAndRecordsStore: ObservableObject {
  @Published var zenMode = false
  @Published var zenScreen: ZenScreen = .board
  @Published var zenFocusedRequirementId: String?
  @Published var zenRefinementActive = false
  @Published var zenRefinementRound = 0
  @Published var selectedRecord: String?
  @Published var recordDetail: SemanticRecordDetail?
  @Published var detail = ""
}

@MainActor
final class ProjectCatalogStore: ObservableObject {
  @Published var projectsLoading = true
  @Published var projectsError: String?
  @Published var semanticProjectsLoading = false
  @Published var semanticProjectsError: String?
  @Published var projectRepositoryRefreshRevision = 0
  @Published var registeringProject = false
  @Published var projectRegistrationError: String?
  @Published var onboardingReturnToAgent = false
  @Published var repositoryAccessMode = "request"
  @Published var repositoryAccessLoading = false
  @Published var initialRefreshCompleted = false
}

@MainActor
final class UserRequestsStatusStore: ObservableObject {
  @Published var userRequests: [UserRequestDetail] = []
  @Published var loading = false
  @Published var resolving = false
  @Published var error: String?
  @Published var errorDiagnostic: String?
  @Published var hasLoadedOnce = false
  @Published var lastLoadedAt: Date?
  @Published var possiblyTruncated = false
  @Published var totalCount: Int?
  var cachedInboxProjectionKey: (UInt64, Bool)?
  var cachedInboxProjection: [DetaillessInboxDedupeItem] = []
}

@MainActor
final class NavigationAndSearchStore: ObservableObject {
  @Published var page: NativePage = .agent
  @Published var navigationBackStack: [NativeNavigationEntry] = []
  @Published var projectDetailReturnContext: NativeProjectDetailReturnContext?
  @Published var botReturnAnchor: BotReturnAnchor?
  @Published var pendingCanvasWorkflowId: String?
  @Published var pendingKnowledgeMemoryId: String?
  @Published var conversationScrollRequest: ConversationScrollRequest?
  @Published var search = ""
  @Published var showSearch = false
}

enum ForgeISO8601 {
  private static let lock = NSLock()
  nonisolated(unsafe) private static let fractional: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return f
  }()
  nonisolated(unsafe) private static let standard: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime]
    return f
  }()

  static func nowString() -> String {
    string(from: Date())
  }

  static func string(from date: Date) -> String {
    lock.lock()
    defer { lock.unlock() }
    return standard.string(from: date)
  }

  static func fractionalString(from date: Date = Date()) -> String {
    lock.lock()
    defer { lock.unlock() }
    return fractional.string(from: date)
  }

  static func parse(_ value: String) -> Date? {
    lock.lock()
    defer { lock.unlock() }
    return fractional.date(from: value) ?? standard.date(from: value)
  }
}
