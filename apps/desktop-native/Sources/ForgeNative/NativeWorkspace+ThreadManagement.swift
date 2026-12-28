import Combine
import ForgeExtensionHost
import Foundation
import SwiftUI

@MainActor
extension NativeWorkspace {
  nonisolated static func isStaleBlankThread(_ thread: ChatThread) -> Bool {
    !thread.hasMessages
      && thread.pendingDraft?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty != false
      && (thread.pendingImagePaths ?? []).isEmpty
      && (thread.pendingContextPaths ?? []).isEmpty
      && thread.title == L10n.t("chat.model.newSession")
      && thread.requirementId == nil
      && thread.planId == nil
      && thread.readOnly != true
      && thread.repoId == nil
  }

  func ensureThreadLoaded(_ id: String) {
    threadAccessOrder.removeAll { $0 == id }
    threadAccessOrder.append(id)

    if !loadedThreadIds.contains(id),
      let index = threads.firstIndex(where: { $0.id == id })
    {
      if let messages = ThreadStorageEngine.loadMessages(threadId: id, storeURL: store) {
        threads[index].messages = messages
        threads[index].cachedMessageCount = messages.count
        loadedThreadIds.insert(id)
      } else if (threads[index].cachedMessageCount ?? 0) == 0 {
        loadedThreadIds.insert(id)
      }
    }

    let maxLoadedThreadsInMemory = 12
    if loadedThreadIds.count > maxLoadedThreadsInMemory {
      for candidateId in threadAccessOrder {
        guard loadedThreadIds.count > maxLoadedThreadsInMemory else { break }
        guard candidateId != selectedThreadId,
          !executionRegistry.isRunning(threadId: candidateId),
          !dirtyThreadIds.contains(candidateId),
          let idx = threads.firstIndex(where: { $0.id == candidateId }),
          threads[idx].pendingClientTurn == nil
        else { continue }
        threads[idx].cachedMessageCount = threads[idx].messages.count
        if let lastText = threads[idx].messages.last?.text.trimmingCharacters(
          in: .whitespacesAndNewlines),
          !lastText.isEmpty
        {
          threads[idx].cachedLastMessagePreview = String(lastText.prefix(120))
        }
        threads[idx].messages = []
        loadedThreadIds.remove(candidateId)
        executionRegistry.removeIdleStreamState(for: candidateId)
      }
    }
  }

  func syncActiveComposerDraftToSelectedThread() {
    guard let currentId = selectedThreadId,
      let index = threads.firstIndex(where: { $0.id == currentId })
    else { return }
    let value = composerState.text.isEmpty ? nil : composerState.text
    if threads[index].pendingDraft != value {
      threads[index].pendingDraft = value
    }
  }

  // Persistence methods live in `NativeWorkspace+Persistence.swift` and serialize
  // all disk I/O off `@MainActor` via `ThreadPersistenceActor`.
  func newThread(
    provider providerOverride: String? = nil,
    requirementId: String? = nil,
    planId: String? = nil,
    readOnly: Bool = false,
    taskBinding: GlobalTaskConversationBinding? = nil,
    botId: String? = nil,
    switchToAgentPage: Bool = true
  ) {
    guard !rejectConversationMutationDuringZenRefinement() else { return }
    let resolvedBotId = botId ?? selectedBotId
    let targetBot = bots.first(where: { $0.id == resolvedBotId }) ?? activeBot
    let botProvider = targetBot.defaultProvider?.trimmingCharacters(in: .whitespacesAndNewlines)
    let requestedProvider =
      providerOverride
      ?? (botProvider?.isEmpty == false ? botProvider : nil)
      ?? localApiSettings?.defaultProvider
      ?? "api"
    let provider =
      (requestedProvider == "codex" || requestedProvider == "api")
      ? (localApiSettings?.defaultApiProfile?.providerId ?? "api")
      : requestedProvider
    let profile = localApiSettings?.profile(providerId: provider)
    let botModel = targetBot.defaultModel?.trimmingCharacters(in: .whitespacesAndNewlines)
    let resolvedModel =
      provider == "codex_chatgpt"
      ? "codex-chatgpt"
      : ((botModel?.isEmpty == false
        && (providerOverride == nil || providerOverride == targetBot.defaultProvider))
        ? botModel
        : profile?.model)
    let resolvedRepoId: String? =
      taskBinding?.repositoryId
      ?? repoId
      ?? (targetBot.defaultRepoId.flatMap { candidate in
        projects.contains(where: { $0.repoId == candidate }) ? candidate : nil
      })
    let resolvedProjectId: String? =
      taskBinding?.projectId
      ?? selectedProjectId
      ?? resolvedRepoId.flatMap { rId in
        semanticProjects.first(where: { $0.repositoryIds.contains(rId) })?.projectId
      }
    let item = ChatThread(
      botId: resolvedBotId,
      repoId: resolvedRepoId,
      checkoutId: taskBinding == nil ? checkoutId : taskBinding?.checkoutId,
      projectId: resolvedProjectId,
      requirementId: taskBinding?.requirementId ?? requirementId,
      planId: planId,
      canonicalTaskBinding: taskBinding == nil ? nil : true,
      readOnly: readOnly ? true : nil,
      readOnlyRepoId: readOnly ? repoId : nil,
      readOnlyCheckoutId: readOnly ? checkoutId : nil,
      provider: provider,
      model: resolvedModel
    )
    threads.insert(item, at: 0)
    loadedThreadIds.insert(item.id)
    dirtyThreadIds.insert(item.id)
    // A new conversation must be immediately visible, even when launched
    // with ⌘N while an unrelated search query is active.
    showSearch = false
    search = ""
    if switchToAgentPage && page != .agent { pushNavigationOrigin() }
    zenMode = false
    activateThreadContext(item)
    if switchToAgentPage { page = .agent }
    error = nil
    persist()
  }
  func newThreadForRequirement(_ requirementId: String) {
    newThread(requirementId: requirementId)
  }
  func newThreadForPlan(_ plan: PlanRecordDetail) {
    newThread(requirementId: plan.requirementId, planId: plan.planId)
  }

  func bindCurrentThreadPlanningContext(
    requirementId: String?, planId: String?, projectId: String? = nil, repoId: String? = nil
  ) {
    guard !rejectConversationMutationDuringZenRefinement() else { return }
    guard !isActiveThreadBusy else {
      self.error = L10n.t("workspace.thread.stopBeforeChangePlanContext")
      return
    }
    guard let index = threads.firstIndex(where: { $0.id == selectedThreadId }) else { return }
    if requirementId != nil || planId != nil,
      threads[index].projectId != projectId || threads[index].repoId != repoId
    {
      self.error = L10n.t("workspace.thread.belongsToOtherProject")
      return
    }
    let requirement = requirementId?.trimmingCharacters(in: .whitespacesAndNewlines)
    let plan = planId?.trimmingCharacters(in: .whitespacesAndNewlines)
    threads[index].requirementId = requirement?.isEmpty == false ? requirement : nil
    threads[index].planId = plan?.isEmpty == false ? plan : nil
    threads[index].canonicalTaskBinding = nil
    threads[index].updatedAt = Date()
    persist()
    self.error = nil
  }

  func clearCurrentThreadPlanningContext() {
    bindCurrentThreadPlanningContext(requirementId: nil, planId: nil)
  }

  func useKnowledgeInCurrentConversation(
    _ memory: KnowledgeMemoryDetail, expectedThreadId: String? = nil
  ) {
    if let expectedThreadId, expectedThreadId != selectedThreadId {
      self.error = L10n.t("workspace.thread.sessionSwitchedReselectMemory")
      return
    }
    guard !rejectConversationMutationDuringZenRefinement() else { return }
    guard !isActiveThreadBusy else {
      self.error = L10n.t("workspace.thread.stopBeforeAddMemoryContext")
      return
    }
    let text = memory.canonicalText.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty else { return }
    let addition = L10n.t("workspace.thread.continueWithMemoryPrompt", "\(text)")
    if draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      draft = addition
    } else if !draft.contains(text) {
      draft += "\n\n" + addition
    }
    if page != .agent { show(.agent) }
    self.error = nil
  }
  func activateThreadContext(
    _ item: ChatThread,
    refreshProjectContext: Bool = true,
    scrollToMessageId: String? = nil
  ) {
    let projectChanged = item.projectId != selectedProjectId
    let contextChanged = item.repoId != repoId || item.checkoutId != checkoutId || projectChanged
    if item.repoId != repoId { invalidateRepositoryAccessRequests() }
    invalidateProjectContextRequests()
    selectedProjectId = item.projectId
    conversationScrollRevision += 1
    let targetMessageId = scrollToMessageId.flatMap { target in
      item.messages.contains(where: { $0.id == target }) ? target : nil
    }
    conversationScrollRequest = ConversationScrollRequest(
      revision: conversationScrollRevision,
      threadId: item.id,
      messageId: targetMessageId
    )
    let switchingThread = selectedThreadId != item.id
    if switchingThread { syncActiveComposerDraftToSelectedThread() }
    selectedThreadId = item.id
    if switchingThread {
      let nextDraft = item.pendingDraft ?? ""
      if composerState.text != nextDraft { composerState.text = nextDraft }
    }
    invalidateAgentChangesRequests(clearSnapshot: contextChanged || refreshProjectContext)
    if contextChanged || refreshProjectContext {
      checkoutRoot = nil
      checkoutBranch = nil
    }
    checkoutContextLoading =
      refreshProjectContext
      && item.repoId != nil
      && (contextChanged || checkoutRoot == nil)
    if let boundRepoId = item.repoId {
      repoId = boundRepoId
      checkoutId = item.checkoutId
      if refreshProjectContext && (contextChanged || checkoutRoot == nil) {
        Task { await refreshProject() }
      }
    } else {
      repoId = nil
      checkoutId = nil
      agentChanges = nil
      checkoutRoot = nil
      checkoutBranch = nil
      checkoutContextLoading = false
      repositoryAccessMode = "request"
    }
  }

  @discardableResult
  func duplicateThread(_ id: String) -> String? {
    guard !rejectConversationMutationDuringZenRefinement() else { return nil }
    ensureThreadLoaded(id)
    guard !executionRegistry.isRunning(threadId: id),
      let source = threads.first(where: { $0.id == id })
    else {
      if executionRegistry.isRunning(threadId: id) {
        error = L10n.t("workspace.composer.stopRunningSessionFirst")
      }
      return nil
    }
    guard source.pendingClientTurn == nil else {
      error = L10n.t("workspace.thread.cannotDuplicateRunning")
      return nil
    }
    var copy = source
    copy.id = UUID().uuidString
    copy.messages = source.messages.map { message in
      var cloned = message
      cloned.id = UUID().uuidString
      return cloned
    }
    copy.title = String(source.title.prefix(76)) + L10n.t("workspace.thread.copySuffix")
    if copy.provider == "codex" {
      let fallback = localApiSettings?.defaultProvider ?? "api"
      let migratedProvider =
        fallback == "api"
        ? (localApiSettings?.defaultApiProfile?.providerId ?? "api")
        : fallback
      copy.provider = migratedProvider
      copy.model = localApiSettings?.profile(providerId: migratedProvider)?.model
    }
    copy.updatedAt = Date()
    threads.insert(copy, at: 0)
    loadedThreadIds.insert(copy.id)
    dirtyThreadIds.insert(copy.id)
    showSearch = false
    search = ""
    if page != .agent { pushNavigationOrigin() }
    activateThreadContext(copy)
    zenMode = false
    page = .agent
    error = nil
    persist()
    return copy.id
  }

  nonisolated static func canNavigateToActiveConversation(
    requestedThreadId: String, selectedThreadId: String?, activeConversationId: String?
  ) -> Bool {
    requestedThreadId == selectedThreadId && requestedThreadId == activeConversationId
  }

  func selectThread(_ id: String, messageId: String? = nil) {
    guard
      Self.zenRefinementAllowsThreadSelection(
        refinementActive: zenRefinementActive, refinementThreadId: zenRefinementThreadId,
        requestedThreadId: id
      )
    else {
      _ = rejectConversationMutationDuringZenRefinement()
      return
    }
    if zenRefinementActive { return }
    ensureThreadLoaded(id)
    guard let item = threads.first(where: { $0.id == id }) else { return }
    let threadBotId = item.botId ?? ForgeBotProfile.defaultId
    if bots.contains(where: { $0.id == threadBotId }), selectedBotId != threadBotId {
      syncActiveComposerDraftToSelectedThread()
      draftsByBotId[selectedBotId] = composerState.text
      selectedBotId = threadBotId
    }
    if page != .agent { pushNavigationOrigin() }
    activateThreadContext(
      item,
      refreshProjectContext: !executionRegistry.isRunning(threadId: id),
      scrollToMessageId: messageId
    )
    zenMode = false
    page = .agent
    error = nil
    persist()
  }

  func consumeConversationScrollRequest(_ request: ConversationScrollRequest) {
    guard conversationScrollRequest == request else { return }
    conversationScrollRequest = nil
  }

  func selectThreadProvider(_ value: String) {
    guard !rejectConversationMutationDuringZenRefinement() else { return }
    guard !isActiveThreadBusy, matchesProvider(value),
      let index = threads.firstIndex(where: { $0.id == selectedThreadId })
    else { return }
    if threads[index].readOnly == true && !Self.matchesExternalProvider(value) {
      self.error = L10n.t("workspace.thread.readOnlyApiProviderOnly")
      return
    }
    if value.hasPrefix("api:") {
      guard let profile = localApiSettings?.profile(providerId: value), profile.endpointReady else {
        self.error = L10n.t("workspace.thread.completeApiProfileInSettings")
        return
      }
      threads[index].model = profile.model
    } else {
      threads[index].model = nil
    }
    // Provider selection only changes which model the shared Forge Agent Loop uses.
    threads[index].provider = value
    threads[index].updatedAt = Date()
    persist()
    self.error = nil
  }

  func matchesProvider(_ value: String) -> Bool {
    if value == "codex_chatgpt" { return true }
    return value.hasPrefix("api:") && localApiSettings?.profile(providerId: value) != nil
  }

  nonisolated static func matchesExternalProvider(_ value: String) -> Bool {
    value == "api" || value.hasPrefix("api:") || value == "codex_chatgpt"
  }

  nonisolated static func initialAgentActivityText(
    provider: String, requiresKnowledgeRecall: Bool
  ) -> String {
    if requiresKnowledgeRecall { return L10n.t("workspace.execution.loadingProjectContext") }
    return L10n.t("workspace.thread.connectingModelService")
  }

  func updateLiveActivityText(_ text: String) {
    guard let activity = liveActivity else { return }
    liveActivity = AgentLiveActivity(
      conversationId: activity.conversationId,
      status: activity.status,
      phase: activity.phase,
      toolActivityCount: activity.toolActivityCount,
      lastActivity: text,
      startedAt: activity.startedAt,
      updatedAt: activity.updatedAt,
      events: activity.events
    )
  }

  nonisolated static func resolveReadOnlyAnalysisProvider(
    preferred: String?, fallback: String?
  ) -> String? {
    if let preferred, matchesExternalProvider(preferred) { return preferred }
    guard let fallback, matchesExternalProvider(fallback) else { return nil }
    return fallback
  }

  func renameThread(_ id: String, to title: String) {
    let title = title.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !title.isEmpty, let index = threads.firstIndex(where: { $0.id == id }) else { return }
    threads[index].title = String(title.prefix(80))
    threads[index].updatedAt = Date()
    persist()
  }

  func togglePinThread(_ id: String) {
    guard let index = threads.firstIndex(where: { $0.id == id }) else { return }
    guard threads[index].isArchived != true else { return }
    let nextPinned = !(threads[index].isPinned == true)
    threads[index].isPinned = nextPinned ? true : nil
    persist()
  }

  func toggleArchiveThread(_ id: String) {
    guard let index = threads.firstIndex(where: { $0.id == id }) else { return }
    let nextArchived = !(threads[index].isArchived == true)
    if nextArchived, executionRegistry.isRunning(threadId: id) {
      self.error = L10n.t("workspace.composer.stopRunningSessionFirst")
      return
    }
    threads[index].isArchived = nextArchived ? true : nil
    if nextArchived {
      threads[index].isPinned = nil
    }
    if nextArchived, selectedThreadId == id {
      if let nextThreadId = activeBotThreads.first(where: {
        $0.id != id && $0.isArchived != true
      })?.id {
        selectThread(nextThreadId)
        persist()
      } else {
        newThread(botId: selectedBotId, switchToAgentPage: false)
      }
      return
    }
    persist()
  }
  func deleteThread(_ id: String) {
    guard
      Self.zenRefinementAllowsThreadDeletion(
        refinementActive: zenRefinementActive, refinementThreadId: zenRefinementThreadId,
        selectedThreadId: selectedThreadId, targetThreadId: id
      )
    else {
      _ = rejectConversationMutationDuringZenRefinement()
      return
    }
    guard !executionRegistry.isRunning(threadId: id) else {
      self.error = L10n.t("workspace.composer.stopRunningSessionFirst")
      return
    }
    let removedSelectedThread = selectedThreadId == id
    threads.removeAll { $0.id == id }
    loadedThreadIds.remove(id)
    dirtyThreadIds.remove(id)
    deletedThreadIds.insert(id)
    executionRegistry.clearPendingFollowUps(forThread: id)
    executionRegistry.removeIdleStreamState(for: id)
    if threads.isEmpty {
      newThread(botId: selectedBotId, switchToAgentPage: false)
    } else if removedSelectedThread {
      if let nextBotThreadId = activeBotThreads.first(where: { $0.isArchived != true })?.id {
        selectThread(nextBotThreadId)
        persist()
      } else {
        newThread(botId: selectedBotId, switchToAgentPage: false)
      }
    } else {
      persist()
    }
  }

  func reeditMessage(_ message: ChatMessage) {
    guard !rejectConversationMutationDuringZenRefinement() else { return }
    guard !isActiveThreadBusy else {
      self.error = L10n.t("workspace.composer.stopRunningSessionFirst")
      return
    }
    draft = message.text
    pendingImageURLs = []
    pendingContextPaths = []

    var notes: [String] = []
    if let paths = message.contextPaths, !paths.isEmpty {
      if let checkoutRoot {
        addPendingContextFiles(paths.map { checkoutRoot.appendingPathComponent($0) })
        if let error { notes.append(error) }
      } else {
        notes.append(L10n.t("workspace.thread.checkoutUnavailableFilesNotRestored"))
      }
    }
    let storedImagePaths = message.attachmentPaths ?? []
    if !storedImagePaths.isEmpty {
      let storedURLs = storedImagePaths.map { URL(fileURLWithPath: $0) }
      let availableURLs = storedURLs.filter { url in
        var isDirectory: ObjCBool = false
        return Self.agentImageExtensions.contains(url.pathExtension.lowercased())
          && FileManager.default.fileExists(atPath: url.path, isDirectory: &isDirectory)
          && !isDirectory.boolValue
      }
      pendingImageURLs = Array(availableURLs.prefix(4))
      if availableURLs.count < storedURLs.count {
        notes.append(L10n.t("workspace.thread.someHistoryImagesUnavailable"))
      }
      if storedURLs.count > 4 {
        notes.append(L10n.t("workspace.thread.historyImagesTruncated"))
      }
      if !pendingImageURLs.isEmpty && !selectedProviderSupportsImages {
        notes.append(L10n.t("workspace.composer.nativeAgentNoImages"))
      }
    } else if message.attachmentNames?.isEmpty == false {
      notes.append(L10n.t("workspace.thread.historyImageNoOriginalPath"))
    }
    self.error = notes.isEmpty ? nil : Array(Set(notes)).sorted().joined(separator: " ")
  }

}
