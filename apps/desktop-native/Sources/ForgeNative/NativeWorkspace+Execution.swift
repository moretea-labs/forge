import Combine
import ForgeExtensionHost
import Foundation
import SwiftUI

@MainActor
extension NativeWorkspace {
  nonisolated static func apiProfileProbeArguments(profile: ApiProviderProfileDetail) -> [String:
    Any]
  {
    [
      "conversationId": "profile-check-\(UUID().uuidString)",
      "provider": profile.providerId,
      "model": profile.model,
      "allowEffects": false,
      "messages": [["role": "user", "content": "Reply with OK."]],
    ]
  }

  nonisolated static func apiProfileProbeSucceeded(_ response: [String: Any]) -> Bool {
    guard response["incomplete"] as? Bool != true,
      let output = response["output"] as? String,
      !output.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
      (response["toolActivityCount"] as? Int ?? 0) == 0
    else { return false }
    return true
  }

  func testSavedApiProfile(providerId: String) async throws {
    guard let profile = localApiSettings?.profile(providerId: providerId),
      profile.endpointReady,
      !profile.model.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    else {
      throw ForgeBridgeError.remote("FORGE_DESKTOP_API_PROFILE_NOT_READY")
    }
    // No repository binding, tool authority or persisted conversation.
    let turn = try ForgeBridge.startApiTurn(Self.apiProfileProbeArguments(profile: profile))
    let response = try await turn.wait(onProgress: { _ in })
    guard Self.apiProfileProbeSucceeded(response) else {
      throw ForgeBridgeError.remote("FORGE_DESKTOP_API_RESPONSE_MISSING")
    }
  }

  static func parseCodexChatgptStatus(_ raw: [String: Any]) -> CodexChatgptStatus {
    CodexChatgptStatus(
      installed: raw["installed"] as? Bool == true,
      signedIn: raw["signedIn"] as? Bool == true,
      accountType: raw["accountType"] as? String,
      email: raw["email"] as? String,
      planType: raw["planType"] as? String,
      executable: raw["executable"] as? String
    )
  }

  func refreshCodexChatgptStatus() async {
    guard !codexChatgptChecking else { return }
    codexChatgptChecking = true
    defer { codexChatgptChecking = false }
    do {
      let raw = try await ForgeBridge.request("read_codex_chatgpt_status")
      codexChatgptStatus = Self.parseCodexChatgptStatus(raw)
    } catch {
      codexChatgptStatus = CodexChatgptStatus(
        installed: false, signedIn: false, accountType: nil, email: nil, planType: nil,
        executable: nil
      )
    }
  }

  func loginCodexChatgpt() async throws {
    guard !codexChatgptLoggingIn else { return }
    codexChatgptLoggingIn = true
    defer { codexChatgptLoggingIn = false }
    let raw = try await ForgeBridge.request("login_codex_chatgpt")
    codexChatgptStatus = Self.parseCodexChatgptStatus(raw)
  }

  func testCodexChatgpt() async throws {
    let args: [String: Any] = [
      "conversationId": "codex-check-\(UUID().uuidString)",
      "provider": "codex_chatgpt",
      "model": "codex-chatgpt",
      "allowEffects": false,
      "messages": [["role": "user", "content": "Reply with OK."]],
    ]
    let turn = try ForgeBridge.startApiTurn(args)
    let response = try await turn.wait(onProgress: { _ in })
    guard Self.apiProfileProbeSucceeded(response) else {
      throw ForgeBridgeError.remote("FORGE_DESKTOP_API_RESPONSE_MISSING")
    }
  }

  func consultAgentProfile(_ profile: AgentProfileExtensionItem) async {
    let task = draft.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !task.isEmpty, !isSelectedThreadBusy, !zenRefinementActive,
      let id = selectedThreadId,
      let thread = threads.first(where: { $0.id == id })
    else {
      if task.isEmpty { self.error = "先在输入框写下要交给 Agent Profile 分析的任务。" }
      return
    }
    guard currentAgentProfiles.contains(where: { $0.id == profile.id }) else {
      self.error = "这个 Agent Profile 已不在当前项目上下文，请刷新后重试。"
      return
    }
    let provider = selectedProvider
    let model = selectedApiModel
    guard Self.matchesExternalProvider(provider), selectedProviderReady, !model.isEmpty else {
      self.error = "Agent Profile 咨询需要当前已配置并可用的 API Provider。"
      return
    }

    let targetBotId = thread.botId ?? selectedBotId
    guard
      let session = executionRegistry.beginSession(
        threadId: id,
        botId: targetBotId,
        consultingProfileId: profile.id
      )
    else { return }
    extensionsStore.agentProfileConsultingId = profile.id
    session.streamState.liveActivity = AgentLiveActivity(
      conversationId: id,
      status: "running",
      phase: "thinking",
      toolActivityCount: 0,
      lastActivity: "Agent \(profile.name) 正在独立分析（无工具）",
      startedAt: nil,
      updatedAt: nil,
      events: []
    )
    defer {
      executionRegistry.endSession(threadId: id)
      if selectedThreadId == id {
        extensionsStore.agentProfileConsultingId = nil
      }
    }

    do {
      let context = try await loadAgentProfileConsultation(for: profile, thread: thread)
      guard selectedThreadId == id,
        currentAgentProfiles.contains(where: { $0.id == profile.id })
      else { return }
      let frozenContext = try await loadAgentProfileFrozenContext(
        for: thread,
        contextPaths: pendingContextPaths
      )
      guard selectedThreadId == id,
        currentAgentProfiles.contains(where: { $0.id == profile.id })
      else { return }
      let childConversationId = "profile-\(UUID().uuidString.lowercased())"
      let arguments = Self.agentProfileConsultationApiArguments(
        profile: context,
        task: task,
        conversationId: childConversationId,
        provider: provider,
        model: model,
        frozenContext: frozenContext
      )
      let turn = try ForgeBridge.startApiTurn(arguments)
      session.apiTurn = turn
      let response = try await turn.wait { [weak self] payload in
        if payload["kind"] is String {
          self?.applyApiModelProgress(payload, conversationId: id)
        }
      }
      let output = (response["output"] as? String ?? "")
        .trimmingCharacters(in: .whitespacesAndNewlines)
      guard !output.isEmpty else {
        throw ForgeBridgeError.remote("FORGE_DESKTOP_AGENT_PROFILE_RESPONSE_MISSING")
      }
      if selectedThreadId == id {
        draft = Self.draftWithAgentProfileReport(
          profileName: context.name, report: output, currentDraft: draft)
      } else if let idx = threads.firstIndex(where: { $0.id == id }) {
        threads[idx].pendingDraft = Self.draftWithAgentProfileReport(
          profileName: context.name, report: output, currentDraft: threads[idx].pendingDraft ?? "")
        persist()
      }
      self.error = nil
    } catch {
      self.error = "Agent Profile 咨询失败：\(error.localizedDescription)"
    }
  }

  func send(
    expectedThreadId: String? = nil,
    zenRefinementContinuation: Bool = false,
    modelOverride: String? = nil,
    promptOverride: String? = nil
  ) async {
    let usingPromptOverride = promptOverride != nil
    let prompt = (promptOverride ?? draft).trimmingCharacters(in: .whitespacesAndNewlines)
    guard !prompt.isEmpty, let id = selectedThreadId,
      !executionRegistry.isRunning(threadId: id),
      expectedThreadId == nil || expectedThreadId == id,
      let index = threads.firstIndex(where: { $0.id == id })
    else { return }
    guard
      !zenRefinementActive
        || (zenRefinementContinuation && zenRefinementThreadId == id)
    else {
      error = "自动精化进行中，请先停止当前精化再发送。"
      return
    }
    if threads[index].canonicalTaskBinding == true {
      guard let taskId = threads[index].requirementId else {
        self.error = "缺少已绑定的任务 ID，请从任务列表重新进入。"
        return
      }
      let generation = projectContextGeneration
      do {
        let target = try await resolveGlobalTaskConversation(taskId)
        let currentPrompt = (promptOverride ?? draft).trimmingCharacters(
          in: .whitespacesAndNewlines)
        guard !Task.isCancelled, !executionRegistry.isRunning(threadId: id),
          selectedThreadId == id,
          projectContextGeneration == generation,
          threads.indices.contains(index), threads[index].id == id,
          target.binding.matches(threads[index]),
          currentPrompt == prompt
        else {
          if selectedThreadId == id {
            self.error = "任务归属、checkout 或输入已改变，请从任务列表重新核对。"
          }
          return
        }
      } catch {
        if selectedThreadId == id { self.error = error.localizedDescription }
        return
      }
    } else {
      await autoResolveProjectContextIfNeeded(prompt: prompt, threadId: id)
    }
    let currentPromptAfterResolve = (promptOverride ?? draft).trimmingCharacters(
      in: .whitespacesAndNewlines)
    guard !executionRegistry.isRunning(threadId: id), selectedThreadId == id,
      threads.indices.contains(index), threads[index].id == id,
      currentPromptAfterResolve == prompt
    else { return }
    let turnProvider = selectedProvider
    if let reason = agentSendBlockReason {
      self.error = reason
      return
    }
    if threads[index].provider == "codex" {
      threads[index].provider = turnProvider
      threads[index].model = localApiSettings?.profile(providerId: turnProvider)?.model
      persist()
    }
    if Self.matchesExternalProvider(turnProvider) {
      let current = threads[index].model?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      let configured =
        localApiSettings?.profile(providerId: turnProvider)?.model.trimmingCharacters(
          in: .whitespacesAndNewlines) ?? ""
      if current.isEmpty && !configured.isEmpty {
        threads[index].model = configured
        persist()
      }
    }
    let item = threads[index]
    let targetBotId = item.botId ?? selectedBotId
    guard let session = executionRegistry.beginSession(threadId: id, botId: targetBotId) else {
      return
    }
    defer {
      executionRegistry.endSession(threadId: id)
    }
    let selectedSkills: [AgentSelectedSkillContext]
    do {
      selectedSkills = try await loadSelectedSkillContexts(for: item)
    } catch {
      self.error = "已选择的 Skill 无法确认或已失效，请刷新 Skills 后重新选择。"
      return
    }
    let invokedCommand: AgentInvokedCommandContext?
    do {
      invokedCommand = try await loadInvokedAgentCommand(for: item, prompt: prompt)
    } catch {
      self.error = "这个 Command 无法确认或模板已失效，请刷新 Commands 后重试。"
      return
    }
    guard selectedThreadId == id,
      threads.indices.contains(index), threads[index].id == id,
      threads[index].selectedSkillIds == item.selectedSkillIds
    else {
      return
    }
    let imageURLs = usingPromptOverride ? [] : pendingImageURLs
    let contextPaths = usingPromptOverride ? [] : pendingContextPaths
    let turnId = UUID().uuidString
    let previousThread = threads[index]
    guard previousThread.pendingClientTurn == nil else {
      error = "原执行尚未确认，请先核对原回执。"
      return
    }
    draftSaveTask?.cancel()
    threads[index].pendingClientTurn = PendingClientTurn(id: turnId, thread: previousThread)
    if !usingPromptOverride {
      composerState.text = ""
      threads[index].pendingDraft = nil
      threads[index].pendingImagePaths = nil
      threads[index].pendingContextPaths = nil
    }
    threads[index].provider = turnProvider
    threads[index].messages.append(
      ChatMessage(
        role: "user", text: prompt,
        attachmentNames: imageURLs.isEmpty ? nil : imageURLs.map(\.lastPathComponent),
        attachmentPaths: imageURLs.isEmpty ? nil : imageURLs.map(\.path),
        contextPaths: contextPaths.isEmpty ? nil : contextPaths,
        requirementId: previousThread.requirementId, clientTurnId: turnId
      ))
    if threads[index].messages.count == 1 { threads[index].title = String(prompt.prefix(46)) }
    threads[index].updatedAt = Date()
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
        executionRegistry.updateLiveActivityText("正在读取项目上下文", threadId: id)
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
      let answer = response["output"] as? String ?? ""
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
          failoverNote: turnResult.failoverNote
        ))
      threads[current].pendingClientTurn = nil
      threads[current].updatedAt = Date()
      guard await persistDurable() else { return }
      error = nil
      let shouldRefreshDiff = threads[current].repoId == repoId
      let shouldRefreshExt = Self.turnMayHaveUpdatedExtensions(
        activityEvents: activityEvents, answer: answer)
      async let diffTask: Void = { if shouldRefreshDiff { await self.refreshAgentChanges() } }()
      async let activityTask: Void = {
        if resolvedRequirementId != nil { await self.loadGlobalActivity() }
      }()
      async let extTask: Void = {
        if shouldRefreshExt { _ = await self.refreshExtensionCatalog() }
      }()
      _ = await (diffTask, activityTask, extTask)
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
        effectOutcomeUnknown: failure.effectReviewRequired || !activityEvents.isEmpty ? true : nil
      )
      let requiresReview = Self.failedTurnNeedsReview(
        incompleteReply, effectReviewRequired: failure.effectReviewRequired
      )
      if let current = threads.firstIndex(where: { $0.id == id }) {
        threads[current].messages.append(incompleteReply)
        threads[current].pendingClientTurn = nil
        threads[current].updatedAt = Date()
        guard await persistDurable() else { return }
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
        recoveryNote = "上次请求与工具回执已保留在历史中，不会自动重试。请先查看改动，再点击「填入核对指令」检查原执行结果。"
      } else if restored {
        recoveryNote = "原请求已恢复到输入框；可修改后重试。"
      } else {
        recoveryNote = "未覆盖当前输入；如需修改原请求，可从历史消息选择「重新编辑」。"
      }
      self.error = recoveryNote
    }
  }

  func sendZenRefinement(expectedThreadId: String) async {
    guard !zenRefinementActive, !busy, selectedThreadId == expectedThreadId,
      let thread = threads.first(where: { $0.id == expectedThreadId }),
      thread.readOnly == true, let provider = thread.provider,
      Self.matchesExternalProvider(provider),
      !Self.apiTurnAllowsEffects(
        provider: provider, thread: thread, accessMode: repositoryAccessMode
      )
    else {
      error = "自动精化需要已配置的只读 API Provider 和当前项目上下文。"
      return
    }

    let targetProjectId = thread.projectId
    let targetRepoId = thread.repoId
    let targetCheckoutId = thread.checkoutId
    let targetContextGeneration = projectContextGeneration
    zenRefinementThreadId = expectedThreadId
    zenRefinementActive = true
    zenRefinementRound = 0
    zenRefinementCancelRequested = false
    error = nil
    defer {
      zenRefinementThreadId = nil
      zenRefinementActive = false
      zenRefinementRound = 0
      zenRefinementCancelRequested = false
    }

    let startedAt = Date()
    var totalTokens = 0
    while zenRefinementRound < ZenChangeProposal.refinementMaximumRounds {
      guard !zenRefinementCancelRequested else {
        error = "自动精化已停止；当前对话和已收到的回执已保留。"
        return
      }
      guard selectedThreadId == expectedThreadId else { return }
      guard projectContextGeneration == targetContextGeneration,
        selectedProjectId == targetProjectId,
        repoId == targetRepoId, checkoutId == targetCheckoutId,
        selectedProvider == provider
      else {
        error = "项目、仓库或 Provider 已变化，自动精化已停止。"
        return
      }

      if zenRefinementRound > 0 {
        guard draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
          error = "检测到新的用户输入，自动精化已暂停；草稿已保留。"
          return
        }
        let remainingSeconds = max(
          0,
          Int(
            ZenChangeProposal.refinementMaximumDurationSeconds - Date().timeIntervalSince(startedAt)
          )
        )
        guard remainingSeconds > 0 else {
          error = "自动精化已达到时间预算；当前对话和回执已保留。"
          return
        }
        draft = ZenChangeProposal.continuationPrompt(
          round: zenRefinementRound + 1,
          remainingTokens: max(0, ZenChangeProposal.refinementMaximumTokens - totalTokens),
          remainingSeconds: remainingSeconds
        )
      }

      let previousAssistantId = threads.first(where: { $0.id == expectedThreadId })?
        .messages.last(where: { $0.role == "assistant" })?.id
      zenRefinementRound += 1
      await send(expectedThreadId: expectedThreadId, zenRefinementContinuation: true)
      guard selectedThreadId == expectedThreadId else { return }
      guard let latestThread = threads.first(where: { $0.id == expectedThreadId }),
        let latestAssistant = latestThread.messages.last(where: { $0.role == "assistant" }),
        latestAssistant.id != previousAssistantId
      else {
        if error == nil { error = "自动精化已停止：本轮没有新的 Agent 回复。" }
        return
      }
      if latestAssistant.incomplete == true { return }
      guard let directive = ZenChangeProposal.refinementDirective(from: latestAssistant.text) else {
        error = "自动精化已停止：Agent 未返回有效的结构化结果；请检查本轮回复。"
        return
      }

      switch directive {
      case .accept:
        guard let usage = latestAssistant.usage, usage.complete else {
          error = "自动精化已暂停：最终 ACCEPT 缺少完整 Provider token 回执，预算无法核验；提案仍保留供人工审阅。"
          return
        }
        let (acceptedTotal, overflow) = totalTokens.addingReportingOverflow(usage.totalTokens)
        guard !overflow, acceptedTotal <= ZenChangeProposal.refinementMaximumTokens else {
          error = "最终 ACCEPT 超出自动精化 token 预算；提案保留供人工审阅，未继续自动精化。"
          return
        }
        guard
          Date().timeIntervalSince(startedAt) <= ZenChangeProposal.refinementMaximumDurationSeconds
        else {
          error = "最终 ACCEPT 超出自动精化时间预算；提案保留供人工审阅，未继续自动精化。"
          return
        }
        return
      case .needsUser, .blocked:
        return
      case .continueRefinement:
        guard let usage = latestAssistant.usage, usage.complete else {
          error = "自动精化已暂停：本轮缺少完整 Provider token 回执，无法继续核对预算。"
          return
        }
        let (nextTotal, overflow) = totalTokens.addingReportingOverflow(usage.totalTokens)
        guard !overflow else {
          error = "自动精化 token 预算计算溢出，已停止。"
          return
        }
        totalTokens = nextTotal
        if totalTokens >= ZenChangeProposal.refinementMaximumTokens {
          error = "自动精化已达到 token 预算；当前对话和回执已保留。"
          return
        }
        if Date().timeIntervalSince(startedAt) >= ZenChangeProposal.refinementMaximumDurationSeconds
        {
          error = "自动精化已达到时间预算；当前对话和回执已保留。"
          return
        }
        if zenRefinementRound >= ZenChangeProposal.refinementMaximumRounds {
          error = "自动精化已达到轮数上限；当前对话和回执已保留。"
          return
        }
      }
    }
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

}
