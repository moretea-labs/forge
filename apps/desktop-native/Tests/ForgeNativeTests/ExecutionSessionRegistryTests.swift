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
}
