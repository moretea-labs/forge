import Combine
import Foundation

struct ForgeBotFollowUpItem: Identifiable, Equatable {
  let id = UUID()
  let botId: String
  let threadId: String
  let text: String
}

/// Per-thread execution slot isolated from other concurrent Bot/Agent threads (HL-02 / P0-1).
/// Each running thread owns its own `AgentStreamState`, `ForgeApiTurn`, knowledge recall task,
/// and cancellation flag so background turns never block or leak into the foreground thread.
@MainActor
final class BotExecutionSession {
  let threadId: String
  let botId: String
  let streamState: AgentStreamState
  var activeTurnTask: Task<Void, Never>?
  var apiTurn: ForgeApiTurn?
  var knowledgeRecallTask: Task<KnowledgeRecallDetail, Error>?
  var knowledgeRecallPending = false
  var cancelRequestedBeforeTurn = false
  var consultingProfileId: String?

  init(
    threadId: String,
    botId: String,
    streamState: AgentStreamState,
    consultingProfileId: String? = nil
  ) {
    self.threadId = threadId
    self.botId = botId
    self.streamState = streamState
    self.consultingProfileId = consultingProfileId
  }
}

/// Authoritative registry of active execution sessions keyed by `threadId`.
/// Replaces `NativeWorkspace`'s legacy single-slot `busy` / `activeConversationId` / `activeApiTurn`.
@MainActor
final class ExecutionSessionRegistry: ObservableObject {
  @Published private(set) var runningThreadIds: Set<String> = []
  @Published private(set) var runningBotIds: Set<String> = []
  @Published var pendingBotFollowUps: [ForgeBotFollowUpItem] = []

  private var sessionsByThreadId: [String: BotExecutionSession] = [:]
  private var streamStatesByThreadId: [String: AgentStreamState] = [:]
  private let idleStreamState = AgentStreamState()

  var hasAnyRunning: Bool { !runningThreadIds.isEmpty }

  /// Aggregates desktop Computer Use lock state across all active sessions (and optional focused stream).
  /// Precedence: `.handedOff` > `.takingOver` > `.controlling` > `.idle`.
  func activeComputerUseLockState(
    additionalEvents: [AgentLiveActivityEvent]? = nil,
    additionalTakeoverRequested: Bool = false
  ) -> ComputerUseFeedbackProjection.LockState {
    var best: ComputerUseFeedbackProjection.LockState = .idle
    func merge(_ events: [AgentLiveActivityEvent]?, takeoverRequested: Bool) {
      let state = ComputerUseFeedbackProjection.snapshot(
        from: events,
        takeoverRequested: takeoverRequested
      ).lockState
      switch (best, state) {
      case (.handedOff, _):
        break
      case (_, .handedOff):
        best = .handedOff
      case (.takingOver, _):
        break
      case (_, .takingOver):
        best = .takingOver
      case (.controlling, _):
        break
      case (_, .controlling):
        best = .controlling
      default:
        break
      }
    }
    for session in sessionsByThreadId.values {
      merge(session.streamState.liveActivity?.events, takeoverRequested: session.cancelRequestedBeforeTurn)
    }
    merge(additionalEvents, takeoverRequested: additionalTakeoverRequested)
    return best
  }

  func isRunning(threadId: String?) -> Bool {
    guard let threadId else { return false }
    return runningThreadIds.contains(threadId)
  }

  func isBotRunning(_ botId: String) -> Bool {
    runningBotIds.contains(botId)
  }

  func session(for threadId: String?) -> BotExecutionSession? {
    guard let threadId else { return nil }
    return sessionsByThreadId[threadId]
  }

  func streamState(for threadId: String?) -> AgentStreamState {
    guard let threadId, !threadId.isEmpty else { return idleStreamState }
    if let session = sessionsByThreadId[threadId] {
      return session.streamState
    }
    if let cached = streamStatesByThreadId[threadId] {
      return cached
    }
    let created = AgentStreamState()
    streamStatesByThreadId[threadId] = created
    return created
  }

  @discardableResult
  func beginSession(
    threadId: String,
    botId: String,
    consultingProfileId: String? = nil
  ) -> BotExecutionSession? {
    guard sessionsByThreadId[threadId] == nil else { return nil }
    let stream = streamState(for: threadId)
    stream.reset()
    let session = BotExecutionSession(
      threadId: threadId,
      botId: botId,
      streamState: stream,
      consultingProfileId: consultingProfileId
    )
    sessionsByThreadId[threadId] = session
    recomputeRunningSets()
    return session
  }

  func endSession(threadId: String) {
    guard let session = sessionsByThreadId.removeValue(forKey: threadId) else { return }
    session.activeTurnTask = nil
    session.knowledgeRecallTask?.cancel()
    session.knowledgeRecallTask = nil
    session.apiTurn = nil
    session.knowledgeRecallPending = false
    session.cancelRequestedBeforeTurn = false
    session.consultingProfileId = nil
    session.streamState.reset()
    recomputeRunningSets()
  }

  func removeIdleStreamState(for threadId: String) {
    guard sessionsByThreadId[threadId] == nil else { return }
    streamStatesByThreadId.removeValue(forKey: threadId)
  }

  func cancelSession(threadId: String) {
    guard let session = sessionsByThreadId[threadId] else { return }
    session.cancelRequestedBeforeTurn = true
    session.knowledgeRecallTask?.cancel()
    session.apiTurn?.cancel()
    session.activeTurnTask?.cancel()
  }

  func cancelAllSessions() {
    for threadId in Array(sessionsByThreadId.keys) {
      cancelSession(threadId: threadId)
    }
  }

  func updateLiveActivityText(_ text: String, threadId: String) {
    guard let session = sessionsByThreadId[threadId],
      let activity = session.streamState.liveActivity
    else { return }
    session.streamState.liveActivity = AgentLiveActivity(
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

  @discardableResult
  func enqueueFollowUp(botId: String, threadId: String, text: String) -> ForgeBotFollowUpItem {
    let item = ForgeBotFollowUpItem(botId: botId, threadId: threadId, text: text)
    pendingBotFollowUps.append(item)
    return item
  }

  func pendingFollowUps(forBot botId: String, threadId: String?) -> [ForgeBotFollowUpItem] {
    guard let threadId, !threadId.isEmpty else { return [] }
    return pendingBotFollowUps.filter { $0.botId == botId && $0.threadId == threadId }
  }

  func pendingFollowUpCount(forThread threadId: String?) -> Int {
    guard let threadId, !threadId.isEmpty else { return 0 }
    return pendingBotFollowUps.reduce(0) { $0 + ($1.threadId == threadId ? 1 : 0) }
  }

  @discardableResult
  func removePendingFollowUp(id: UUID) -> ForgeBotFollowUpItem? {
    guard let index = pendingBotFollowUps.firstIndex(where: { $0.id == id }) else { return nil }
    return pendingBotFollowUps.remove(at: index)
  }

  /// Dequeues the next queued follow-up for `(botId, threadId)` only when that specific thread is idle.
  /// Other concurrently running Bots or threads never block or get drained by this call.
  func dequeueNextFollowUpIfIdle(botId: String, threadId: String?) -> ForgeBotFollowUpItem? {
    guard let threadId, !threadId.isEmpty, !isRunning(threadId: threadId) else { return nil }
    guard let index = pendingBotFollowUps.firstIndex(where: {
      $0.botId == botId && $0.threadId == threadId
    }) else { return nil }
    return pendingBotFollowUps.remove(at: index)
  }

  func clearPendingFollowUps(forThread threadId: String) {
    pendingBotFollowUps.removeAll { $0.threadId == threadId }
  }

  func clearPendingFollowUps(forBot botId: String) {
    pendingBotFollowUps.removeAll { $0.botId == botId }
  }

  private func recomputeRunningSets() {
    let nextThreadIds = Set(sessionsByThreadId.keys)
    let nextBotIds = Set(sessionsByThreadId.values.map(\.botId))
    if runningThreadIds != nextThreadIds {
      runningThreadIds = nextThreadIds
    }
    if runningBotIds != nextBotIds {
      runningBotIds = nextBotIds
    }
  }
}
