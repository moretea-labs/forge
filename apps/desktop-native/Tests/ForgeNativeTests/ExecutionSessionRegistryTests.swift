import XCTest

@testable import ForgeNative

@MainActor
final class ExecutionSessionRegistryTests: XCTestCase {
  func testMultiBotConcurrentSessionsIsolateStreamStateAndBusyFlags() throws {
    let tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("forge-exec-registry-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }

    let storeURL = tempDir.appendingPathComponent("conversations.json")
    let workspace = NativeWorkspace(store: storeURL)

    let botA = workspace.selectedBotId
    let threadA = try XCTUnwrap(workspace.selectedThreadId)

    let botBProfile = try XCTUnwrap(
      workspace.createBot(name: "Research Bot", mascotStyle: .prismStar)
    )
    let botB = botBProfile.id
    let threadB = try XCTUnwrap(workspace.selectedThreadId)
    XCTAssertNotEqual(threadA, threadB)

    // Begin concurrent sessions on both Bot A and Bot B
    let sessionA = try XCTUnwrap(
      workspace.executionRegistry.beginSession(threadId: threadA, botId: botA)
    )
    let sessionB = try XCTUnwrap(
      workspace.executionRegistry.beginSession(threadId: threadB, botId: botB)
    )

    XCTAssertTrue(workspace.hasAnyRunningExecution)
    XCTAssertEqual(workspace.runningThreadIds, Set([threadA, threadB]))
    XCTAssertEqual(workspace.runningBotIds, Set([botA, botB]))
    XCTAssertTrue(workspace.isThreadRunning(threadA))
    XCTAssertTrue(workspace.isThreadRunning(threadB))
    XCTAssertTrue(workspace.isBotRunning(botA))
    XCTAssertTrue(workspace.isBotRunning(botB))

    // Duplicate beginSession on an already running thread is rejected
    XCTAssertNil(workspace.executionRegistry.beginSession(threadId: threadA, botId: botA))

    // Stream updates are strictly isolated by conversationId
    workspace.applyApiModelProgress(
      ["kind": "text_delta", "delta": "Alpha output"],
      conversationId: threadA
    )
    workspace.applyApiModelProgress(
      ["kind": "text_delta", "delta": "Beta output"],
      conversationId: threadB
    )
    XCTAssertEqual(sessionA.streamState.streamedAnswer, "Alpha output")
    XCTAssertEqual(sessionB.streamState.streamedAnswer, "Beta output")
    XCTAssertEqual(workspace.streamState(for: threadA).streamedAnswer, "Alpha output")
    XCTAssertEqual(workspace.streamState(for: threadB).streamedAnswer, "Beta output")

    // Switching Bots and threads works while both sessions are running
    workspace.selectBot(botA)
    XCTAssertEqual(workspace.selectedBotId, botA)
    XCTAssertEqual(workspace.selectedThreadId, threadA)
    XCTAssertTrue(workspace.isSelectedThreadBusy)
    XCTAssertEqual(workspace.streamState.streamedAnswer, "Alpha output")

    // Deleting a running thread or running Bot is blocked, while ending one session unblocks only that thread
    workspace.deleteThread(threadA)
    XCTAssertTrue(workspace.threads.contains(where: { $0.id == threadA }))
    XCTAssertFalse(workspace.deleteBot(botB))

    workspace.executionRegistry.endSession(threadId: threadA)
    XCTAssertFalse(workspace.isThreadRunning(threadA))
    XCTAssertFalse(workspace.isBotRunning(botA))
    XCTAssertTrue(workspace.isThreadRunning(threadB))
    XCTAssertTrue(workspace.isBotRunning(botB))
    XCTAssertFalse(workspace.isSelectedThreadBusy)
    XCTAssertTrue(workspace.hasAnyRunningExecution)

    workspace.executionRegistry.endSession(threadId: threadB)
    XCTAssertFalse(workspace.hasAnyRunningExecution)
    XCTAssertTrue(workspace.runningThreadIds.isEmpty)
    XCTAssertTrue(workspace.runningBotIds.isEmpty)
  }

  func testIndependentCancellationDuringKnowledgeRecallDoesNotAffectOtherThread() {
    let registry = ExecutionSessionRegistry()
    let sessionA = registry.beginSession(threadId: "thread-a", botId: "bot-a")
    let sessionB = registry.beginSession(threadId: "thread-b", botId: "bot-b")
    XCTAssertNotNil(sessionA)
    XCTAssertNotNil(sessionB)

    sessionA?.knowledgeRecallPending = true
    registry.cancelSession(threadId: "thread-a")

    XCTAssertEqual(sessionA?.cancelRequestedBeforeTurn, true)
    XCTAssertEqual(sessionB?.cancelRequestedBeforeTurn, false)
  }

  func testMultiBotConcurrentPendingFollowUpsDrainIndependentlyWithoutCrossThreadLeak() {
    let registry = ExecutionSessionRegistry()
    XCTAssertNotNil(registry.beginSession(threadId: "thread-a1", botId: "bot-a"))
    XCTAssertNotNil(registry.beginSession(threadId: "thread-b1", botId: "bot-b"))

    registry.enqueueFollowUp(botId: "bot-a", threadId: "thread-a1", text: "A1-first")
    registry.enqueueFollowUp(botId: "bot-a", threadId: "thread-a1", text: "A1-second")
    registry.enqueueFollowUp(botId: "bot-a", threadId: "thread-a2", text: "A2-idle-thread")
    registry.enqueueFollowUp(botId: "bot-b", threadId: "thread-b1", text: "B1-first")

    // Strict per-(botId, threadId) isolation
    XCTAssertEqual(
      registry.pendingFollowUps(forBot: "bot-a", threadId: "thread-a1").map(\.text),
      ["A1-first", "A1-second"]
    )
    XCTAssertEqual(
      registry.pendingFollowUps(forBot: "bot-a", threadId: "thread-a2").map(\.text),
      ["A2-idle-thread"]
    )
    XCTAssertEqual(
      registry.pendingFollowUps(forBot: "bot-b", threadId: "thread-b1").map(\.text),
      ["B1-first"]
    )
    XCTAssertTrue(registry.pendingFollowUps(forBot: "bot-a", threadId: "thread-b1").isEmpty)
    XCTAssertTrue(registry.pendingFollowUps(forBot: "bot-b", threadId: "thread-a1").isEmpty)

    // Running threads cannot dequeue follow-ups, while an idle sibling thread on the same Bot can
    XCTAssertNil(registry.dequeueNextFollowUpIfIdle(botId: "bot-a", threadId: "thread-a1"))
    XCTAssertNil(registry.dequeueNextFollowUpIfIdle(botId: "bot-b", threadId: "thread-b1"))
    XCTAssertEqual(
      registry.dequeueNextFollowUpIfIdle(botId: "bot-a", threadId: "thread-a2")?.text,
      "A2-idle-thread"
    )
    XCTAssertTrue(registry.pendingFollowUps(forBot: "bot-a", threadId: "thread-a2").isEmpty)

    // Ending thread-a1 unblocks only thread-a1 in FIFO order while thread-b1 stays running & intact
    registry.endSession(threadId: "thread-a1")
    XCTAssertFalse(registry.isRunning(threadId: "thread-a1"))
    XCTAssertTrue(registry.isRunning(threadId: "thread-b1"))

    XCTAssertEqual(
      registry.dequeueNextFollowUpIfIdle(botId: "bot-a", threadId: "thread-a1")?.text,
      "A1-first"
    )
    XCTAssertEqual(
      registry.dequeueNextFollowUpIfIdle(botId: "bot-a", threadId: "thread-a1")?.text,
      "A1-second"
    )
    XCTAssertNil(registry.dequeueNextFollowUpIfIdle(botId: "bot-a", threadId: "thread-a1"))

    // Bot B's queue is completely unaffected and still blocked while thread-b1 is running
    XCTAssertEqual(
      registry.pendingFollowUps(forBot: "bot-b", threadId: "thread-b1").map(\.text),
      ["B1-first"]
    )
    XCTAssertNil(registry.dequeueNextFollowUpIfIdle(botId: "bot-b", threadId: "thread-b1"))

    // Ending thread-b1 finally allows draining Bot B's follow-up
    registry.endSession(threadId: "thread-b1")
    XCTAssertEqual(
      registry.dequeueNextFollowUpIfIdle(botId: "bot-b", threadId: "thread-b1")?.text,
      "B1-first"
    )
    XCTAssertTrue(registry.pendingBotFollowUps.isEmpty)
  }

  func testWorkspaceDrainNextBotFollowUpIsolatesConcurrentBotsAndThreads() async throws {
    let tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("forge-followup-drain-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }

    let storeURL = tempDir.appendingPathComponent("conversations.json")
    let workspace = NativeWorkspace(store: storeURL)

    let botA = workspace.selectedBotId
    let threadA = try XCTUnwrap(workspace.selectedThreadId)

    let botBProfile = try XCTUnwrap(
      workspace.createBot(name: "Ops Bot", mascotStyle: .prismStar)
    )
    let botB = botBProfile.id
    let threadB = try XCTUnwrap(workspace.selectedThreadId)

    XCTAssertNotNil(workspace.executionRegistry.beginSession(threadId: threadA, botId: botA))
    XCTAssertNotNil(workspace.executionRegistry.beginSession(threadId: threadB, botId: botB))

    workspace.executionRegistry.enqueueFollowUp(
      botId: botA, threadId: threadA, text: "Alpha follow-up 1"
    )
    workspace.executionRegistry.enqueueFollowUp(
      botId: botA, threadId: threadA, text: "Alpha follow-up 2"
    )
    workspace.executionRegistry.enqueueFollowUp(
      botId: botB, threadId: threadB, text: "Beta follow-up 1"
    )

    // Switch to Bot A while both threads are running
    workspace.selectBot(botA)
    XCTAssertEqual(workspace.selectedThreadId, threadA)
    XCTAssertEqual(
      workspace.activePendingBotFollowUps.map(\.text),
      ["Alpha follow-up 1", "Alpha follow-up 2"]
    )

    // Drain while threadA is still busy must be a no-op
    await workspace.drainNextBotFollowUpIfReady()
    XCTAssertEqual(
      workspace.activePendingBotFollowUps.map(\.text),
      ["Alpha follow-up 1", "Alpha follow-up 2"]
    )

    // End threadA while threadB stays running; draining Bot A pops only Alpha follow-up 1
    workspace.executionRegistry.endSession(threadId: threadA)
    XCTAssertFalse(workspace.executionRegistry.isRunning(threadId: threadA))
    XCTAssertTrue(workspace.executionRegistry.isRunning(threadId: threadB))

    await workspace.drainNextBotFollowUpIfReady()
    XCTAssertEqual(
      workspace.executionRegistry.pendingFollowUps(forBot: botA, threadId: threadA).map(\.text),
      ["Alpha follow-up 2"]
    )
    XCTAssertEqual(
      workspace.executionRegistry.pendingFollowUps(forBot: botB, threadId: threadB).map(\.text),
      ["Beta follow-up 1"]
    )

    // Switching to Bot B confirms threadB is still running and its queue is untouched
    workspace.selectBot(botB)
    XCTAssertEqual(workspace.selectedThreadId, threadB)
    XCTAssertTrue(workspace.executionRegistry.isRunning(threadId: threadB))
    XCTAssertEqual(workspace.activePendingBotFollowUps.map(\.text), ["Beta follow-up 1"])

    await workspace.drainNextBotFollowUpIfReady()
    XCTAssertEqual(workspace.activePendingBotFollowUps.map(\.text), ["Beta follow-up 1"])

    workspace.executionRegistry.endSession(threadId: threadB)
  }

  func testPerThreadStreamStateAndLiveActivityRemainsIsolatedAcrossConcurrentBots() throws {
    let registry = ExecutionSessionRegistry()
    let sessionA = try XCTUnwrap(registry.beginSession(threadId: "thread-a", botId: "bot-a"))
    let sessionB = try XCTUnwrap(registry.beginSession(threadId: "thread-b", botId: "bot-b"))

    sessionA.streamState.streamedAnswer = "Alpha stream"
    sessionA.streamState.liveActivity = AgentLiveActivity(
      conversationId: "thread-a",
      status: "running",
      phase: "tool",
      toolActivityCount: 1,
      lastActivity: "Running alpha tool",
      startedAt: nil,
      updatedAt: nil,
      events: nil
    )

    sessionB.streamState.streamedAnswer = "Beta stream"
    sessionB.streamState.liveActivity = AgentLiveActivity(
      conversationId: "thread-b",
      status: "running",
      phase: "thinking",
      toolActivityCount: 0,
      lastActivity: "Thinking on beta",
      startedAt: nil,
      updatedAt: nil,
      events: nil
    )

    registry.updateLiveActivityText("Alpha updated", threadId: "thread-a")
    XCTAssertEqual(registry.streamState(for: "thread-a").liveActivity?.lastActivity, "Alpha updated")
    XCTAssertEqual(registry.streamState(for: "thread-b").liveActivity?.lastActivity, "Thinking on beta")

    // Ending thread-a resets only thread-a's streamState; thread-b remains intact
    registry.endSession(threadId: "thread-a")
    XCTAssertTrue(registry.streamState(for: "thread-a").streamedAnswer.isEmpty)
    XCTAssertNil(registry.streamState(for: "thread-a").liveActivity)
    XCTAssertEqual(registry.streamState(for: "thread-b").streamedAnswer, "Beta stream")
    XCTAssertEqual(registry.streamState(for: "thread-b").liveActivity?.phase, "thinking")
    XCTAssertTrue(registry.isRunning(threadId: "thread-b"))
    XCTAssertFalse(registry.isRunning(threadId: "thread-a"))
  }
  func testDeleteThreadClearsPendingFollowUpsForDeletedThread() throws {
    let tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("forge-exec-del-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }
    let workspace = NativeWorkspace(store: tempDir.appendingPathComponent("conversations.json"))
    workspace.newThread(botId: workspace.selectedBotId, switchToAgentPage: false)
    guard let threadA = workspace.selectedThreadId else {
      return XCTFail("Expected threadA")
    }
    workspace.newThread(botId: workspace.selectedBotId, switchToAgentPage: false)
    guard let threadB = workspace.selectedThreadId else {
      return XCTFail("Expected threadB")
    }
    XCTAssertNotEqual(threadA, threadB)

    workspace.executionRegistry.enqueueFollowUp(
      botId: workspace.selectedBotId, threadId: threadA, text: "Queued for A")
    workspace.executionRegistry.enqueueFollowUp(
      botId: workspace.selectedBotId, threadId: threadB, text: "Queued for B")

    workspace.deleteThread(threadA)
    XCTAssertTrue(
      workspace.executionRegistry.pendingFollowUps(forBot: workspace.selectedBotId, threadId: threadA)
        .isEmpty
    )
    XCTAssertEqual(
      workspace.executionRegistry.pendingFollowUps(forBot: workspace.selectedBotId, threadId: threadB)
        .map(\.text),
      ["Queued for B"]
    )
  }

  func testRemoveAndEditPendingFollowUpPreservesOrderAndUpdatesComposerFocus() throws {
    let tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("forge-exec-edit-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }
    let workspace = NativeWorkspace(store: tempDir.appendingPathComponent("conversations.json"))
    let botId = workspace.selectedBotId
    let threadId = try XCTUnwrap(workspace.selectedThreadId)

    let first = workspace.executionRegistry.enqueueFollowUp(
      botId: botId, threadId: threadId, text: "First queued"
    )
    let second = workspace.executionRegistry.enqueueFollowUp(
      botId: botId, threadId: threadId, text: "Second queued"
    )
    let third = workspace.executionRegistry.enqueueFollowUp(
      botId: botId, threadId: threadId, text: "Third queued"
    )
    XCTAssertEqual(workspace.executionRegistry.pendingFollowUpCount(forThread: threadId), 3)
    XCTAssertEqual(workspace.executionRegistry.pendingFollowUpCount(forThread: nil), 0)

    // Cancelling the middle item preserves FIFO order of the remaining items
    let removed = workspace.cancelPendingBotFollowUp(id: second.id)
    XCTAssertEqual(removed?.text, "Second queued")
    XCTAssertNil(workspace.cancelPendingBotFollowUp(id: UUID()))
    XCTAssertEqual(
      workspace.pendingBotFollowUps(forBot: botId, threadId: threadId).map(\.text),
      ["First queued", "Third queued"]
    )
    XCTAssertEqual(workspace.executionRegistry.pendingFollowUpCount(forThread: threadId), 2)

    // Editing pulls text back into composer, requests focus, and removes it from the queue
    let initialFocusToken = workspace.composerState.focusRequestToken
    let editedFirst = workspace.editPendingBotFollowUp(id: first.id)
    XCTAssertEqual(editedFirst, "First queued")
    XCTAssertEqual(workspace.composerState.text, "First queued")
    XCTAssertEqual(workspace.composerState.focusRequestToken, initialFocusToken + 1)
    XCTAssertEqual(workspace.executionRegistry.pendingFollowUpCount(forThread: threadId), 1)

    // Editing another queued item when composer already has text appends on a new line
    let editedThird = workspace.editPendingBotFollowUp(id: third.id)
    XCTAssertEqual(editedThird, "Third queued")
    XCTAssertEqual(workspace.composerState.text, "First queued\nThird queued")
    XCTAssertEqual(workspace.composerState.focusRequestToken, initialFocusToken + 2)
    XCTAssertEqual(workspace.executionRegistry.pendingFollowUpCount(forThread: threadId), 0)
  }
}
