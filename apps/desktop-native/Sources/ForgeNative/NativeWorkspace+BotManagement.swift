import Foundation
import SwiftUI

@MainActor
extension NativeWorkspace {
  func createBot(
    name: String,
    mascotStyle: ForgeBotMascotStyle,
    roleSummary: String? = nil,
    systemInstructions: String? = nil,
    expertise: [String: ForgeExpertise.Preference]? = nil,
    defaultProvider: String? = nil,
    defaultModel: String? = nil,
    defaultRepoId: String? = nil,
    boundWorkspaceIds: [String]? = nil
  ) -> ForgeBotProfile? {
    guard !rejectConversationMutationDuringZenRefinement() else { return nil }
    let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
    let botName = trimmed.isEmpty ? "Bot \(bots.count + 1)" : trimmed
    let cleanRole = roleSummary?.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanInstructions = systemInstructions?.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanProvider = defaultProvider?.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanModel = defaultModel?.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanRepo = defaultRepoId?.trimmingCharacters(in: .whitespacesAndNewlines)
    let newBot = ForgeBotProfile(
      id: UUID().uuidString,
      name: botName,
      mascotStyleRaw: mascotStyle.rawValue,
      roleSummary: cleanRole?.isEmpty == false ? cleanRole : nil,
      systemInstructions: cleanInstructions?.isEmpty == false ? cleanInstructions : nil,
      expertise: expertise.flatMap {
        ForgeBotProfile.normalizedExpertise($0, isDefault: false)
      },
      defaultProvider: cleanProvider?.isEmpty == false ? cleanProvider : nil,
      defaultModel: cleanModel?.isEmpty == false ? cleanModel : nil,
      defaultRepoId: cleanRepo?.isEmpty == false ? cleanRepo : nil,
      boundWorkspaceIds: boundWorkspaceIds
    )
    syncActiveComposerDraftToSelectedThread()
    draftsByBotId[selectedBotId] = composerState.text
    bots.append(newBot)
    selectedBotId = newBot.id
    newThread(botId: newBot.id, switchToAgentPage: false)
    if let idx = threads.firstIndex(where: { $0.id == selectedThreadId }) {
      threads[idx].title = botName
      dirtyThreadIds.insert(threads[idx].id)
    }
    persist()
    return newBot
  }

  @discardableResult
  func createBot(from draft: BotEditorDraft) -> ForgeBotProfile? {
    createBot(
      name: draft.name,
      mascotStyle: draft.mascotStyle,
      roleSummary: draft.roleSummary,
      systemInstructions: draft.systemInstructions,
      expertise: draft.expertise,
      defaultProvider: draft.defaultProvider,
      defaultModel: draft.defaultModel,
      defaultRepoId: draft.defaultRepoId,
      boundWorkspaceIds: draft.boundWorkspaceIds.isEmpty ? nil : draft.boundWorkspaceIds
    )
  }

  func updateBot(_ botId: String, from draft: BotEditorDraft) {
    updateBot(
      botId,
      name: draft.name,
      mascotStyle: draft.mascotStyle,
      roleSummary: .some(draft.roleSummary),
      systemInstructions: .some(draft.systemInstructions),
      expertise: .some(draft.expertise),
      defaultProvider: .some(draft.defaultProvider),
      defaultModel: .some(draft.defaultModel),
      defaultRepoId: .some(draft.defaultRepoId),
      boundWorkspaceIds: .some(draft.boundWorkspaceIds.isEmpty ? nil : draft.boundWorkspaceIds)
    )
  }

  func updateBot(
    _ botId: String,
    name: String? = nil,
    mascotStyle: ForgeBotMascotStyle? = nil,
    roleSummary: String?? = nil,
    systemInstructions: String?? = nil,
    expertise: [String: ForgeExpertise.Preference]?? = nil,
    defaultProvider: String?? = nil,
    defaultModel: String?? = nil,
    defaultRepoId: String?? = nil,
    boundWorkspaceIds: [String]?? = nil
  ) {
    guard let idx = bots.firstIndex(where: { $0.id == botId }) else { return }
    if let name {
      let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
      if !trimmed.isEmpty { bots[idx].name = trimmed }
    }
    if let mascotStyle {
      bots[idx].mascotStyleRaw = mascotStyle.rawValue
    }
    if let roleSummary {
      let clean = roleSummary?.trimmingCharacters(in: .whitespacesAndNewlines)
      bots[idx].roleSummary = clean?.isEmpty == false ? clean : nil
    }
    if let systemInstructions {
      let clean = systemInstructions?.trimmingCharacters(in: .whitespacesAndNewlines)
      bots[idx].systemInstructions = clean?.isEmpty == false ? clean : nil
    }
    if let expertise {
      bots[idx].expertise = expertise.flatMap {
        ForgeBotProfile.normalizedExpertise($0, isDefault: bots[idx].isDefault)
      }
    }
    if let defaultProvider {
      let clean = defaultProvider?.trimmingCharacters(in: .whitespacesAndNewlines)
      bots[idx].defaultProvider = clean?.isEmpty == false ? clean : nil
    }
    if let defaultModel {
      let clean = defaultModel?.trimmingCharacters(in: .whitespacesAndNewlines)
      bots[idx].defaultModel = clean?.isEmpty == false ? clean : nil
    }
    if let defaultRepoId {
      let clean = defaultRepoId?.trimmingCharacters(in: .whitespacesAndNewlines)
      bots[idx].defaultRepoId = clean?.isEmpty == false ? clean : nil
    }
    if let boundWorkspaceIds {
      bots[idx].boundWorkspaceIds = boundWorkspaceIds
    }
    bots[idx].updatedAt = Date()
    persist()
  }

  @discardableResult
  func deleteBot(_ botId: String) -> Bool {
    guard !rejectConversationMutationDuringZenRefinement() else { return false }
    guard !executionRegistry.isBotRunning(botId) else {
      self.error = L10n.t("workspace.bot.stopRunningBeforeDelete")
      return false
    }
    guard botId != ForgeBotProfile.defaultId, bots.count > 1,
      bots.contains(where: { $0.id == botId })
    else { return false }

    let fallbackBotId =
      bots.first(where: { $0.id == ForgeBotProfile.defaultId })?.id
      ?? bots.first(where: { $0.id != botId })?.id
      ?? ForgeBotProfile.defaultId

    // Remove blank threads owned by the deleted bot; preserve non-empty threads under fallback.
    var removedIds: [String] = []
    threads.removeAll { item in
      guard (item.botId ?? ForgeBotProfile.defaultId) == botId else { return false }
      let isBlank = !item.hasMessages && !item.hasUnsentContent
      if isBlank {
        removedIds.append(item.id)
        return true
      }
      return false
    }
    for id in removedIds {
      deletedThreadIds.insert(id)
      dirtyThreadIds.remove(id)
      loadedThreadIds.remove(id)
      executionRegistry.removeIdleStreamState(for: id)
    }
    for idx in threads.indices where (threads[idx].botId ?? ForgeBotProfile.defaultId) == botId {
      threads[idx].botId = fallbackBotId
    }

    draftsByBotId.removeValue(forKey: botId)
    pendingBotFollowUps.removeAll { $0.botId == botId }
    bots.removeAll { $0.id == botId }
    if selectedBotId == botId {
      selectBot(fallbackBotId)
    } else {
      persist()
    }
    return true
  }

  func selectBot(_ botId: String) {
    guard bots.contains(where: { $0.id == botId }) else { return }
    guard !rejectConversationMutationDuringZenRefinement() else { return }
    if selectedBotId == botId, let current = thread,
      (current.botId ?? ForgeBotProfile.defaultId) == botId
    {
      return
    }
    let previousBotId = selectedBotId
    if previousBotId != botId {
      syncActiveComposerDraftToSelectedThread()
      draftsByBotId[previousBotId] = composerState.text
    }
    selectedBotId = botId

    if let existing =
      threads.first(where: {
        ($0.botId ?? ForgeBotProfile.defaultId) == botId && $0.hasMessages
      })
      ?? threads.first(where: { ($0.botId ?? ForgeBotProfile.defaultId) == botId })
    {
      ensureThreadLoaded(existing.id)
      let loaded = threads.first(where: { $0.id == existing.id }) ?? existing
      activateThreadContext(loaded)
      persist()
    } else {
      newThread(botId: botId, switchToAgentPage: false)
      if let idx = threads.firstIndex(where: { $0.id == selectedThreadId }) {
        threads[idx].title = activeBot.name
        dirtyThreadIds.insert(threads[idx].id)
      }
      persist()
    }
    error = nil
  }

  func renameBot(_ botId: String, to newName: String) {
    let trimmed = newName.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, let idx = bots.firstIndex(where: { $0.id == botId }) else { return }
    bots[idx].name = trimmed
    bots[idx].updatedAt = Date()
    persist()
  }

  func updateBotMascot(_ botId: String, style: ForgeBotMascotStyle) {
    guard let idx = bots.firstIndex(where: { $0.id == botId }) else { return }
    bots[idx].mascotStyleRaw = style.rawValue
    bots[idx].updatedAt = Date()
    persist()
  }

  func openRequestInOwningBot(_ request: UserRequestDetail, prefillDraft: String? = nil) {
    let owner = bot(for: request)
    selectBot(owner.id)
    if let prefillDraft, !prefillDraft.isEmpty {
      draft = prefillDraft
    }
  }
  func bot(forThread thread: ChatThread) -> ForgeBotProfile {
    let targetId = thread.botId ?? ForgeBotProfile.defaultId
    return bots.first(where: { $0.id == targetId }) ?? activeBot
  }

  func owningBot(requirementId: String?, projectId: String?) -> ForgeBotProfile {
    if let reqId = requirementId, !reqId.isEmpty,
      let matched =
        threads
        .filter({ $0.requirementId == reqId })
        .max(by: { $0.updatedAt < $1.updatedAt }),
      let botId = matched.botId,
      let found = bots.first(where: { $0.id == botId })
    {
      return found
    }
    if let targetRepo = projectId, !targetRepo.isEmpty {
      if let matched =
        threads
        .filter({ $0.repoId == targetRepo })
        .max(by: { $0.updatedAt < $1.updatedAt }),
        let botId = matched.botId,
        let found = bots.first(where: { $0.id == botId })
      {
        return found
      }
      if let boundBot = bots.first(where: { $0.defaultRepoId == targetRepo }) {
        return boundBot
      }
    }
    return bots.first(where: { $0.id == ForgeBotProfile.defaultId }) ?? activeBot
  }

  func bot(for request: UserRequestDetail) -> ForgeBotProfile {
    owningBot(requirementId: request.targetRequirementId, projectId: request.targetRepoId)
  }

  func userRequests(forBot botId: String) -> [UserRequestDetail] {
    DetaillessInboxProjectionEngine.build(from: userRequests)
      .map(\.primaryRequest)
      .filter { bot(for: $0).id == botId }
  }

  func pendingDecisionCount(forBot botId: String) -> Int {
    cachedPendingDecisionCards(forBot: botId).count
  }

  func waitingDecisionTasks(forBot botId: String, limit: Int? = 5) -> [DetaillessActivityItem] {
    let covered = Set(
      cachedPendingDecisionCards(forBot: botId).compactMap { $0.primaryRequest.targetRequirementId }
    )
    let filtered = globalActivityItems.filter {
      $0.status == .waitingDecision
        && !covered.contains($0.requirementId)
        && owningBot(requirementId: $0.requirementId, projectId: $0.projectId).id == botId
    }
    if let limit {
      return Array(filtered.prefix(limit))
    }
    return filtered
  }

  func totalPendingDecisionCount(forBot botId: String) -> Int {
    cachedPendingDecisionCards(forBot: botId).count
      + waitingDecisionTasks(forBot: botId, limit: 5).count
  }

  func threads(forBot botId: String) -> [ChatThread] {
    threads.filter { ($0.botId ?? ForgeBotProfile.defaultId) == botId }
  }

  var activeBotThreads: [ChatThread] {
    threads(forBot: selectedBotId)
  }

  func threadCount(forBot botId: String) -> Int {
    var count = 0
    for thread in threads {
      if (thread.botId ?? ForgeBotProfile.defaultId) == botId,
        thread.hasMessages || thread.hasUnsentContent
      {
        count += 1
      }
    }
    return count
  }

  func threadCountsByBot() -> [String: Int] {
    var counts: [String: Int] = [:]
    for thread in threads where thread.hasMessages || thread.hasUnsentContent {
      counts[thread.botId ?? ForgeBotProfile.defaultId, default: 0] += 1
    }
    return counts
  }
}
