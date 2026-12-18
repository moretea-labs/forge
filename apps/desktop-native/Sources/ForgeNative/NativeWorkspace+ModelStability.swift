import Foundation

@MainActor
extension NativeWorkspace {
  func executeApiTurnWithFailover(
    conversationId id: String,
    turnId: String,
    threadItem item: ChatThread,
    prompt: String,
    contextPaths: [String],
    advisoryKnowledge: String?,
    selectedSkills: [AgentSelectedSkillContext],
    invokedCommand: AgentInvokedCommandContext?,
    requestedProvider: String,
    modelOverride: String? = nil
  ) async throws -> (
    response: [String: Any],
    executedProvider: String,
    executedModel: String?,
    failoverFromProvider: String?,
    failoverNote: String?
  ) {
    let trimmedOverride = modelOverride?.trimmingCharacters(in: .whitespacesAndNewlines)
    let effectiveOverride = (trimmedOverride?.isEmpty == false) ? trimmedOverride : nil
    let route = ModelStabilityRouter.shared.resolveExecutionRoute(
      selectedProvider: requestedProvider,
      threadModel: effectiveOverride ?? item.model,
      profiles: localApiSettings?.profiles ?? [],
      codexSignedIn: codexChatgptStatus?.signedIn == true,
      policy: DetaillessRoutingPolicyStore.shared.policy,
      hasExplicitOneOffOverride: effectiveOverride != nil
    )

    if let note = route.routeNote {
      executionRegistry.updateLiveActivityText(note, threadId: id)
    }

    let instructions = ForgeBotProfile.instructions(for: item.botId, in: bots)

    func runSingleAttempt(provider: String, model: String?) async throws -> [String: Any] {
      var apiArguments: [String: Any] = [
        "conversationId": id,
        "provider": provider,
        "allowEffects": Self.apiTurnAllowsEffects(
          provider: provider, thread: item, accessMode: repositoryAccessMode
        ),
        "messages": Self.apiTurnMessages(
          item, prompt: prompt, contextPaths: contextPaths, advisoryKnowledge: advisoryKnowledge,
          selectedSkills: selectedSkills, invokedCommand: invokedCommand,
          botInstructions: instructions
        ),
        "model": model ?? "",
      ]
      if let repo = item.repoId { apiArguments["repoId"] = repo }
      if let checkout = item.checkoutId { apiArguments["checkoutId"] = checkout }

      let turn = try ForgeBridge.startApiTurn(apiArguments)
      executionRegistry.session(for: id)?.apiTurn = turn
      return try await turn.wait { [weak self] payload in
        if payload["kind"] is String {
          self?.applyApiModelProgress(payload, conversationId: id)
        } else {
          self?.applyApiToolProgress(payload, conversationId: id)
          self?.checkpointClientTurn(conversationId: id, turnId: turnId)
        }
      }
    }

    do {
      let response = try await runSingleAttempt(
        provider: route.primaryProvider,
        model: route.primaryModel
      )
      ModelStabilityRouter.shared.recordSuccess(providerId: route.primaryProvider)
      let proactiveFrom = route.routeNote != nil ? requestedProvider : nil
      return (response, route.primaryProvider, route.primaryModel, proactiveFrom, route.routeNote)
    } catch {
      let rawError = error.localizedDescription
      ModelStabilityRouter.shared.recordFailure(
        providerId: route.primaryProvider,
        errorMessage: rawError
      )

      let session = executionRegistry.session(for: id)
      let hasToolSideEffects = !(session?.streamState.liveActivity?.events?.isEmpty ?? true)
      if session?.cancelRequestedBeforeTurn != true,
        !Task.isCancelled,
        !hasToolSideEffects,
        ModelStabilityRouter.isRecoverableError(rawError),
        let fallbackProvider = route.fallbackProvider
      {
        executionRegistry.updateLiveActivityText(
          L10n.t("workspace.modelStability.switchingFallback", "\(route.fallbackModel ?? fallbackProvider)"),
          threadId: id
        )
        session?.streamState.clearTransientText()
        do {
          let fallbackResponse = try await runSingleAttempt(
            provider: fallbackProvider,
            model: route.fallbackModel
          )
          ModelStabilityRouter.shared.recordSuccess(providerId: fallbackProvider)
          let fallbackLabel = route.fallbackModel ?? fallbackProvider
          return (
            fallbackResponse,
            fallbackProvider,
            route.fallbackModel,
            route.primaryProvider,
            L10n.t("workspace.modelStability.switchedFallback", "\(fallbackLabel)")
          )
        } catch {
          ModelStabilityRouter.shared.recordFailure(
            providerId: fallbackProvider,
            errorMessage: error.localizedDescription
          )
          throw error
        }
      }
      throw error
    }
  }
}
