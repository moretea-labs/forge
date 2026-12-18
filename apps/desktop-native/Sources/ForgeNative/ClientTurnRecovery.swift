import Foundation

/// A local write-ahead marker for a single client turn. It does not assert that
/// the model, a Process, or a controller Run is still active after restart.
struct PendingClientTurn: Codable {
  let id: String
  let requirementId: String?
  let projectId: String?
  let repositoryId: String?
  let checkoutId: String?
  let startedAt: Date
  var toolActivityCount: Int? = nil
  var events: [AgentLiveActivityEvent] = []

  init(id: String, thread: ChatThread, startedAt: Date = Date()) {
    self.id = id
    requirementId = thread.requirementId
    projectId = thread.projectId
    repositoryId = thread.repoId
    checkoutId = thread.checkoutId
    self.startedAt = startedAt
  }

  func recoveredMessage() -> ChatMessage {
    let context = [
      requirementId.map { L10n.t("recovery.turn.task", "\($0)") },
      repositoryId.map { L10n.t("recovery.turn.repository", "\($0)") },
      checkoutId.map { "Checkout：\($0)" },
    ].compactMap { $0 }.joined(separator: " · ")
    let note = L10n.t("recovery.turn.interruptedBeforeTerminalState")
    return ChatMessage(
      role: "assistant", text: context.isEmpty ? note : note + "\n" + context,
      toolActivityCount: toolActivityCount, activityEvents: events.isEmpty ? nil : events,
      incomplete: true, requirementId: requirementId, clientTurnId: id,
      effectOutcomeUnknown: true
    )
  }
}

@MainActor
extension NativeWorkspace {
  nonisolated static func recoverPendingClientTurns(_ threads: [ChatThread]) -> [ChatThread] {
    threads.map { thread in
      guard let turn = thread.pendingClientTurn else { return thread }
      var recovered = thread
      // A terminal reply and cleared marker normally share one atomic write.
      // Even a partially migrated snapshot must not produce duplicate messages.
      if !thread.messages.contains(where: {
        $0.role == "assistant" && $0.clientTurnId == turn.id
      }) {
        recovered.messages.append(turn.recoveredMessage())
      }
      recovered.pendingClientTurn = nil
      return recovered
    }
  }

  func checkpointClientTurn(conversationId: String, turnId: String) {
    let sessionActivity =
      executionRegistry.session(for: conversationId)?.streamState.liveActivity
      ?? (selectedThreadId == conversationId ? liveActivity : nil)
    guard let index = threads.firstIndex(where: { $0.id == conversationId }),
      var pending = threads[index].pendingClientTurn, pending.id == turnId,
      sessionActivity?.conversationId == conversationId
    else { return }
    // Persist only bounded, existing tool receipt projections at tool boundaries.
    // Do not persist reasoning streams or untrusted raw response payloads.
    pending.toolActivityCount = sessionActivity?.toolActivityCount
    pending.events = Array((sessionActivity?.events ?? []).filter { $0.phase == "tool" }.suffix(40))
    threads[index].pendingClientTurn = pending
    persist()
  }

  @discardableResult
  func prepareInterruptedTurnReview(_ message: ChatMessage) -> Bool {
    guard !isActiveThreadBusy, message.incomplete == true, thread?.messages.last?.id == message.id,
      !rejectConversationMutationDuringZenRefinement()
    else { return false }
    guard draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
      pendingImageURLs.isEmpty, pendingContextPaths.isEmpty
    else {
      error = L10n.t("recovery.turn.unsentDraftPreserved")
      return false
    }
    draft = Self.incompleteTurnContinuationPrompt
    return true
  }
}
