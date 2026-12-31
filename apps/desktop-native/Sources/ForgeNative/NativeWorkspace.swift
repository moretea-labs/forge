import Combine
import ForgeExtensionHost
import Foundation
import SwiftUI

@MainActor
final class NativeWorkspace: ObservableObject {
  // Presentation mode only; does not own a second execution or project state.
  // 1A: cold start is Agent conversation, not the Zen workbench.
  let zenStore = ZenAndRecordsStore()
  let navigationStore = NavigationAndSearchStore()
  let projectCatalogStore = ProjectCatalogStore()
  @Published var projects: [ForgeProject] = [] { didSet { projectionRevision &+= 1 } }
  @Published var semanticProjects: [ForgeSemanticProject] = [] {
    didSet { projectionRevision &+= 1 }
  }
  @Published var selectedProjectId: String? { didSet { projectionRevision &+= 1 } }
  var semanticProjectListRequestGeneration = 0
  var projectListRequestGeneration = 0
  var workspaceRefreshRequestGeneration = 0
  var projectRepositoryRequestGeneration = 0
  var planningPageRequestGeneration = 0
  @Published var repoId: String? { didSet { projectionRevision &+= 1 } }
  @Published var checkoutId: String?
  @Published var bots: [ForgeBotProfile] = [] { didSet { projectionRevision &+= 1 } }
  @Published var selectedBotId: String = ForgeBotProfile.defaultId
  @Published var threads: [ChatThread] = []
  @Published var selectedThreadId: String?
  let composerState = ForgeComposerState()
  // Read/write through composerState so typing never mutates `@Published var threads`.
  var draft: String {
    get { composerState.text }
    set {
      guard composerState.text != newValue else { return }
      composerState.text = newValue
      scheduleComposerPersistence()
    }
  }
  var draftSaveTask: Task<Void, Never>?
  static var persistenceSequenceClock: UInt64 = 0
  var lastPersistenceTask: Task<Void, Never>?
  var loadedThreadIds: Set<String> = []
  var threadAccessOrder: [String] = []
  var dirtyThreadIds: Set<String> = []
  var deletedThreadIds: Set<String> = []
  var projectionRevision: UInt64 = 0
  private var cachedPendingDecisionCardsRevision: UInt64 = .max
  private var cachedPendingDecisionCardsStorage: [DetaillessInboxDedupeItem] = []
  private var cachedScopedActivityRevision: UInt64 = .max
  private var cachedScopedActivityStorage: [DetaillessActivityItem] = []
  var cachedBotDecisionCardsRevision: UInt64 = .max
  var cachedBotDecisionCardsByBotId: [String: [DetaillessInboxDedupeItem]] = [:]

  private func scheduleComposerPersistence() {
    draftSaveTask?.cancel()
    draftSaveTask = Task { @MainActor [weak self] in
      try? await Task.sleep(for: .milliseconds(400))
      guard !Task.isCancelled, let self else { return }
      self.draftSaveTask = nil
      let snapshot = self.makePersistenceSnapshot(includeDirtyMessages: false)
      self.enqueuePersistenceSnapshot(snapshot, surfaceErrors: false)
    }
  }
  let userRequestsStatusStore = UserRequestsStatusStore()
  var userRequestsRequestGeneration = 0
  var userRequestsLoadingRepoId: String?
  let executionRegistry = ExecutionSessionRegistry()
  private var executionRegistrySyncCancellable: AnyCancellable?
  var activeConversationGeneration = 0
  var conversationScrollRevision = 0
  var sessionRecalledThreadIds: Set<String> = []
  var repositoryAccessRequestGeneration = 0
  var pendingImageURLs: [URL] {
    get { (thread?.pendingImagePaths ?? []).map { URL(fileURLWithPath: $0) } }
    set {
      guard let index = threads.firstIndex(where: { $0.id == selectedThreadId }) else { return }
      let paths = newValue.map { $0.standardizedFileURL.path }
      let value = paths.isEmpty ? nil : paths
      guard threads[index].pendingImagePaths != value else { return }
      threads[index].pendingImagePaths = value
      scheduleComposerPersistence()
    }
  }
  var pendingContextPaths: [String] {
    get { thread?.pendingContextPaths ?? [] }
    set {
      guard let index = threads.firstIndex(where: { $0.id == selectedThreadId }) else { return }
      let value = newValue.isEmpty ? nil : newValue
      guard threads[index].pendingContextPaths != value else { return }
      threads[index].pendingContextPaths = value
      scheduleComposerPersistence()
    }
  }
  var selectedSkillIds: [String] {
    get { thread?.selectedSkillIds ?? [] }
    set {
      guard let index = threads.firstIndex(where: { $0.id == selectedThreadId }) else { return }
      let value = newValue.isEmpty ? nil : Array(newValue.prefix(4))
      guard threads[index].selectedSkillIds != value else { return }
      threads[index].selectedSkillIds = value
      threads[index].updatedAt = Date()
      persist()
    }
  }
  let gitContextStore = GitContextStore()

  var checkoutIsAvailable: Bool {
    checkoutId != nil && gitContextStore.checkoutRootIsGitWorktree
  }
  var agentChangesRequestGeneration: Int {
    get { gitContextStore.agentChangesRequestGeneration }
    set { gitContextStore.agentChangesRequestGeneration = newValue }
  }
  var projectContextGeneration = 0
  var streamState: AgentStreamState { executionRegistry.streamState(for: selectedThreadId) }
  func streamState(for threadId: String?) -> AgentStreamState {
    executionRegistry.streamState(for: threadId)
  }
  var busy: Bool { isSelectedThreadBusy }
  var isSelectedThreadBusy: Bool { executionRegistry.isRunning(threadId: selectedThreadId) }
  var hasAnyRunningExecution: Bool { executionRegistry.hasAnyRunning }
  var runningThreadIds: Set<String> { executionRegistry.runningThreadIds }
  var runningBotIds: Set<String> { executionRegistry.runningBotIds }
  var activeConversationId: String? {
    if let selectedThreadId, executionRegistry.isRunning(threadId: selectedThreadId) {
      return selectedThreadId
    }
    return executionRegistry.runningThreadIds.first
  }
  func isThreadRunning(_ threadId: String?) -> Bool {
    executionRegistry.isRunning(threadId: threadId)
  }
  func isBotRunning(_ botId: String) -> Bool {
    executionRegistry.isBotRunning(botId)
  }
  typealias BotFollowUpItem = ForgeBotFollowUpItem
  var draftsByBotId: [String: String] = [:]

  var activePendingBotFollowUps: [BotFollowUpItem] {
    guard let threadId = selectedThreadId else { return [] }
    return pendingBotFollowUps.filter { $0.botId == selectedBotId && $0.threadId == threadId }
  }

  func pendingBotFollowUps(forBot botId: String, threadId: String?) -> [BotFollowUpItem] {
    executionRegistry.pendingFollowUps(forBot: botId, threadId: threadId)
  }

  @discardableResult
  func cancelPendingBotFollowUp(id: UUID) -> BotFollowUpItem? {
    executionRegistry.removePendingFollowUp(id: id)
  }

  @discardableResult
  func editPendingBotFollowUp(id: UUID) -> String? {
    guard let removed = executionRegistry.removePendingFollowUp(id: id) else { return nil }
    let existing = composerState.text.trimmingCharacters(in: .whitespacesAndNewlines)
    composerState.text = existing.isEmpty ? removed.text : "\(existing)\n\(removed.text)"
    composerState.requestFocus()
    return removed.text
  }

  var isActiveThreadBusy: Bool { isSelectedThreadBusy }

  var connection: String {
    Self.connectionLabel(connectionStatus, loading: connectionLoading)
  }
  var runtimeLabel: String {
    Self.runtimeLabel(runtimeStatus, loading: runtimeLoading)
  }
  var runtimeDescription: String {
    Self.runtimeDescription(runtimeStatus, loading: runtimeLoading)
  }
  enum ComposerErrorKind: Equatable {
    case pendingLockUnconfirmed
    case billingOrAuth
    case providerOrQuota
  }
  @Published var error: String?
  // Written alongside `error` on @MainActor, so it intentionally avoids adding a
  // new @Published property to NativeWorkspace (preserving the architecture ratchet).
  var errorKind: ComposerErrorKind?
  var zenRefinementThreadId: String?
  var zenRefinementCancelRequested = false
  @Published var records: [ForgeRecord] = [] { didSet { projectionRevision &+= 1 } }
  let globalActivityStore = GlobalActivityStore()
  let automationStore = AutomationWorkspaceStore()
  var autopilotRequestGeneration = 0
  var autopilotControlPending = false
  var scheduleActionRepoId: String? {
    get { automationStore.scheduleActionRepoId }
    set { automationStore.scheduleActionRepoId = newValue }
  }
  var scheduleRequestGeneration: Int {
    get { automationStore.scheduleRequestGeneration }
    set { automationStore.scheduleRequestGeneration = newValue }
  }
  var schedulesLoading: Bool { schedulesReadLoading || schedulesActionLoading }
  var pluginsRequestGeneration = 0
  let runtimeStore = RuntimeConnectionStore()
  let extensionsStore = ExtensionsWorkspaceStore()
  let extensionHost = ForgeExtensionHostCoordinator()
  let governanceStore = WorkflowGovernanceStore()
  let runtimeBotControlStore = RuntimeBotControlStore()
  let knowledgeStore = KnowledgeWorkspaceStore()
  var knowledgeSearchRequestGeneration: Int {
    get { knowledgeStore.searchRequestGeneration }
    set { knowledgeStore.searchRequestGeneration = newValue }
  }
  let settingsStore = SettingsWorkspaceStore()
  let store: URL

  init(store: URL? = nil) {
    if let store {
      self.store = store
    } else if ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil
      || ProcessInfo.processInfo.environment["XCTestBundlePath"] != nil
      || NSClassFromString("XCTestCase") != nil
    {
      self.store = FileManager.default.temporaryDirectory
        .appendingPathComponent("forge-native-test-\(UUID().uuidString)/conversations.json")
    } else {
      self.store = FileManager.default
        .urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("ForgeNative/conversations.json")
    }
    hydrateExtensionCatalogCacheIfAvailable()
    executionRegistrySyncCancellable = executionRegistry.$runningThreadIds
      .removeDuplicates()
      .dropFirst()
      .sink { [weak self] _ in
        self?.objectWillChange.send()
      }
    var startupRecoveryError: String?
    if let loaded = ThreadStorageEngine.loadInitial(from: self.store) {
      startupRecoveryError = loaded.recoveryErrorMessage
      let savedThreads = Array(loaded.threads.prefix(ThreadStorageEngine.maxRetainedThreads))
      let extraOverflowIds = Set(
        loaded.threads.dropFirst(ThreadStorageEngine.maxRetainedThreads).map(\.id))
      let allPrunedIds = loaded.prunedOverflowThreadIds.union(extraOverflowIds)
      let interruptedIds = savedThreads.filter { $0.pendingClientTurn != nil }.map(\.id)
      let interrupted = !interruptedIds.isEmpty
      threads = Self.recoverPendingClientTurns(savedThreads)
      loadedThreadIds = loaded.loadedThreadIds
      selectedProjectId = loaded.selectedProjectId
      repoId = loaded.repoId
      checkoutId = loaded.checkoutId
      selectedThreadId = loaded.selectedThreadId
      bots = loaded.bots.map { $0.restoringDefaultName() }
      if let savedBotId = loaded.selectedBotId, bots.contains(where: { $0.id == savedBotId }) {
        selectedBotId = savedBotId
      }
      if loaded.migratedFromLegacy {
        dirtyThreadIds.formUnion(threads.map(\.id))
      }
      if interrupted {
        dirtyThreadIds.formUnion(interruptedIds)
      }
      if !allPrunedIds.isEmpty {
        deletedThreadIds.formUnion(allPrunedIds)
      }
      if interrupted || loaded.migratedFromLegacy || !allPrunedIds.isEmpty { persist() }
    }
    if bots.isEmpty {
      bots = [
        ForgeBotProfile(
          id: ForgeBotProfile.defaultId,
          name: ForgeBotProfile.defaultName,
          mascotStyleRaw: ForgeMascotStore.shared.style.rawValue
        )
      ]
    }
    if !bots.contains(where: { $0.id == selectedBotId }), let firstBot = bots.first {
      selectedBotId = firstBot.id
    }
    for idx in threads.indices where threads[idx].botId == nil {
      threads[idx].botId = ForgeBotProfile.defaultId
    }
    if threads.isEmpty {
      newThread(botId: selectedBotId)
    } else if let current = threads.first(where: { $0.id == selectedThreadId }),
      let threadBotId = current.botId,
      bots.contains(where: { $0.id == threadBotId })
    {
      selectedBotId = threadBotId
    }
    if let startupRecoveryError {
      self.error = startupRecoveryError
    }
    composerState.text = threads.first(where: { $0.id == selectedThreadId })?.pendingDraft ?? ""
    // 1A: empty/bootstrap store opens Agent with the draft thread selected.
    page = .agent
    zenMode = false
  }

  var project: ForgeProject? { projects.first { $0.repoId == repoId } }
  var semanticProject: ForgeSemanticProject? {
    semanticProjects.first { $0.projectId == selectedProjectId }
  }
  var projectRepositoryId: String? {
    guard let repoId, let semanticProject,
      semanticProject.repositoryIds.contains(repoId)
    else { return nil }
    return repoId
  }
  var thread: ChatThread? {
    guard var item = threads.first(where: { $0.id == selectedThreadId }) else { return nil }
    item.pendingDraft = composerState.text.isEmpty ? nil : composerState.text
    return item
  }

  var cachedPendingDecisionCards: [DetaillessInboxDedupeItem] {
    if cachedPendingDecisionCardsRevision != projectionRevision {
      cachedPendingDecisionCardsStorage = DetaillessInboxProjectionEngine.build(
        from: userRequests,
        includeResolved: false
      )
      cachedPendingDecisionCardsRevision = projectionRevision
    }
    return cachedPendingDecisionCardsStorage
  }

  var cachedScopedActivityItems: [DetaillessActivityItem] {
    if cachedScopedActivityRevision != projectionRevision {
      cachedScopedActivityStorage = DetaillessActivityProjectionEngine.build(
        records: records,
        autopilotStatuses: planningAutopilotStatuses,
        projectName: semanticProject?.displayName ?? project?.displayName
      )
      cachedScopedActivityRevision = projectionRevision
    }
    return cachedScopedActivityStorage
  }
  var activeBot: ForgeBotProfile {
    bots.first(where: { $0.id == selectedBotId })
      ?? bots.first
      ?? ForgeBotProfile(
        id: ForgeBotProfile.defaultId,
        name: ForgeBotProfile.defaultName,
        mascotStyleRaw: ForgeMascotStore.shared.style.rawValue
      )
  }
  var activeBotMascotStyle: ForgeBotMascotStyle { activeBot.mascotStyle }

  var relevantUserRequests: [UserRequestDetail] {
    Self.relevantUserRequestRows(userRequests, repoId: repoId)
  }
  var canNavigateBack: Bool { !navigationBackStack.isEmpty }
  var navigationBackLabel: String? { navigationBackStack.last?.page.title }

  func clearProjectDetailReturnContext() {
    guard let context = projectDetailReturnContext else { return }
    projectDetailReturnContext = nil
    if let index = navigationBackStack.lastIndex(of: context.sourceEntry) {
      navigationBackStack.removeSubrange(index...)
    }
  }

  func restoreProjectDetailSource() -> NativeProjectDetailReturnContext? {
    guard let context = projectDetailReturnContext else { return nil }
    let target = context.sourceEntry
    let threadChanged = target.threadId != selectedThreadId
    let contextChanged =
      selectedProjectId != target.projectId
      || repoId != target.repoId
      || checkoutId != target.checkoutId
    if zenRefinementActive && (threadChanged || contextChanged) {
      _ = rejectConversationMutationDuringZenRefinement()
      return nil
    }
    clearProjectDetailReturnContext()
    restoreNavigationEntry(target)
    return context
  }

  var currentNavigationEntry: NativeNavigationEntry {
    let isZenWorkbench = zenMode && [.requirement, .plan].contains(page)
    return NativeNavigationEntry(
      page: page,
      threadId: selectedThreadId,
      recordId: [.requirement, .plan].contains(page) ? selectedRecord : nil,
      projectId: selectedProjectId,
      repoId: repoId,
      checkoutId: checkoutId,
      zenMode: isZenWorkbench,
      zenScreen: isZenWorkbench ? zenScreen : .board,
      focusedRequirementId: isZenWorkbench ? zenFocusedRequirementId : nil
    )
  }

  func pushNavigationOrigin(force: Bool = false) {
    let entry = currentNavigationEntry
    guard force || navigationBackStack.last != entry else { return }
    navigationBackStack.append(entry)
    if navigationBackStack.count > 24 {
      navigationBackStack.removeFirst(navigationBackStack.count - 24)
    }
  }
  var visibleThreads: [ChatThread] {
    let needle = search.trimmingCharacters(in: .whitespacesAndNewlines)
    return threads.filter { t in
      let effectiveDraft =
        (t.id == selectedThreadId)
        ? (composerState.text.isEmpty ? nil : composerState.text)
        : t.pendingDraft
      return needle.isEmpty || t.title.localizedCaseInsensitiveContains(needle)
        || (effectiveDraft?.localizedCaseInsensitiveContains(needle) == true)
        || t.messages.contains { message in
          message.text.localizedCaseInsensitiveContains(needle)
            || (message.attachmentNames ?? []).contains {
              $0.localizedCaseInsensitiveContains(needle)
            }
            || (message.attachmentPaths ?? []).contains {
              URL(fileURLWithPath: $0).lastPathComponent.localizedCaseInsensitiveContains(needle)
            }
            || (message.contextPaths ?? []).contains { $0.localizedCaseInsensitiveContains(needle) }
            || (message.activityEvents ?? []).contains { event in
              event.label.localizedCaseInsensitiveContains(needle)
                || (event.detail?.localizedCaseInsensitiveContains(needle) == true)
            }
        }
    }.sorted { $0.updatedAt > $1.updatedAt }
  }
  func invalidateProjectContextRequests() {
    projectContextGeneration &+= 1
    invalidateKnowledgeSearchRequests()
    invalidateAutopilotRequests()
  }

  func projectContextRequestIsCurrent(generation: Int, sourceThreadId: String?) -> Bool {
    projectContextGeneration == generation
      && selectedThreadId == sourceThreadId
      && !busy
  }
}
