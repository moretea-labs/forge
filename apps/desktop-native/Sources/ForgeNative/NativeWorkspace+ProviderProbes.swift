import Foundation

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

  func fetchProviderModels(
    providerId: String? = nil,
    endpoint: String? = nil,
    apiProtocol: String? = nil,
    credentialRef: String? = nil,
    apiKey: String? = nil,
    authOptional: Bool = false
  ) async throws -> [String] {
    var args: [String: Any] = [:]
    if let providerId, !providerId.isEmpty { args["providerId"] = providerId }
    if let endpoint, !endpoint.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      args["endpoint"] = endpoint.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    if let apiProtocol, !apiProtocol.isEmpty { args["apiProtocol"] = apiProtocol }
    if let credentialRef, !credentialRef.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      args["credentialRef"] = credentialRef.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    if let apiKey, !apiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      args["apiKey"] = apiKey.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    if authOptional { args["authOptional"] = true }
    let raw = try await ForgeBridge.request("list_provider_models", args, bypassCache: true)
    let models = (raw["models"] as? [String] ?? [])
      .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { !$0.isEmpty }
    return models
  }

  func refreshApiProfileModels(providerId: String) async throws -> [String] {
    let models = try await fetchProviderModels(providerId: providerId)
    guard !models.isEmpty else { return [] }
    let existingProfiles = localApiSettings?.profiles ?? []
    guard let idx = existingProfiles.firstIndex(where: { $0.providerId == providerId }) else {
      return models
    }
    var updatedProfiles = existingProfiles
    let current = updatedProfiles[idx]
    updatedProfiles[idx] = ApiProviderProfileDetail(
      id: current.id,
      providerId: current.providerId,
      label: current.label,
      endpoint: current.endpoint,
      model: current.model,
      apiProtocol: current.apiProtocol,
      credentialRef: current.credentialRef,
      authOptional: current.authOptional,
      hasKey: current.hasKey,
      endpointReady: current.endpointReady,
      availableModels: models
    )
    let targetDefault = localApiSettings?.defaultProvider ?? providerId
    _ = await saveLocalApiSettings(defaultProvider: targetDefault, profiles: updatedProfiles)
    return models
  }

  static func parseCodexChatgptStatus(_ raw: [String: Any]) -> CodexChatgptStatus {
    let rawModels = raw["models"] as? [[String: Any]] ?? []
    let models = rawModels.compactMap { entry -> CodexModelOption? in
      guard let id = (entry["id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
        !id.isEmpty
      else { return nil }
      let displayName = (entry["displayName"] as? String)?
        .trimmingCharacters(in: .whitespacesAndNewlines)
      let isDefault = entry["isDefault"] as? Bool == true
      return CodexModelOption(
        id: id,
        displayName: (displayName?.isEmpty == false ? displayName! : id),
        isDefault: isDefault
      )
    }
    return CodexChatgptStatus(
      installed: raw["installed"] as? Bool == true,
      signedIn: raw["signedIn"] as? Bool == true,
      accountType: raw["accountType"] as? String,
      email: raw["email"] as? String,
      planType: raw["planType"] as? String,
      executable: raw["executable"] as? String,
      models: models,
      defaultModel: {
        guard let value = (raw["defaultModel"] as? String)?
          .trimmingCharacters(in: .whitespacesAndNewlines),
          !value.isEmpty
        else { return nil }
        return value
      }()
    )
  }

  @discardableResult
  func refreshCodexChatgptStatus() async -> String? {
    guard !codexChatgptChecking else { return nil }
    codexChatgptChecking = true
    defer { codexChatgptChecking = false }
    do {
      let raw = try await ForgeBridge.request("read_codex_chatgpt_status")
      codexChatgptStatus = Self.parseCodexChatgptStatus(raw)
      return nil
    } catch {
      return ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
    }
  }

  @discardableResult
  func selectDefaultProvider(_ value: String) async -> Bool {
    selectThreadProvider(value)
    guard matchesProvider(value) else { return false }
    let existingProfiles = localApiSettings?.profiles ?? []
    return await saveLocalApiSettings(defaultProvider: value, profiles: existingProfiles)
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
      if task.isEmpty { self.error = L10n.t("workspace.providerProbe.enterTaskFirst") }
      return
    }
    guard currentAgentProfiles.contains(where: { $0.id == profile.id }) else {
      self.error = L10n.t("workspace.providerProbe.profileNotInContext")
      return
    }
    let provider = selectedProvider
    let model = selectedApiModel
    guard Self.matchesExternalProvider(provider), selectedProviderReady, !model.isEmpty else {
      self.error = L10n.t("workspace.providerProbe.requiresApiProvider")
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
      lastActivity: L10n.t("workspace.providerProbe.agentAnalyzingNoTools", "\(profile.name)"),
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
      self.error = L10n.t(
        "workspace.providerProbe.consultFailed",
        ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      )
    }
  }
}
