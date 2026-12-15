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
      && thread.title == "新会话"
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
      }
      loadedThreadIds.insert(id)
    }

    let maxLoadedThreadsInMemory = 12
    if loadedThreadIds.count > maxLoadedThreadsInMemory {
      for candidateId in threadAccessOrder {
        guard loadedThreadIds.count > maxLoadedThreadsInMemory else { break }
        guard candidateId != selectedThreadId,
          candidateId != activeConversationId,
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
      dirtyThreadIds.insert(currentId)
    }
  }

  @discardableResult
  func persist() -> Bool {
    syncActiveComposerDraftToSelectedThread()
    do {
      let threadRepositoryContext = selectedProjectId == nil && repoId == nil ? thread : nil
      let essential = threads.filter {
        $0.pendingClientTurn != nil || $0.id == selectedThreadId || $0.isPinned == true
      }
      let essentialIDs = Set(essential.map(\.id))
      let retained = Array(
        (essential + threads.filter { !essentialIDs.contains($0.id) }).prefix(100))

      var idsToWrite = dirtyThreadIds
      for item in retained {
        if item.id == selectedThreadId && loadedThreadIds.contains(item.id) {
          idsToWrite.insert(item.id)
        } else if item.messages.count != (item.cachedMessageCount ?? 0) {
          idsToWrite.insert(item.id)
        }
      }

      try ThreadStorageEngine.persist(
        threads: retained,
        dirtyThreadIds: idsToWrite,
        deletedThreadIds: deletedThreadIds,
        selectedThreadId: selectedThreadId,
        selectedProjectId: selectedProjectId,
        repoId: repoId ?? threadRepositoryContext?.repoId,
        checkoutId: checkoutId ?? threadRepositoryContext?.checkoutId,
        bots: bots,
        selectedBotId: selectedBotId,
        to: store
      )
      for idx in threads.indices where idsToWrite.contains(threads[idx].id) {
        threads[idx].cachedMessageCount = threads[idx].messages.count
      }
      dirtyThreadIds.removeAll()
      deletedThreadIds.removeAll()
      return true
    } catch {
      self.error = "无法保存会话：\(error.localizedDescription)"
      return false
    }
  }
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
    guard !busy else {
      self.error = "请先停止正在运行的会话。"
      return
    }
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
    guard !busy else {
      self.error = "请先停止正在运行的会话，再更改规划上下文。"
      return
    }
    guard let index = threads.firstIndex(where: { $0.id == selectedThreadId }) else { return }
    if requirementId != nil || planId != nil,
      threads[index].projectId != projectId || threads[index].repoId != repoId
    {
      self.error = "当前会话属于其他项目或仓库，请切换到该范围内的会话或新建会话。"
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
      self.error = "当前会话已切换，请重新选择记忆。"
      return
    }
    guard !rejectConversationMutationDuringZenRefinement() else { return }
    guard !busy else {
      self.error = "请先停止正在运行的会话，再添加记忆上下文。"
      return
    }
    let text = memory.canonicalText.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty else { return }
    let addition = "请参考这条 Forge 记忆继续当前任务：\n\(text)"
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
    guard !busy, let source = threads.first(where: { $0.id == id }) else {
      if busy { error = "请先停止正在运行的会话。" }
      return nil
    }
    guard source.pendingClientTurn == nil else {
      error = "原会话执行结果尚未确认，不能复制运行中的会话。"
      return nil
    }
    var copy = source
    copy.id = UUID().uuidString
    copy.title = String(source.title.prefix(76)) + "（副本）"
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
    let isActiveConversation = Self.canNavigateToActiveConversation(
      requestedThreadId: id, selectedThreadId: selectedThreadId,
      activeConversationId: activeConversationId
    )
    if busy && !isActiveConversation {
      self.error = "请先停止正在运行的会话。"
      return
    }
    ensureThreadLoaded(id)
    guard let item = threads.first(where: { $0.id == id }) else { return }
    let threadBotId = item.botId ?? ForgeBotProfile.defaultId
    if bots.contains(where: { $0.id == threadBotId }), selectedBotId != threadBotId {
      syncActiveComposerDraftToSelectedThread()
      draftsByBotId[selectedBotId] = composerState.text
      selectedBotId = threadBotId
      ForgeMascotStore.shared.style = activeBotMascotStyle
    }
    if page != .agent { pushNavigationOrigin() }
    activateThreadContext(item, refreshProjectContext: !busy, scrollToMessageId: messageId)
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
    guard !busy, matchesProvider(value),
      let index = threads.firstIndex(where: { $0.id == selectedThreadId })
    else { return }
    if threads[index].readOnly == true && !Self.matchesExternalProvider(value) {
      self.error = "只读分析会话只能使用 API Provider。"
      return
    }
    if value.hasPrefix("api:") {
      guard let profile = localApiSettings?.profile(providerId: value), profile.endpointReady else {
        self.error = "请先在设置中完成这个 API Profile 的 Endpoint、Key 与模型配置。"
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
    if requiresKnowledgeRecall { return "正在读取项目上下文" }
    return "正在连接模型服务"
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
    dirtyThreadIds.insert(id)
    persist()
  }

  func togglePinThread(_ id: String) {
    guard let index = threads.firstIndex(where: { $0.id == id }) else { return }
    let nextPinned = !(threads[index].isPinned == true)
    threads[index].isPinned = nextPinned ? true : nil
    dirtyThreadIds.insert(id)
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
    guard activeConversationId != id else {
      self.error = "请先停止正在运行的会话。"
      return
    }
    let removedSelectedThread = selectedThreadId == id
    threads.removeAll { $0.id == id }
    loadedThreadIds.remove(id)
    dirtyThreadIds.remove(id)
    deletedThreadIds.insert(id)
    if threads.isEmpty {
      newThread()
    } else {
      if removedSelectedThread, let nextThreadId = threads.first?.id {
        selectThread(nextThreadId)
      }
      persist()
    }
  }

  func reeditMessage(_ message: ChatMessage) {
    guard !rejectConversationMutationDuringZenRefinement() else { return }
    guard !busy else {
      self.error = "请先停止正在运行的会话。"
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
        notes.append("当前 checkout 不可用，文件上下文未恢复。")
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
        notes.append("部分历史图片已移动、删除或格式不再支持，请重新附加。")
      }
      if storedURLs.count > 4 {
        notes.append("历史消息图片超过当前限制，仅恢复前 4 张。")
      }
      if !pendingImageURLs.isEmpty && !selectedProviderSupportsImages {
        notes.append("Forge Native Agent 暂不支持图片输入，请移除图片后发送。")
      }
    } else if message.attachmentNames?.isEmpty == false {
      notes.append("历史图片没有保存原始路径，请重新附加图片后再发送。")
    }
    self.error = notes.isEmpty ? nil : Array(Set(notes)).sorted().joined(separator: " ")
  }

}
