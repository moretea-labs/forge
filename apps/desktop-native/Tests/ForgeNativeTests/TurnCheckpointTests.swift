import XCTest
@testable import ForgeNative

final class TurnCheckpointTests: XCTestCase {
  func testComputeTouchedPathsExcludesPreTurnDirtyFilesAndIncludesEditEvents() {
    let preTurn = ["README.md", "existing_dirty.swift"]
    let postTurn = ["README.md", "existing_dirty.swift", "Sources/NewFeature.swift", "Tests/NewFeatureTests.swift"]
    let events = [
      AgentLiveActivityEvent(
        phase: "tool",
        label: "repository_safe_patch_apply",
        detail: "Sources/EditedViaTool.swift",
        status: "completed",
        startedAt: "2026-12-27T01:00:00Z",
        completedAt: "2026-12-27T01:00:01Z",
        toolCallId: "tc-1"
      ),
      AgentLiveActivityEvent(
        phase: "tool",
        label: "execute_command",
        detail: "proc_abc123",
        status: "completed",
        startedAt: "2026-12-27T01:00:01Z",
        completedAt: "2026-12-27T01:00:03Z",
        toolCallId: "tc-2",
        output: "Test Suite Passed"
      ),
    ]

    let touched = TurnCheckpointSnapshot.computeTouchedPaths(
      preTurn: preTurn,
      postTurn: postTurn,
      activityEvents: events
    )
    XCTAssertEqual(
      touched,
      ["Sources/EditedViaTool.swift", "Sources/NewFeature.swift", "Tests/NewFeatureTests.swift"]
    )
  }

  func testCommandOutputSummariesExtractsInlineOutputsAndProcessHandles() {
    let events = [
      AgentLiveActivityEvent(
        phase: "tool",
        label: "read_repository_file",
        detail: "Package.swift",
        status: "completed",
        startedAt: "2026-12-27T01:00:00Z",
        completedAt: "2026-12-27T01:00:01Z",
        toolCallId: "tc-read"
      ),
      AgentLiveActivityEvent(
        phase: "tool",
        label: "execute_command",
        detail: "proc_xyz999",
        status: "completed",
        startedAt: "2026-12-27T01:00:01Z",
        completedAt: "2026-12-27T01:00:02.500Z",
        toolCallId: "tc-cmd",
        output: "line 1\nline 2\nline 3",
        outputTruncated: true,
        durationMs: 1500
      ),
    ]

    let summaries = TurnCheckpointSnapshot.commandOutputSummaries(from: events)
    XCTAssertEqual(summaries.count, 1)
    XCTAssertEqual(summaries[0].processId, "proc_xyz999")
    XCTAssertTrue(summaries[0].hasInlineOutput)
    XCTAssertTrue(summaries[0].outputTruncated)
    XCTAssertEqual(summaries[0].outputPreviewLines, ["line 1", "line 2", "line 3"])
    XCTAssertEqual(summaries[0].durationLabel, "1.5 s")
  }

  func testRewindPlanGuardsHeadMismatchAndIsolatesTouchedTrackedPaths() {
    let checkpoint = TurnCheckpointSnapshot(
      turnId: "turn-1",
      capturedAt: Date(),
      repoId: "repo_1",
      checkoutId: "checkout_1",
      gitBranch: "main",
      gitHead: "abc111",
      preTurnChangedPaths: ["PreExisting.swift"],
      postTurnChangedPaths: ["PreExisting.swift", "TouchedTracked.swift", "TouchedUntracked.swift"],
      touchedPaths: ["TouchedTracked.swift", "TouchedUntracked.swift"],
      browserTabId: "tab-1",
      browserURL: "https://example.com/before",
      browserTitle: "Before",
      rewoundAt: nil
    )

    let matchingDiff = AgentGitDiff(
      repoId: "repo_1",
      checkoutId: "checkout_1",
      branch: "main",
      head: "abc111",
      staged: false,
      paths: [],
      nameOnly: ["PreExisting.swift", "TouchedTracked.swift"],
      stat: "",
      patch: "diff --git a/TouchedTracked.swift b/TouchedTracked.swift",
      truncated: false,
      untracked: ["TouchedUntracked.swift"]
    )

    let safePlan = TurnCheckpointSnapshot.rewindPlan(
      for: checkpoint,
      currentDiff: matchingDiff,
      currentBrowserURL: "https://example.com/after"
    )
    XCTAssertTrue(safePlan.hasCodeToRevert)
    XCTAssertFalse(safePlan.headMismatch)
    XCTAssertEqual(safePlan.restorableCodePaths, ["TouchedTracked.swift"])
    XCTAssertEqual(safePlan.untrackedTouchedPaths, ["TouchedUntracked.swift"])
    XCTAssertEqual(safePlan.browserRestoreURL, "https://example.com/before")

    let movedHeadDiff = AgentGitDiff(
      repoId: "repo_1",
      checkoutId: "checkout_1",
      branch: "main",
      head: "def222",
      staged: false,
      paths: [],
      nameOnly: ["TouchedTracked.swift"],
      stat: "",
      patch: "diff",
      truncated: false,
      untracked: []
    )
    let guardedPlan = TurnCheckpointSnapshot.rewindPlan(
      for: checkpoint,
      currentDiff: movedHeadDiff,
      currentBrowserURL: "https://example.com/before"
    )
    XCTAssertTrue(guardedPlan.headMismatch)
    XCTAssertFalse(guardedPlan.hasCodeToRevert)
    XCTAssertTrue(guardedPlan.restorableCodePaths.isEmpty)
    XCTAssertNil(guardedPlan.browserRestoreURL)
  }

  func testChatMessageCheckpointCodableRoundTrip() throws {
    let checkpoint = TurnCheckpointSnapshot(
      turnId: "turn-codable",
      capturedAt: Date(timeIntervalSince1970: 1_700_000_000),
      repoId: "repo_1",
      checkoutId: "checkout_1",
      gitBranch: "main",
      gitHead: "123456",
      preTurnChangedPaths: [],
      postTurnChangedPaths: ["A.swift"],
      touchedPaths: ["A.swift"],
      browserTabId: "tab-1",
      browserURL: "https://forge.local/docs",
      browserTitle: "Docs",
      rewoundAt: nil
    )
    let message = ChatMessage(
      role: "assistant",
      text: "Done",
      clientTurnId: "turn-codable",
      checkpoint: checkpoint
    )
    let encoded = try JSONEncoder().encode(message)
    let decoded = try JSONDecoder().decode(ChatMessage.self, from: encoded)
    XCTAssertEqual(decoded.checkpoint, checkpoint)
  }

  @MainActor
  func testBotTurnCheckpointTerminalCardDisplayCondition() {
    let plain = ChatMessage(role: "assistant", text: "Hello")
    XCTAssertFalse(BotTurnCheckpointTerminalCard.shouldDisplay(for: plain))

    let withOutput = ChatMessage(
      role: "assistant",
      text: "Tests ran",
      activityEvents: [
        AgentLiveActivityEvent(
          phase: "tool",
          label: "execute_command",
          detail: "swift test",
          status: "completed",
          startedAt: "2026-12-27T01:00:00Z",
          completedAt: "2026-12-27T01:00:01Z",
          toolCallId: "tc-1",
          output: "Executed 4 tests, with 0 failures"
        )
      ]
    )
    XCTAssertTrue(BotTurnCheckpointTerminalCard.shouldDisplay(for: withOutput))
  }

  func testRewindFailureGuardsPreserveConversationAndAvoidStaleRewoundTimestamp() {
    XCTAssertTrue(TurnCheckpointSnapshot.shouldRewindConversation(requested: true, failedCodePaths: []))
    XCTAssertFalse(TurnCheckpointSnapshot.shouldRewindConversation(requested: false, failedCodePaths: []))
    XCTAssertFalse(
      TurnCheckpointSnapshot.shouldRewindConversation(requested: true, failedCodePaths: ["A.swift"])
    )

    XCTAssertFalse(
      TurnCheckpointSnapshot.shouldMarkRewound(
        revertedCodePaths: [],
        failedCodePaths: ["A.swift"],
        browserRestored: false
      )
    )
    XCTAssertFalse(
      TurnCheckpointSnapshot.shouldMarkRewound(
        revertedCodePaths: ["A.swift"],
        failedCodePaths: ["B.swift"],
        browserRestored: false
      )
    )
    XCTAssertFalse(
      TurnCheckpointSnapshot.shouldMarkRewound(
        revertedCodePaths: [],
        failedCodePaths: [],
        browserRestored: false
      )
    )
    XCTAssertTrue(
      TurnCheckpointSnapshot.shouldMarkRewound(
        revertedCodePaths: ["A.swift"],
        failedCodePaths: [],
        browserRestored: false
      )
    )
    XCTAssertTrue(
      TurnCheckpointSnapshot.shouldMarkRewound(
        revertedCodePaths: [],
        failedCodePaths: [],
        browserRestored: true
      )
    )
  }
}
