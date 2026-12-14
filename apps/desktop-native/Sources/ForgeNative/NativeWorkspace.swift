import Combine
import ForgeExtensionHost
import Foundation
import SwiftUI

@MainActor
final class NativeWorkspace: ObservableObject {
  @Published var page: NativePage = .agent
  // Presentation mode only; does not own a second execution or project state.
  // 1A: cold start is Agent conversation, not the Zen workbench.
  @Published var zenMode = false
  @Published var zenScreen: ZenScreen = .board
  @Published var zenFocusedRequirementId: String?
  @Published var navigationBackStack: [NativeNavigationEntry] = []
  @Published var projectDetailReturnContext: NativeProjectDetailReturnContext?
  @Published var projects: [ForgeProject] = []
  @Published var projectsLoading = true
  @Published var projectsError: String?
  @Published var semanticProjects: [ForgeSemanticProject] = []
  @Published var semanticProjectsLoading = false
  @Published var semanticProjectsError: String?
  @Published var selectedProjectId: String?
  var semanticProjectListRequestGeneration = 0
  var projectListRequestGeneration = 0
  var workspaceRefreshRequestGeneration = 0
  var projectRepositoryRequestGeneration = 0
  @Published var projectRepositoryRefreshRevision = 0
  var planningPageRequestGeneration = 0
  @Published var repoId: String?
  @Published var checkoutId: String?
  @Published var threads: [ChatThread] = []
  @Published var selectedThreadId: String?
  @Published var conversationScrollRequest: ConversationScrollRequest?
  // Read/write through the selected ChatThread: one owner for both the
  // visible composer and its persisted draft across conversation switches.
  var draft: String {
    get { thread?.pendingDraft ?? "" }
    set {
      guard let index = threads.firstIndex(where: { $0.id == selectedThreadId }) else { return }
      let value = newValue.isEmpty ? nil : newValue
      guard threads[index].pendingDraft != value else { return }
      threads[index].pendingDraft = value
      scheduleComposerPersistence()
    }
  }
  var draftSaveTask: Task<Void, Never>?
  private func scheduleComposerPersistence() {
    draftSaveTask?.cancel()
    draftSaveTask = Task { @MainActor [weak self] in
      try? await Task.sleep(for: .milliseconds(400))
      guard !Task.isCancelled else { return }
      self?.persist()
    }
  }
  @Published var search = ""
  @Published var showSearch = false
  @Published var userRequests: [UserRequestDetail] = []
  @Published var userRequestsLoading = false
  var userRequestsRequestGeneration = 0
  var userRequestsLoadingRepoId: String?
  @Published var userRequestsError: String?
  @Published var userRequestsPossiblyTruncated = false
  @Published var userRequestsTotalCount: Int?
  @Published var busy = false
  @Published var agentProfileConsultingId: String?
  @Published var activeConversationId: String?
  var activeConversationGeneration = 0
  var activeApiTurn: ForgeApiTurn?
  var conversationScrollRevision = 0
  var knowledgeRecallPending = false
  var sessionRecalledThreadIds: Set<String> = []
  var activeKnowledgeRecall: Task<KnowledgeRecallDetail, Error>?
  var cancelRequestedBeforeTurn = false
  @Published var repositoryAccessMode = "request"
  @Published var repositoryAccessLoading = false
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
  @Published var checkoutRoot: URL?
  @Published var checkoutBranch: String?
  @Published var checkoutContextLoading = false

  var checkoutIsAvailable: Bool {
    checkoutId != nil && Self.checkoutPathIsGitWorktree(checkoutRoot)
  }
  @Published var agentChanges: AgentGitDiff?
  @Published var changesLoading = false
  var agentChangesRequestGeneration = 0
  var projectContextGeneration = 0
  let streamState = AgentStreamState()
  @Published var liveActivity: AgentLiveActivity? {
    didSet { streamState.liveActivity = liveActivity }
  }
  // Transient model deltas. Only a finished turn becomes canonical thread history.
  @Published var streamedAnswer = "" {
    didSet { streamState.streamedAnswer = streamedAnswer }
  }
  @Published var streamedReasoning = "" {
    didSet { streamState.streamedReasoning = streamedReasoning }
  }
  var connection: String {
    Self.connectionLabel(connectionStatus, loading: connectionLoading)
  }
  var runtimeLabel: String {
    Self.runtimeLabel(runtimeStatus, loading: runtimeLoading)
  }
  var runtimeDescription: String {
    Self.runtimeDescription(runtimeStatus, loading: runtimeLoading)
  }
  @Published var error: String?
  @Published var zenRefinementActive = false
  @Published var zenRefinementRound = 0
  var zenRefinementThreadId: String?
  var zenRefinementCancelRequested = false
  @Published var zenGitHubBoardItems: [ZenGitHubBoardItem] = []
  @Published var zenGitHubBoardConfigured: Bool?
  @Published var zenGitHubBoardTruncated = false
  @Published var zenGitHubBoardError: String?
  @Published var zenGitHubBoardLoading = false
  var zenGitHubBoardRequestGeneration = 0
  @Published var globalActivityRecords: [ForgeRecord] = []
  @Published var globalActivityLoading = false
  @Published var globalActivityError: String?
  @Published var records: [ForgeRecord] = []
  @Published var selectedRecord: String?
  @Published var recordDetail: SemanticRecordDetail?
  @Published var autopilotStatus: AutopilotStatusDetail?
  @Published var planningAutopilotStatuses: [String: AutopilotStatusDetail] = [:]
  @Published var planningAutopilotStatusError: String?
  // Unknown effects stay attached to their original Requirement and execution context.
  // Page/record invalidation must not erase an outcome that has not been read back.
  @Published var unresolvedAutopilotOutcomes: Set<AutopilotOutcomeContext> = []
  @Published var autopilotLoading = false
  var autopilotRequestGeneration = 0
  var autopilotControlPending = false
  @Published var detail = ""
  @Published var schedules: [ProjectScheduleDetail] = []
  @Published var schedulesReadLoading = false
  @Published var schedulesActionLoading = false
  var scheduleActionRepoId: String?
  var scheduleRequestGeneration = 0
  var schedulesLoading: Bool { schedulesReadLoading || schedulesActionLoading }
  @Published var plugins: [ProjectPluginDetail] = []
  @Published var pluginsLoading = false
  var pluginsRequestGeneration = 0
  @Published var runtimeStatus: RuntimeStatusDetail?
  @Published var runtimeDiagnostics: RuntimeDiagnosticsDetail?
  @Published var runtimeLoading = false
  @Published var connectionStatus: ControllerConnectionDetail?
  @Published var connectionLoading = false
  @Published var pluginManagement: [PluginManagementItem] = []
  @Published var pluginManagementLoading = false
  @Published var pluginManagementError: String?
  @Published var toolSurface: ToolSurfaceDetail?
  @Published var toolSurfaceLoading = false
  @Published var toolSurfaceError: String?
  @Published var agentExtensions: AgentExtensionInventory?
  @Published var agentExtensionsLoading = false
  @Published var agentExtensionsError: String?
  let extensionHost = ForgeExtensionHostCoordinator()
  @Published var extensionCatalogLoading = false
  @Published var pluginAuthorizationSnapshot: PluginAuthorizationSnapshot?
  @Published var pluginAuthorizationRequestedPluginId: String?
  @Published var pluginAuthorizationLoading = false
  @Published var pluginAuthorizationError: String?
  @Published var workflowCatalog: [WorkflowCatalogItem] = []
  @Published var eventRules: [EventAutomationRuleItem] = []
  @Published var workflowGovernanceLoading = false
  @Published var workflowGovernanceError: String?
  @Published var brokeredCredentials: [BrokeredCredentialConnectionItem] = []
  @Published var brokeredCredentialsLoading = false
  @Published var brokeredCredentialsError: String?
  @Published var securityScanReport: LocalSecurityScanReport?
  @Published var securityScanLoading = false
  @Published var securityScanError: String?
  @Published var knowledgeQuery = ""
  @Published var knowledgeResult: KnowledgeAuditDetail?
  @Published var knowledgeLoading = false
  var knowledgeSearchRequestGeneration = 0
  @Published var localApiSettings: LocalApiSettingsDetail?
  @Published var codexChatgptStatus: CodexChatgptStatus?
  @Published var codexChatgptChecking = false
  @Published var codexChatgptLoggingIn = false
  @Published var managedApiCredentials: [ManagedApiCredentialDetail] = []
  @Published var settingsLoading = false
  @Published var initialRefreshCompleted = false
  @Published var registeringProject = false
  @Published var projectRegistrationError: String?
  @Published var onboardingReturnToAgent = false
  let store: URL

  init(store: URL? = nil) {
    self.store =
      store
      ?? FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
      .appendingPathComponent("ForgeNative/conversations.json")
    if let bytes = try? Data(contentsOf: self.store),
      let snapshot = try? NativeWorkspaceStore.decode(bytes)
    {
      threads = Array(snapshot.threads.prefix(100))
      selectedProjectId = snapshot.selectedProjectId
      repoId = snapshot.repoId
      checkoutId = snapshot.checkoutId
      if let savedThreadId = snapshot.selectedThreadId,
        threads.contains(where: { $0.id == savedThreadId })
      {
        selectedThreadId = savedThreadId
      } else if snapshot.repoId == nil,
        let assistantMain =
          threads.first(where: { $0.repoId == nil && !$0.messages.isEmpty })
          ?? threads.first(where: { $0.repoId == nil })
      {
        selectedThreadId = assistantMain.id
      } else if let first = threads.first {
        selectedThreadId = first.id
      }
    }
    if threads.isEmpty {
      newThread()
    }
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
  var thread: ChatThread? { threads.first { $0.id == selectedThreadId } }
  var relevantUserRequests: [UserRequestDetail] {
    userRequests.filter { request in
      guard request.status == "pending" else { return false }
      if let targetRepoId = request.targetRepoId {
        return targetRepoId == repoId
      }
      return request.targetScopeKind == nil
    }
  }
  var canNavigateBack: Bool { !navigationBackStack.isEmpty }
  var navigationBackLabel: String? { navigationBackStack.last?.page.rawValue }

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
  var selectedProvider: String {
    let configuredDefault = localApiSettings?.defaultProvider ?? "api"
    let defaultProvider =
      configuredDefault == "api"
      ? (localApiSettings?.defaultApiProfile?.providerId ?? "api")
      : configuredDefault
    guard let provider = thread?.provider else { return defaultProvider }
    if provider == "api" {
      return localApiSettings?.defaultApiProfile?.providerId ?? "api"
    }
    if provider == "codex" { return defaultProvider }
    return provider
  }
  var selectedApiProfile: ApiProviderProfileDetail? {
    localApiSettings?.profile(providerId: selectedProvider)
  }
  var apiProfileReady: Bool {
    guard let profile = localApiSettings?.defaultApiProfile else { return false }
    return profile.endpointReady
      && !profile.model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }
  var selectedProviderReady: Bool {
    if selectedProvider == "codex_chatgpt" { return true }
    if selectedProvider.hasPrefix("api:") || selectedProvider == "api" {
      return selectedApiProfile?.endpointReady == true && !selectedApiModel.isEmpty
    }
    return selectedApiProfile?.endpointReady == true && !selectedApiModel.isEmpty
  }
  var readOnlyAnalysisProvider: String? {
    if Self.matchesExternalProvider(selectedProvider) && selectedProviderReady {
      return selectedProvider
    }
    if let profile = localApiSettings?.defaultApiProfile,
      profile.endpointReady,
      !profile.model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    {
      return profile.providerId
    }
    return nil
  }
  var isProjectOnlyConversation: Bool {
    guard let thread else { return false }
    return thread.projectId != nil && thread.repoId == nil
  }

  var agentOnboardingState: AgentOnboardingState {
    AgentOnboardingState.resolve(
      initialRefreshCompleted: initialRefreshCompleted,
      settingsLoading: settingsLoading,
      checkoutContextLoading: checkoutContextLoading,
      registeringProject: registeringProject,
      registrationError: projectRegistrationError,
      providerReady: selectedProviderReady,
      checkoutIsAvailable: checkoutIsAvailable,
      isProjectOnlyConversation: isProjectOnlyConversation,
      hasBoundRepo: thread?.repoId != nil,
      hasRegisteredProjects: !projects.isEmpty
    )
  }

  var agentWorkspaceStatusLabel: String {
    if busy { return "执行中" }
    if isProjectOnlyConversation { return "仅项目上下文" }
    if !selectedProviderReady {
      return "模型服务未配置"
    }
    if thread?.repoId == nil { return "未绑定项目" }
    if thread?.checkoutId == nil { return "缺少工作区" }
    if checkoutContextLoading { return "验证工作区" }
    if !checkoutIsAvailable { return "工作区不可用" }
    return "本地可执行"
  }

  var agentWorkspaceStatusDetail: String {
    if busy { return liveActivity?.lastActivity ?? "Agent 正在执行" }
    if isProjectOnlyConversation {
      if let reason = agentSendBlockReason {
        return "\(reason) 尚未关联本地工作区，无法执行代码操作。"
      }
      return "当前会话绑定到项目，可继续需求与计划对话；尚未关联本地工作区，无法执行代码操作。"
    }
    if !selectedProviderReady {
      return "模型服务尚未就绪；请检查 Provider、Endpoint、API Key 与模型配置。"
    }
    if thread?.repoId == nil { return "当前会话可以对话，但没有项目工作区，无法执行代码操作。" }
    if thread?.checkoutId == nil {
      return "当前会话关联了项目，但没有可用工作区；请重新选择项目后新建会话。"
    }
    if checkoutContextLoading { return "正在验证当前会话关联的工作区。" }
    if !checkoutIsAvailable {
      return "当前工作区不可用或缺少 Git 信息；请切换到有效工作区后再执行。"
    }
    return "本地模型服务和当前工作区已就绪；远程连接状态单独显示。"
  }

  // Single send-readiness boundary shared by the composer and send().
  // A projectless conversation remains valid; repository effects still
  // require the thread's bound checkout to pass physical verification.
  var agentSendBlockReason: String? {
    if busy { return "Agent 正在执行当前任务。" }
    guard let thread else { return "请先选择会话。" }
    if thread.readOnly == true {
      if !Self.readOnlyThreadMatchesContext(
        thread, repoId: repoId, checkoutId: checkoutId, projectId: selectedProjectId
      ) {
        return "分析工作区已变更，请重新开始分析。"
      }
      if !Self.matchesExternalProvider(selectedProvider) {
        return "只读分析会话需要可用的 API Provider。"
      }
    }
    if !Self.agentThreadMatchesContext(
      thread, repoId: repoId, checkoutId: checkoutId, projectId: selectedProjectId
    ) {
      return "当前会话绑定了其他项目或工作区。请切回原项目，或从当前项目新建会话。"
    }
    if thread.repoId != nil {
      if repositoryAccessLoading { return "正在更新项目权限，完成后即可发送。" }
      if thread.checkoutId == nil { return "当前会话缺少 checkout，请重新选择项目。" }
      if checkoutContextLoading { return "正在验证 checkout，完成后即可发送。" }
      if !checkoutIsAvailable { return "checkout 不可用，请切换到有效的工作区。" }
    }
    if let missingImage = pendingImageURLs.first(where: { url in
      var isDirectory: ObjCBool = false
      return !FileManager.default.fileExists(atPath: url.path, isDirectory: &isDirectory)
        || isDirectory.boolValue
    }) {
      return "图片已移动或删除，请移除后发送：\(missingImage.lastPathComponent)"
    }
    if let missingFile = pendingContextPaths.first(where: {
      resolveLocalContextFileURL(rootPath: checkoutRoot?.path, relativePath: $0) == nil
    }) {
      return "项目文件已移动或不在当前 checkout，请移除后发送：\(URL(fileURLWithPath:missingFile).lastPathComponent)"
    }
    if !selectedProviderReady {
      if Self.matchesExternalProvider(selectedProvider) {
        return "API Provider 未就绪，请检查 Profile、Endpoint、Key 和模型。"
      }
      return "模型服务未就绪，请先在设置中配置可用服务。"
    }
    if !pendingImageURLs.isEmpty && !selectedProviderSupportsImages {
      return "Forge Native Agent 暂不支持图片输入，请移除图片后发送。"
    }
    return nil
  }
  var selectedApiModel: String {
    let threadModel =
      thread?.provider == "codex"
      ? ""
      : (thread?.model?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "")
    if Self.matchesExternalProvider(selectedProvider) && !threadModel.isEmpty { return threadModel }
    if selectedProvider == "codex_chatgpt" { return "codex-chatgpt" }
    return selectedApiProfile?.model.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
  }
  var selectedProviderSupportsImages: Bool { false }
  var visibleThreads: [ChatThread] {
    let needle = search.trimmingCharacters(in: .whitespacesAndNewlines)
    return threads.filter { t in
      needle.isEmpty || t.title.localizedCaseInsensitiveContains(needle)
        || (t.pendingDraft?.localizedCaseInsensitiveContains(needle) == true)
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

  func addPendingImages(_ urls: [URL]) {
    guard selectedProviderSupportsImages else {
      self.error = "Forge Native Agent 暂不支持图片输入，请移除图片后发送。"
      return
    }
    let accepted = urls.filter { Self.agentImageExtensions.contains($0.pathExtension.lowercased()) }
    var merged = pendingImageURLs
    for url in accepted {
      let path = url.standardizedFileURL.path
      guard !merged.contains(where: { $0.standardizedFileURL.path == path }) else { continue }
      merged.append(url)
    }
    pendingImageURLs = Array(merged.prefix(4))
    self.error =
      accepted.count == urls.count && merged.count <= 4
      ? nil : "图片仅支持 PNG/JPEG/WebP/GIF，且最多 4 张。"
  }

  func removePendingImage(_ url: URL) {
    pendingImageURLs.removeAll { $0 == url }
  }

  func addPendingContextFiles(_ urls: [URL]) {
    guard let checkoutRoot else {
      self.error = "当前会话没有可用的 checkout 文件上下文。"
      return
    }
    let root = checkoutRoot.resolvingSymlinksInPath().standardizedFileURL
    let rootPrefix = root.path.hasSuffix("/") ? root.path : root.path + "/"
    var accepted: [String] = []
    for url in urls {
      let resolved = url.resolvingSymlinksInPath().standardizedFileURL
      var isDirectory: ObjCBool = false
      guard FileManager.default.fileExists(atPath: resolved.path, isDirectory: &isDirectory),
        !isDirectory.boolValue, resolved.path.hasPrefix(rootPrefix)
      else { continue }
      let relative = String(resolved.path.dropFirst(rootPrefix.count))
      guard !relative.isEmpty, !accepted.contains(relative) else { continue }
      accepted.append(relative)
    }
    var merged = pendingContextPaths
    for path in accepted where !merged.contains(path) { merged.append(path) }
    pendingContextPaths = Array(merged.prefix(8))
    self.error =
      accepted.count == urls.count && merged.count <= 8
      ? nil : "文件上下文仅支持当前 checkout 内的文件，且最多 8 个。"
  }

  func addDroppedAttachments(_ urls: [URL]) {
    let images = urls.filter { Self.agentImageExtensions.contains($0.pathExtension.lowercased()) }
    let files = urls.filter { !Self.agentImageExtensions.contains($0.pathExtension.lowercased()) }
    var issues: [String] = []
    if !images.isEmpty {
      addPendingImages(images)
      if let error { issues.append(error) }
    }
    if !files.isEmpty {
      addPendingContextFiles(files)
      if let error { issues.append(error) }
    }
    self.error = issues.isEmpty ? nil : Array(Set(issues)).sorted().joined(separator: " ")
  }

  func removePendingContextPath(_ path: String) {
    pendingContextPaths.removeAll { $0 == path }
  }

  func prepareCommand(_ command: AgentCommandExtensionItem) {
    guard !rejectConversationMutationDuringZenRefinement() else { return }
    guard !busy else {
      self.error = "请先停止正在运行的会话。"
      return
    }
    guard currentAgentCommands.contains(where: { $0.id == command.id }) else {
      self.error = "这个 Command 已不在当前扩展目录，请刷新后重试。"
      return
    }
    guard
      let nextDraft = Self.preparedCommandDraft(
        commandName: command.name,
        currentDraft: draft
      )
    else {
      self.error = "输入框已包含一个 Command；请先发送或清空后再选择。"
      return
    }
    draft = nextDraft
    self.error = nil
  }

  func toggleSelectedSkill(_ skillId: String) {
    guard !rejectConversationMutationDuringZenRefinement() else { return }
    guard !busy else {
      self.error = "请先停止正在运行的会话。"
      return
    }
    guard agentExtensions?.skills.contains(where: { $0.id == skillId }) == true else {
      self.error = "这个 Skill 已不在当前扩展目录，请刷新后重新选择。"
      return
    }
    var selected = selectedSkillIds
    if let index = selected.firstIndex(of: skillId) {
      selected.remove(at: index)
    } else {
      guard selected.count < 4 else {
        self.error = "当前会话最多启用 4 个 Skill。"
        return
      }
      selected.append(skillId)
    }
    selectedSkillIds = selected
    self.error = nil
  }

}
