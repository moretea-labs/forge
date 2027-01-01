import Foundation

@MainActor
extension NativeWorkspace {
  var runtimeStatus: RuntimeStatusDetail? {
    get { runtimeStore.runtimeStatus }
    set { runtimeStore.runtimeStatus = newValue }
  }
  var runtimeDiagnostics: RuntimeDiagnosticsDetail? {
    get { runtimeStore.runtimeDiagnostics }
    set { runtimeStore.runtimeDiagnostics = newValue }
  }
  var runtimeLoading: Bool {
    get { runtimeStore.runtimeLoading }
    set { runtimeStore.runtimeLoading = newValue }
  }
  var connectionStatus: ControllerConnectionDetail? {
    get { runtimeStore.connectionStatus }
    set { runtimeStore.connectionStatus = newValue }
  }
  var connectionLoading: Bool {
    get { runtimeStore.connectionLoading }
    set { runtimeStore.connectionLoading = newValue }
  }

  var pluginManagement: [PluginManagementItem] {
    get { extensionsStore.pluginManagement }
    set { extensionsStore.pluginManagement = newValue }
  }
  var pluginManagementLoading: Bool {
    get { extensionsStore.pluginManagementLoading }
    set { extensionsStore.pluginManagementLoading = newValue }
  }
  var pluginManagementError: String? {
    get { extensionsStore.pluginManagementError }
    set { extensionsStore.pluginManagementError = newValue }
  }
  var toolSurface: ToolSurfaceDetail? {
    get { extensionsStore.toolSurface }
    set { extensionsStore.toolSurface = newValue }
  }
  var toolSurfaceLoading: Bool {
    get { extensionsStore.toolSurfaceLoading }
    set { extensionsStore.toolSurfaceLoading = newValue }
  }
  var toolSurfaceError: String? {
    get { extensionsStore.toolSurfaceError }
    set { extensionsStore.toolSurfaceError = newValue }
  }
  var agentExtensions: AgentExtensionInventory? {
    get { extensionsStore.agentExtensions }
    set { extensionsStore.agentExtensions = newValue }
  }
  var agentExtensionsLoading: Bool {
    get { extensionsStore.agentExtensionsLoading }
    set { extensionsStore.agentExtensionsLoading = newValue }
  }
  var agentExtensionsError: String? {
    get { extensionsStore.agentExtensionsError }
    set { extensionsStore.agentExtensionsError = newValue }
  }
  var extensionCatalogLoading: Bool {
    get { extensionsStore.extensionCatalogLoading }
    set { extensionsStore.extensionCatalogLoading = newValue }
  }
  var pluginAuthorizationSnapshot: PluginAuthorizationSnapshot? {
    get { extensionsStore.pluginAuthorizationSnapshot }
    set { extensionsStore.pluginAuthorizationSnapshot = newValue }
  }
  var pluginAuthorizationRequestedPluginId: String? {
    get { extensionsStore.pluginAuthorizationRequestedPluginId }
    set { extensionsStore.pluginAuthorizationRequestedPluginId = newValue }
  }
  var pluginAuthorizationLoading: Bool {
    get { extensionsStore.pluginAuthorizationLoading }
    set { extensionsStore.pluginAuthorizationLoading = newValue }
  }
  var pluginAuthorizationError: String? {
    get { extensionsStore.pluginAuthorizationError }
    set { extensionsStore.pluginAuthorizationError = newValue }
  }
  var allPluginAuthorizationsSnapshot: PluginAuthorizationSnapshot? {
    get { extensionsStore.allPluginAuthorizationsSnapshot }
    set { extensionsStore.allPluginAuthorizationsSnapshot = newValue }
  }
  var allPluginAuthorizationsLoading: Bool {
    get { extensionsStore.allPluginAuthorizationsLoading }
    set { extensionsStore.allPluginAuthorizationsLoading = newValue }
  }
  var allPluginAuthorizationsError: String? {
    get { extensionsStore.allPluginAuthorizationsError }
    set { extensionsStore.allPluginAuthorizationsError = newValue }
  }
  var revokingPluginAuthorizationIds: Set<String> {
    get { extensionsStore.revokingPluginAuthorizationIds }
    set { extensionsStore.revokingPluginAuthorizationIds = newValue }
  }

  var workflowCatalog: [WorkflowCatalogItem] {
    get { governanceStore.workflowCatalog }
    set { governanceStore.workflowCatalog = newValue }
  }
  var eventRules: [EventAutomationRuleItem] {
    get { governanceStore.eventRules }
    set { governanceStore.eventRules = newValue }
  }
  var workflowGovernanceLoading: Bool {
    get { governanceStore.loading }
    set { governanceStore.loading = newValue }
  }
  var workflowGovernanceError: String? {
    get { governanceStore.error }
    set { governanceStore.error = newValue }
  }
  var securityScanReport: LocalSecurityScanReport? {
    get { governanceStore.securityScanReport }
    set { governanceStore.securityScanReport = newValue }
  }
  var securityScanLoading: Bool {
    get { governanceStore.securityScanLoading }
    set { governanceStore.securityScanLoading = newValue }
  }
  var securityScanError: String? {
    get { governanceStore.securityScanError }
    set { governanceStore.securityScanError = newValue }
  }

  var knowledgeQuery: String {
    get { knowledgeStore.query }
    set { knowledgeStore.query = newValue }
  }
  var knowledgeResult: KnowledgeAuditDetail? {
    get { knowledgeStore.result }
    set { knowledgeStore.result = newValue }
  }
  var knowledgeLoading: Bool {
    get { knowledgeStore.loading }
    set { knowledgeStore.loading = newValue }
  }

  var localApiSettings: LocalApiSettingsDetail? {
    get { settingsStore.localApiSettings }
    set { settingsStore.localApiSettings = newValue }
  }
  var codexChatgptStatus: CodexChatgptStatus? {
    get { settingsStore.codexChatgptStatus }
    set { settingsStore.codexChatgptStatus = newValue }
  }
  var codexChatgptChecking: Bool {
    get { settingsStore.codexChatgptChecking }
    set { settingsStore.codexChatgptChecking = newValue }
  }
  var codexChatgptLoggingIn: Bool {
    get { settingsStore.codexChatgptLoggingIn }
    set { settingsStore.codexChatgptLoggingIn = newValue }
  }
  var settingsLoading: Bool {
    get { settingsStore.loading }
    set { settingsStore.loading = newValue }
  }
  var brokeredCredentials: [BrokeredCredentialConnectionItem] {
    get { settingsStore.brokeredCredentials }
    set { settingsStore.brokeredCredentials = newValue }
  }
  var brokeredCredentialsLoading: Bool {
    get { settingsStore.brokeredCredentialsLoading }
    set { settingsStore.brokeredCredentialsLoading = newValue }
  }
  var brokeredCredentialsError: String? {
    get { settingsStore.brokeredCredentialsError }
    set { settingsStore.brokeredCredentialsError = newValue }
  }
  var localVaultStatus: LocalVaultStatusSnapshot? {
    get { settingsStore.localVaultStatus }
    set { settingsStore.localVaultStatus = newValue }
  }
  var localVaultEntries: [LocalVaultEntryItem] {
    get { settingsStore.localVaultEntries }
    set { settingsStore.localVaultEntries = newValue }
  }
  var localVaultLoading: Bool {
    get { settingsStore.localVaultLoading }
    set { settingsStore.localVaultLoading = newValue }
  }
  var localVaultError: String? {
    get { settingsStore.localVaultError }
    set { settingsStore.localVaultError = newValue }
  }
  var localVaultNotice: String? {
    get { settingsStore.localVaultNotice }
    set { settingsStore.localVaultNotice = newValue }
  }
  var managedApiCredentials: [ManagedApiCredentialDetail] {
    get { settingsStore.managedApiCredentials }
    set { settingsStore.managedApiCredentials = newValue }
  }

  var liveActivity: AgentLiveActivity? {
    get { streamState.liveActivity }
    set { streamState.liveActivity = newValue }
  }
  var streamedAnswer: String {
    get { streamState.streamedAnswer }
    set { streamState.streamedAnswer = newValue }
  }
  var streamedReasoning: String {
    get { streamState.streamedReasoning }
    set { streamState.streamedReasoning = newValue }
  }
  var pendingBotFollowUps: [BotFollowUpItem] {
    get { executionRegistry.pendingBotFollowUps }
    set { executionRegistry.pendingBotFollowUps = newValue }
  }
  var agentProfileConsultingId: String? {
    get {
      selectedThreadId.flatMap { executionRegistry.session(for: $0)?.consultingProfileId }
    }
    set {
      if let id = selectedThreadId, let session = executionRegistry.session(for: id) {
        session.consultingProfileId = newValue
      }
      extensionsStore.agentProfileConsultingId = newValue
    }
  }

  var checkoutRoot: URL? {
    get { gitContextStore.checkoutRoot }
    set { gitContextStore.checkoutRoot = newValue }
  }
  var checkoutBranch: String? {
    get { gitContextStore.checkoutBranch }
    set { gitContextStore.checkoutBranch = newValue }
  }
  var checkoutContextLoading: Bool {
    get { gitContextStore.checkoutContextLoading }
    set { gitContextStore.checkoutContextLoading = newValue }
  }
  var agentChanges: AgentGitDiff? {
    get { gitContextStore.agentChanges }
    set { gitContextStore.agentChanges = newValue }
  }
  var changesLoading: Bool {
    get { gitContextStore.changesLoading }
    set { gitContextStore.changesLoading = newValue }
  }

  var globalActivityRecords: [ForgeRecord] {
    get { globalActivityStore.records }
    set { globalActivityStore.records = newValue }
  }
  var globalActivityLoading: Bool {
    get { globalActivityStore.loading }
    set { globalActivityStore.loading = newValue }
  }
  var globalActivityError: String? {
    get { globalActivityStore.error }
    set { globalActivityStore.error = newValue }
  }

  var schedules: [ProjectScheduleDetail] {
    get { automationStore.schedules }
    set { automationStore.schedules = newValue }
  }
  var schedulesRepoId: String? {
    get { automationStore.schedulesRepoId }
    set { automationStore.schedulesRepoId = newValue }
  }
  var schedulesError: String? {
    get { automationStore.schedulesError }
    set { automationStore.schedulesError = newValue }
  }
  var schedulesReadLoading: Bool {
    get { automationStore.schedulesReadLoading }
    set { automationStore.schedulesReadLoading = newValue }
  }
  var schedulesActionLoading: Bool {
    get { automationStore.schedulesActionLoading }
    set { automationStore.schedulesActionLoading = newValue }
  }
  var plugins: [ProjectPluginDetail] {
    get { automationStore.plugins }
    set { automationStore.plugins = newValue }
  }
  var pluginsLoading: Bool {
    get { automationStore.pluginsLoading }
    set { automationStore.pluginsLoading = newValue }
  }
  var autopilotStatus: AutopilotStatusDetail? {
    get { automationStore.autopilotStatus }
    set { automationStore.autopilotStatus = newValue }
  }
  var planningAutopilotStatuses: [String: AutopilotStatusDetail] {
    get { automationStore.planningAutopilotStatuses }
    set {
      automationStore.planningAutopilotStatuses = newValue
      projectionRevision &+= 1
    }
  }
  var planningAutopilotStatusError: String? {
    get { automationStore.planningAutopilotStatusError }
    set { automationStore.planningAutopilotStatusError = newValue }
  }
  var unresolvedAutopilotOutcomes: Set<AutopilotOutcomeContext> {
    get { automationStore.unresolvedAutopilotOutcomes }
    set { automationStore.unresolvedAutopilotOutcomes = newValue }
  }
  var autopilotLoading: Bool {
    get { automationStore.autopilotLoading }
    set { automationStore.autopilotLoading = newValue }
  }

  var zenMode: Bool {
    get { zenStore.zenMode }
    set { zenStore.zenMode = newValue }
  }
  var zenScreen: ZenScreen {
    get { zenStore.zenScreen }
    set { zenStore.zenScreen = newValue }
  }
  var zenFocusedRequirementId: String? {
    get { zenStore.zenFocusedRequirementId }
    set { zenStore.zenFocusedRequirementId = newValue }
  }
  var zenRefinementActive: Bool {
    get { zenStore.zenRefinementActive }
    set { zenStore.zenRefinementActive = newValue }
  }
  var zenRefinementRound: Int {
    get { zenStore.zenRefinementRound }
    set { zenStore.zenRefinementRound = newValue }
  }
  var selectedRecord: String? {
    get { zenStore.selectedRecord }
    set { zenStore.selectedRecord = newValue }
  }
  var recordDetail: SemanticRecordDetail? {
    get { zenStore.recordDetail }
    set { zenStore.recordDetail = newValue }
  }
  var detail: String {
    get { zenStore.detail }
    set { zenStore.detail = newValue }
  }

  var projectsLoading: Bool {
    get { projectCatalogStore.projectsLoading }
    set { projectCatalogStore.projectsLoading = newValue }
  }
  var projectsError: String? {
    get { projectCatalogStore.projectsError }
    set { projectCatalogStore.projectsError = newValue }
  }
  var semanticProjectsLoading: Bool {
    get { projectCatalogStore.semanticProjectsLoading }
    set { projectCatalogStore.semanticProjectsLoading = newValue }
  }
  var semanticProjectsError: String? {
    get { projectCatalogStore.semanticProjectsError }
    set { projectCatalogStore.semanticProjectsError = newValue }
  }
  var projectRepositoryRefreshRevision: Int {
    get { projectCatalogStore.projectRepositoryRefreshRevision }
    set { projectCatalogStore.projectRepositoryRefreshRevision = newValue }
  }
  var registeringProject: Bool {
    get { projectCatalogStore.registeringProject }
    set { projectCatalogStore.registeringProject = newValue }
  }
  var projectRegistrationError: String? {
    get { projectCatalogStore.projectRegistrationError }
    set { projectCatalogStore.projectRegistrationError = newValue }
  }
  var onboardingReturnToAgent: Bool {
    get { projectCatalogStore.onboardingReturnToAgent }
    set { projectCatalogStore.onboardingReturnToAgent = newValue }
  }
  var repositoryAccessMode: String {
    get { projectCatalogStore.repositoryAccessMode }
    set { projectCatalogStore.repositoryAccessMode = newValue }
  }
  var repositoryAccessLoading: Bool {
    get { projectCatalogStore.repositoryAccessLoading }
    set { projectCatalogStore.repositoryAccessLoading = newValue }
  }
  var initialRefreshCompleted: Bool {
    get { projectCatalogStore.initialRefreshCompleted }
    set { projectCatalogStore.initialRefreshCompleted = newValue }
  }

  var userRequests: [UserRequestDetail] {
    get { userRequestsStatusStore.userRequests }
    set {
      userRequestsStatusStore.userRequests = newValue
      projectionRevision &+= 1
    }
  }
  var userRequestsLoading: Bool {
    get { userRequestsStatusStore.loading }
    set { userRequestsStatusStore.loading = newValue }
  }
  var userRequestsError: String? {
    get { userRequestsStatusStore.error }
    set { userRequestsStatusStore.error = newValue }
  }
  var userRequestsErrorDiagnostic: String? {
    get { userRequestsStatusStore.errorDiagnostic }
    set { userRequestsStatusStore.errorDiagnostic = newValue }
  }
  var userRequestsPossiblyTruncated: Bool {
    get { userRequestsStatusStore.possiblyTruncated }
    set { userRequestsStatusStore.possiblyTruncated = newValue }
  }
  var userRequestsTotalCount: Int? {
    get { userRequestsStatusStore.totalCount }
    set { userRequestsStatusStore.totalCount = newValue }
  }

  var page: NativePage {
    get { navigationStore.page }
    set { navigationStore.page = newValue }
  }
  var navigationBackStack: [NativeNavigationEntry] {
    get { navigationStore.navigationBackStack }
    set { navigationStore.navigationBackStack = newValue }
  }
  var projectDetailReturnContext: NativeProjectDetailReturnContext? {
    get { navigationStore.projectDetailReturnContext }
    set { navigationStore.projectDetailReturnContext = newValue }
  }
  var conversationScrollRequest: ConversationScrollRequest? {
    get { navigationStore.conversationScrollRequest }
    set { navigationStore.conversationScrollRequest = newValue }
  }
  var search: String {
    get { navigationStore.search }
    set { navigationStore.search = newValue }
  }
  var showSearch: Bool {
    get { navigationStore.showSearch }
    set { navigationStore.showSearch = newValue }
  }

  private var botDecisionRoutingRevision: UInt64 {
    var hasher = Hasher()
    hasher.combine(projectionRevision)
    hasher.combine(threads.count)
    for thread in threads {
      hasher.combine(thread.id)
      hasher.combine(thread.botId)
      hasher.combine(thread.requirementId)
      hasher.combine(thread.repoId)
      hasher.combine(thread.updatedAt.timeIntervalSinceReferenceDate)
    }
    return UInt64(bitPattern: Int64(hasher.finalize()))
  }

  func cachedPendingDecisionCards(forBot botId: String) -> [DetaillessInboxDedupeItem] {
    let revision = botDecisionRoutingRevision
    if cachedBotDecisionCardsRevision != revision {
      cachedBotDecisionCardsByBotId.removeAll(keepingCapacity: true)
      cachedBotDecisionCardsRevision = revision
    }
    if let cached = cachedBotDecisionCardsByBotId[botId] {
      return cached
    }
    let built = cachedPendingDecisionCards.filter {
      bot(for: $0.primaryRequest).id == botId
    }
    cachedBotDecisionCardsByBotId[botId] = built
    return built
  }
}
