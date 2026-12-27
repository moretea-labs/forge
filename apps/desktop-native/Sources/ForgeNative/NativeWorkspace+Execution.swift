import Combine
import ForgeExtensionHost
import Foundation
import SwiftUI

@MainActor
extension NativeWorkspace {
  func send(
    expectedThreadId: String? = nil,
    zenRefinementContinuation: Bool = false,
    modelOverride: String? = nil,
    promptOverride: String? = nil,
    threadIdOverride: String? = nil
  ) async {
    let usingPromptOverride = promptOverride != nil
    let prompt = (promptOverride ?? draft).trimmingCharacters(in: .whitespacesAndNewlines)
    let isBackgroundThreadSend = threadIdOverride != nil && threadIdOverride != selectedThreadId
    guard !prompt.isEmpty, let id = threadIdOverride ?? selectedThreadId,
      !executionRegistry.isRunning(threadId: id),
      expectedThreadId == nil || expectedThreadId == id,
      let initialIndex = threads.firstIndex(where: { $0.id == id })
    else { return }
    guard
      !zenRefinementActive
        || (zenRefinementContinuation && zenRefinementThreadId == id)
    else {
      error = L10n.t("workspace.execution.stopAutoRefineFirst")
      return
    }
    if threads[initialIndex].canonicalTaskBinding == true {
      guard let taskId = threads[initialIndex].requirementId else {
        self.error = L10n.t("workspace.execution.missingBoundTaskId")
        return
      }
      let generation = projectContextGeneration
      do {
        let target = try await resolveGlobalTaskConversation(taskId)
        let currentPrompt = (promptOverride ?? draft).trimmingCharacters(
          in: .whitespacesAndNewlines)
        guard !Task.isCancelled, !executionRegistry.isRunning(threadId: id),
          isBackgroundThreadSend || selectedThreadId == id,
          projectContextGeneration == generation,
          let resolvedIndex = threads.firstIndex(where: { $0.id == id }),
          target.binding.matches(threads[resolvedIndex]),
          currentPrompt == prompt
        else {
          if isBackgroundThreadSend || selectedThreadId == id {
            self.error = L10n.t("workspace.execution.taskContextChanged")
          }
          return
        }
      } catch {
        if isBackgroundThreadSend || selectedThreadId == id {
          self.error = ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
        }
        return
      }
    } else if !isBackgroundThreadSend {
      await autoResolveProjectContextIfNeeded(prompt: prompt, threadId: id)
    }
    let currentPromptAfterResolve = (promptOverride ?? draft).trimmingCharacters(
      in: .whitespacesAndNewlines)
    guard !executionRegistry.isRunning(threadId: id),
      isBackgroundThreadSend || selectedThreadId == id,
      let indexAfterResolve = threads.firstIndex(where: { $0.id == id }),
      currentPromptAfterResolve == prompt
    else { return }
    let turnProvider = selectedProvider
    if let reason = agentSendBlockReason {
      self.error = reason
      return
    }
    if threads[indexAfterResolve].provider == "codex" {
      threads[indexAfterResolve].provider = turnProvider
      threads[indexAfterResolve].model = localApiSettings?.profile(providerId: turnProvider)?.model
      persist()
    }
    if Self.matchesExternalProvider(turnProvider) {
      let current =
        threads[indexAfterResolve].model?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      let configured =
        localApiSettings?.profile(providerId: turnProvider)?.model.trimmingCharacters(
          in: .whitespacesAndNewlines) ?? ""
      if current.isEmpty && !configured.isEmpty {
        threads[indexAfterResolve].model = configured
        persist()
      }
    }
    let item = threads[indexAfterResolve]
    let targetBotId = item.botId ?? selectedBotId
    guard let session = executionRegistry.beginSession(threadId: id, botId: targetBotId) else {
      return
    }
    defer {
      executionRegistry.endSession(threadId: id)
    }
    let turnTask = Task { @MainActor [weak self] in
      guard let self else { return }
      await self.executeActiveTurnSession(
        id: id,
        session: session,
        item: item,
        prompt: prompt,
        usingPromptOverride: usingPromptOverride,
        isBackgroundThreadSend: isBackgroundThreadSend,
        turnProvider: turnProvider,
        modelOverride: modelOverride
      )
    }
    session.activeTurnTask = turnTask
    await withTaskCancellationHandler {
      await turnTask.value
    } onCancel: {
      turnTask.cancel()
    }
  }

  private func executeActiveTurnSession(
    id: String,
    session: BotExecutionSession,
    item: ChatThread,
    prompt: String,
    usingPromptOverride: Bool,
    isBackgroundThreadSend: Bool,
    turnProvider: String,
    modelOverride: String?
  ) async {
    let selectedSkills: [AgentSelectedSkillContext]
    do {
      selectedSkills = try await loadSelectedSkillContexts(for: item)
    } catch {
      if session.cancelRequestedBeforeTurn || Task.isCancelled { return }
      self.error = L10n.t("workspace.execution.selectedSkillInvalid")
      return
    }
    if session.cancelRequestedBeforeTurn || Task.isCancelled { return }
    let invokedCommand: AgentInvokedCommandContext?
    do {
      invokedCommand = try await loadInvokedAgentCommand(for: item, prompt: prompt)
    } catch {
      if session.cancelRequestedBeforeTurn || Task.isCancelled { return }
      self.error = L10n.t("workspace.execution.commandTemplateInvalid")
      return
    }
    guard !session.cancelRequestedBeforeTurn, !Task.isCancelled,
      isBackgroundThreadSend || selectedThreadId == id,
      let indexAfterLoad = threads.firstIndex(where: { $0.id == id }),
      threads[indexAfterLoad].selectedSkillIds == item.selectedSkillIds
    else {
      return
    }
    let imageURLs = usingPromptOverride ? [] : pendingImageURLs
    let contextPaths = usingPromptOverride ? [] : pendingContextPaths
    let turnId = UUID().uuidString
    var turnCheckpoint = capturePreTurnCheckpoint(
      turnId: turnId, repoId: item.repoId, checkoutId: item.checkoutId
    )
    let previousThread = threads[indexAfterLoad]
    guard previousThread.pendingClientTurn == nil else {
      error = L10n.t("workspace.execution.originalUnconfirmed")
      errorKind = .pendingLockUnconfirmed
      return
    }
    draftSaveTask?.cancel()
    draftSaveTask = nil
    threads[indexAfterLoad].pendingClientTurn = PendingClientTurn(
      id: turnId, thread: previousThread)
    if !usingPromptOverride {
      composerState.text = ""
      threads[indexAfterLoad].pendingDraft = nil
      threads[indexAfterLoad].pendingImagePaths = nil
      threads[indexAfterLoad].pendingContextPaths = nil
    }
    threads[indexAfterLoad].provider = turnProvider
    threads[indexAfterLoad].messages.append(
      ChatMessage(
        role: "user", text: prompt,
        attachmentNames: imageURLs.isEmpty ? nil : imageURLs.map(\.lastPathComponent),
        attachmentPaths: imageURLs.isEmpty ? nil : imageURLs.map(\.path),
        contextPaths: contextPaths.isEmpty ? nil : contextPaths,
        requirementId: previousThread.requirementId, clientTurnId: turnId
      ))
    if Self.shouldAutoTitleThread(
      currentTitle: threads[indexAfterLoad].title,
      botName: bots.first(where: { $0.id == item.botId })?.name ?? activeBot.name
    ) {
      let derived = Self.derivedAutoThreadTitle(from: prompt)
      if !derived.isEmpty {
        threads[indexAfterLoad].title = derived
      }
    }
    threads[indexAfterLoad].updatedAt = Date()
    dirtyThreadIds.insert(id)
    // No model request is started unless the write-ahead marker and original
    // user message are durable. Preserve draft and attachments on failure.
    guard await persistDurable() else {
      if let idx = threads.firstIndex(where: { $0.id == id }) { threads[idx] = previousThread }
      if !usingPromptOverride && selectedThreadId == id {
        composerState.text = previousThread.pendingDraft ?? prompt
      }
      return
    }
    activeConversationGeneration &+= 1

    let shouldRecallContext = Self.shouldRecallContextOnTurn(
      messageCount: item.messages.count,
      alreadyRecalledInSession: sessionRecalledThreadIds.contains(id)
    )
    let requiresKnowledgeRecall = shouldRecallContext
    session.streamState.liveActivity = AgentLiveActivity(
      conversationId: id, status: "running", phase: "starting",
      toolActivityCount: 0,
      lastActivity: Self.initialAgentActivityText(
        provider: turnProvider, requiresKnowledgeRecall: requiresKnowledgeRecall
      ),
      startedAt: nil, updatedAt: nil, events: []
    )

    do {
      // First-turn and session-resume boundary: recall relevant Project/Workspace
      // Cognition once per thread per session without repeating on every micro-step.
      var advisoryKnowledge: String?
      if shouldRecallContext {
        session.knowledgeRecallPending = true
        executionRegistry.updateLiveActivityText(
          L10n.t("workspace.execution.loadingProjectContext"), threadId: id)
        let recallQuery = [item.requirementId, prompt]
          .compactMap { $0 }.joined(separator: " ")
        let recallTask = Task {
          try await recallKnowledge(
            repoId: item.repoId, checkoutId: item.checkoutId, query: recallQuery
          )
        }
        session.knowledgeRecallTask = recallTask
        do {
          let recall = try await withTaskCancellationHandler {
            try await recallTask.value
          } onCancel: {
            recallTask.cancel()
          }
          advisoryKnowledge = Self.advisoryKnowledgeText(recall)
          sessionRecalledThreadIds.insert(id)
        } catch {
          if item.repoId != nil {
            advisoryKnowledge =
              "[Forge knowledge unavailable] No project memory was verified for this turn. Read current repository rules and sources; do not assume remembered constraints."
          }
        }
        session.knowledgeRecallTask = nil
        session.knowledgeRecallPending = false
      }
      if session.cancelRequestedBeforeTurn || Task.isCancelled {
        throw ForgeBridgeError.remote("FORGE_DESKTOP_API_TURN_CANCELLED")
      }
      if let settingsHint = ForgeClientSettingsRpcController.runtimeCapabilityHint() {
        if let existing = advisoryKnowledge, !existing.isEmpty {
          advisoryKnowledge = existing + "\n\n" + settingsHint
        } else {
          advisoryKnowledge = settingsHint
        }
      }
      if let componentsHint = Self.installedComponentsCapabilityHint(from: extensionHost) {
        if let existing = advisoryKnowledge, !existing.isEmpty {
          advisoryKnowledge = existing + "\n\n" + componentsHint
        } else {
          advisoryKnowledge = componentsHint
        }
      }
      executionRegistry.updateLiveActivityText(
        Self.initialAgentActivityText(provider: turnProvider, requiresKnowledgeRecall: false),
        threadId: id
      )
      let turnResult = try await executeApiTurnWithFailover(
        conversationId: id,
        turnId: turnId,
        threadItem: item,
        prompt: prompt,
        contextPaths: contextPaths,
        advisoryKnowledge: advisoryKnowledge,
        selectedSkills: selectedSkills,
        invokedCommand: invokedCommand,
        requestedProvider: turnProvider,
        modelOverride: modelOverride
      )
      let response = turnResult.response
      let executedProvider = turnResult.executedProvider
      let executedModel = turnResult.executedModel

      guard let current = threads.firstIndex(where: { $0.id == id }) else { return }
      let answer = Self.localizedTurnOutput(from: response)
      let toolActivityCount =
        response["toolActivityCount"] as? Int
        ?? session.streamState.liveActivity?.toolActivityCount
      let usage = (response["usage"] as? [String: Any])
        .flatMap(AgentTokenUsage.fromProviderReceipt)
      let providerTiming = (response["providerTiming"] as? [String: Any])
        .flatMap(AgentProviderTiming.fromProviderReceipt)
      let activityEvents = Self.mergeActivityReceipts(
        session.streamState.liveActivity?.events ?? [],
        receipts: Self.apiActivityEvents(response["toolEvents"]) ?? []
      )
      let resolvedRequirementId =
        (response["requirementId"] as? String) ?? threads[current].requirementId
      if let reqId = resolvedRequirementId, !reqId.isEmpty {
        if let userIdx = threads[current].messages.lastIndex(where: {
          $0.role == "user" && $0.clientTurnId == turnId
        }) {
          threads[current].messages[userIdx].requirementId = reqId
        }
        if threads[current].requirementId == nil {
          threads[current].requirementId = reqId
        }
      }
      let recordedClientMode =
        UserDefaults.standard.string(forKey: "forge.v3.clientMode") ?? ForgeClientMode.bot.rawValue
      let recordedRoutingMode = DetaillessRoutingPolicyStore.shared.policy.selectionMode.rawValue
      let shouldRefreshExt = Self.turnMayHaveUpdatedExtensions(
        activityEvents: activityEvents, answer: answer)
      if shouldRefreshExt {
        _ = await self.refreshExtensionCatalog()
      }
      threads[current].messages.append(
        ChatMessage(
          role: "assistant", text: answer, toolActivityCount: toolActivityCount,
          activityEvents: activityEvents.isEmpty ? nil : activityEvents,
          incomplete: response["incomplete"] as? Bool,
          usage: usage, providerTiming: providerTiming, providerUsed: executedProvider,
          modelUsed: executedModel
            ?? localApiSettings?.profile(providerId: executedProvider)?.model,
          requirementId: resolvedRequirementId, clientTurnId: turnId,
          effectOutcomeUnknown: response["incomplete"] as? Bool == true ? true : nil,
          clientModeUsed: recordedClientMode,
          routingModeUsed: recordedRoutingMode,
          failoverFromProvider: turnResult.failoverFromProvider,
          failoverNote: turnResult.failoverNote,
          checkpoint: {
            turnCheckpoint.touchedPaths = TurnCheckpointSnapshot.computeTouchedPaths(
              preTurn: turnCheckpoint.preTurnChangedPaths,
              postTurn: [],
              activityEvents: activityEvents
            )
            return turnCheckpoint
          }()
        ))
      threads[current].pendingClientTurn = nil
      threads[current].updatedAt = Date()
      // End the active execution session in the exact same @MainActor frame as appending
      // the final assistant message so BotStreamingRowView and BotAssistantMessageRow never
      // overlap or flicker while persistence and background refreshes complete.
      executionRegistry.endSession(threadId: id)
      guard await persistDurable() else { return }
      error = nil
      errorKind = nil
      let shouldRefreshDiff = threads.first(where: { $0.id == id })?.repoId == repoId
      let hasResolvedRequirement = resolvedRequirementId != nil
      if shouldRefreshDiff || hasResolvedRequirement {
        Task { @MainActor [weak self] in
          guard let self else { return }
          async let diffTask: Void = {
            if shouldRefreshDiff {
              await self.refreshAgentChanges()
              await self.enrichTurnCheckpointAfterDiffRefresh(threadId: id, turnId: turnId)
            }
          }()
          async let activityTask: Void = {
            if hasResolvedRequirement { await self.loadGlobalActivity() }
          }()
          _ = await (diffTask, activityTask)
        }
      }
    } catch {
      // Keep the failed user message and its tool evidence as truthful history.
      // Never auto-resend because a tool may have produced a side effect.
      let rawError = error.localizedDescription
      let now = ForgeISO8601.nowString()
      let activityEvents = Self.finalizeFailedToolEvents(
        session.streamState.liveActivity?.events ?? [], now: now
      )
      let failure = Self.agentTurnFailure(rawError, toolName: activityEvents.last?.label)
      let completedCount =
        session.streamState.liveActivity?.toolActivityCount
        ?? activityEvents.filter { $0.phase == "tool" }.count
      let incompleteReply = ChatMessage(
        role: "assistant",
        text: Self.incompleteTurnReplyText(
          partialAnswer: session.streamState.streamedAnswer,
          failureMessage: failure.message
        ),
        toolActivityCount: completedCount > 0 ? completedCount : nil,
        activityEvents: activityEvents.isEmpty ? nil : activityEvents,
        incomplete: true,
        requirementId: threads.first(where: { $0.id == id })?.requirementId,
        clientTurnId: turnId,
        effectOutcomeUnknown: failure.effectReviewRequired || !activityEvents.isEmpty ? true : nil,
        checkpoint: !activityEvents.isEmpty ? {
          turnCheckpoint.touchedPaths = TurnCheckpointSnapshot.computeTouchedPaths(
            preTurn: turnCheckpoint.preTurnChangedPaths,
            postTurn: [],
            activityEvents: activityEvents
          )
          return turnCheckpoint
        }() : nil
      )
      let requiresReview = Self.failedTurnNeedsReview(
        incompleteReply, effectReviewRequired: failure.effectReviewRequired
      )
      if let current = threads.firstIndex(where: { $0.id == id }) {
        threads[current].messages.append(incompleteReply)
        threads[current].pendingClientTurn = nil
        threads[current].updatedAt = Date()
        executionRegistry.endSession(threadId: id)
        guard await persistDurable() else { return }
      } else {
        executionRegistry.endSession(threadId: id)
      }
      let restored =
        usingPromptOverride
        ? false
        : restoreFailedComposer(
          conversationId: id, prompt: prompt, imageURLs: imageURLs,
          contextPaths: contextPaths, requiresReview: requiresReview
        )
      let recoveryNote: String
      if requiresReview {
        recoveryNote = L10n.t("workspace.execution.previousReceiptPreserved")
      } else if restored {
        recoveryNote = L10n.t("workspace.execution.requestRestored")
      } else {
        recoveryNote = L10n.t("workspace.execution.inputPreserved")
      }
      self.error = recoveryNote
    }
  }

  nonisolated static func shouldAutoTitleThread(currentTitle: String, botName: String) -> Bool {
    let trimmed = currentTitle.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { return true }
    if trimmed == L10n.t("chat.model.newSession") { return true }
    if trimmed == botName.trimmingCharacters(in: .whitespacesAndNewlines) { return true }
    if trimmed.hasPrefix("/") { return true }
    return false
  }

  nonisolated static func derivedAutoThreadTitle(from prompt: String) -> String {
    let lines = prompt.components(separatedBy: .newlines)
      .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { !$0.isEmpty }
    let raw: String
    if let bodyLine = lines.first(where: { !$0.hasPrefix(">") }) {
      raw = bodyLine
    } else if let quoteLine = lines.first {
      raw = String(quoteLine.drop(while: { $0 == ">" || $0 == " " }))
    } else {
      raw = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    return String(compactURLsForTitle(raw).prefix(46))
  }

  nonisolated private static func compactURLsForTitle(_ text: String) -> String {
    guard text.contains("://"),
      let regex = try? NSRegularExpression(pattern: "https?://[^\\s\\)\\]>,]+")
    else { return text }
    let ns = text as NSString
    let matches = regex.matches(in: text, range: NSRange(location: 0, length: ns.length))
    guard !matches.isEmpty else { return text }
    var result = text
    for match in matches.reversed() {
      let rawURL = ns.substring(with: match.range)
      if let host = URLComponents(string: rawURL)?.host, !host.isEmpty,
        let range = Range(match.range, in: result)
      {
        result.replaceSubrange(range, with: host)
      }
    }
    return result
  }

  static func turnMayHaveUpdatedExtensions(
    activityEvents: [AgentLiveActivityEvent],
    answer: String
  ) -> Bool {
    let matchedTool = activityEvents.contains { ev in
      let lowered = ev.label.lowercased()
      return lowered.contains("extension")
        || lowered.contains("save_component")
        || lowered.contains("save_subsystem")
        || lowered.contains("save_user_plugin")
        || lowered.contains("ext_save")
    }
    return matchedTool
      || answer.contains("```forge-component")
      || answer.contains("~~~forge-component")
  }

  static func installedComponentsCapabilityHint(from host: ForgeExtensionHostCoordinator) -> String?
  {
    let enabled = host.componentsByID.values
      .filter(\.enabled)
      .sorted { $0.id < $1.id }
      .prefix(20)
    guard !enabled.isEmpty else { return nil }
    var lines: [String] = [
      "[Forge Installed Message Components]",
      "You can directly reuse any installed component below by outputting a fenced ```forge-component JSON block {\"componentId\":\"<id>\",\"data\":{...}} without needing to fetch the full catalog:",
    ]
    for comp in enabled {
      let keys = extractTemplatePropKeys(from: comp.template)
      let propsPart = keys.isEmpty ? "" : " props=[" + keys.joined(separator: ",") + "]"
      let desc = comp.description.trimmingCharacters(in: .whitespacesAndNewlines)
      let descPart = desc.isEmpty ? "" : " desc=\"\(String(desc.prefix(80)))\""
      lines.append(
        "- id=\"\(comp.id)\" title=\"\(comp.title)\" v\(comp.version)\(propsPart)\(descPart)")
    }
    return lines.joined(separator: "\n")
  }

  nonisolated static func extractTemplatePropKeys(from template: String) -> [String] {
    guard let regex = try? NSRegularExpression(pattern: "\\{\\{\\s*([a-zA-Z0-9_\\.]+)\\s*\\}\\}")
    else {
      return []
    }
    let ns = template as NSString
    let matches = regex.matches(in: template, range: NSRange(location: 0, length: ns.length))
    var seen = Set<String>()
    var ordered: [String] = []
    for m in matches where m.numberOfRanges > 1 {
      let key = ns.substring(with: m.range(at: 1))
      if !key.hasPrefix("#"), !key.hasPrefix("/"), seen.insert(key).inserted {
        ordered.append(key)
        if ordered.count >= 12 { break }
      }
    }
    return ordered
  }

  func clearStalePendingClientTurn() {
    guard let id = selectedThreadId,
      !executionRegistry.isRunning(threadId: id),
      let idx = threads.firstIndex(where: { $0.id == id }),
      threads[idx].pendingClientTurn != nil
    else { return }
    threads[idx].pendingClientTurn = nil
    threads[idx].updatedAt = Date()
    dirtyThreadIds.insert(id)
    error = nil
    errorKind = nil
    persist()
  }

  /// Acknowledge an unrecoverable/lost historical process handle so it stops
  /// re-injecting into future turns and lets the user resume from live Git state.
  func acknowledgeUnrecoverableProcess(in message: ChatMessage) {
    guard let id = selectedThreadId,
      !executionRegistry.isRunning(threadId: id),
      let idx = threads.firstIndex(where: { $0.id == id })
    else { return }
    let eventIDs = (message.activityEvents ?? []).compactMap { event -> String? in
      guard event.label == "run_command",
        let detail = event.detail,
        Self.isCanonicalProcessId(detail)
      else { return nil }
      return detail
    }
    let textIDs = message.text.components(separatedBy: "Process ID: ").dropFirst()
      .compactMap { tail -> String? in
        let candidate = String(
          tail.prefix(while: {
            $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "_" || $0 == ":" || $0 == "-")
          }))
        return Self.isCanonicalProcessId(candidate) ? candidate : nil
      }
    var updated = Set(threads[idx].dismissedProcessIds ?? [])
    updated.formUnion(eventIDs)
    updated.formUnion(textIDs)
    threads[idx].dismissedProcessIds =
      updated.isEmpty ? threads[idx].dismissedProcessIds : Array(updated).sorted()
    threads[idx].pendingClientTurn = nil
    if let msgIdx = threads[idx].messages.firstIndex(where: { $0.id == message.id }) {
      threads[idx].messages[msgIdx].incomplete = false
      threads[idx].messages[msgIdx].effectOutcomeUnknown = false
    }
    threads[idx].updatedAt = Date()
    dirtyThreadIds.insert(id)
    error = nil
    errorKind = nil
    draft = L10n.t("botAssistantRow.acknowledgeContinuationPrompt")
    persist()
  }

}
