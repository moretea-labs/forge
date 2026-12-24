import XCTest

@testable import ForgeNative

final class ClientTurnRecoveryTests: XCTestCase {
  func testInterruptedTurnRestoresExactIdentityWithoutReplay() throws {
    var thread = ChatThread(
      repoId: "repo", checkoutId: "checkout", projectId: "project", requirementId: "req")
    thread.pendingDraft = "unsent separate draft"
    thread.messages = [ChatMessage(role: "user", text: "original", clientTurnId: "turn")]
    thread.pendingClientTurn = PendingClientTurn(id: "turn", thread: thread)
    let encoded = try JSONEncoder().encode(thread)
    let restored = try JSONDecoder().decode(ChatThread.self, from: encoded)
    let recovery = try XCTUnwrap(NativeWorkspace.recoverPendingClientTurns([restored]).first)
    XCTAssertNil(recovery.pendingClientTurn)
    XCTAssertEqual(recovery.pendingDraft, "unsent separate draft")
    XCTAssertEqual(recovery.messages.count, 2)
    let message = try XCTUnwrap(recovery.messages.last)
    XCTAssertEqual(message.clientTurnId, "turn")
    XCTAssertEqual(message.requirementId, "req")
    XCTAssertTrue(message.effectOutcomeUnknown == true)
    XCTAssertTrue(NativeWorkspace.incompleteTurnRequiresReview(message))
    XCTAssertEqual(NativeWorkspace.recoverPendingClientTurns([recovery]).first?.messages.count, 2)
    let prompt = NativeWorkspace.apiTurnMessages(recovery, prompt: "核对", contextPaths: [])
    XCTAssertTrue(prompt.last?["content"]?.contains("Prior client turn turn") == true)
  }

  func testTerminalReceiptPreventsDuplicateRecovery() throws {
    var thread = ChatThread(requirementId: "req")
    thread.pendingClientTurn = PendingClientTurn(id: "turn", thread: thread)
    thread.messages = [
      ChatMessage(role: "user", text: "original", clientTurnId: "turn"),
      ChatMessage(role: "assistant", text: "finished", clientTurnId: "turn"),
    ]
    let recovery = try XCTUnwrap(NativeWorkspace.recoverPendingClientTurns([thread]).first)
    XCTAssertNil(recovery.pendingClientTurn)
    XCTAssertEqual(recovery.messages.count, 2)
    XCTAssertEqual(recovery.messages.last?.text, "finished")
  }

  func testWorkspaceSnapshotPropagatesForActiveAndDismissedProcessIds() throws {
    let pid = "proc_abc_123"
    let snapshotLine =
      "Workspace snapshot (read-only): branch=main head=4ed384046 dirty (modified=1: a.rs)"
    var thread = ChatThread(requirementId: "req")
    thread.messages = [
      ChatMessage(role: "user", text: "run check"),
      ChatMessage(
        role: "assistant",
        text: "Process ID: \(pid).\n\(snapshotLine)",
        incomplete: true),
    ]
    let activePrompt = NativeWorkspace.apiTurnMessages(thread, prompt: "continue", contextPaths: [])
    let activeContent = try XCTUnwrap(activePrompt.last?["content"])
    XCTAssertTrue(activeContent.contains("Prior incomplete run_command Process IDs"))
    XCTAssertTrue(activeContent.contains(pid))
    XCTAssertTrue(activeContent.contains(snapshotLine))

    thread.dismissedProcessIds = [pid]
    let dismissedPrompt = NativeWorkspace.apiTurnMessages(
      thread, prompt: "continue", contextPaths: [])
    let dismissedContent = try XCTUnwrap(dismissedPrompt.last?["content"])
    XCTAssertFalse(dismissedContent.contains("Prior incomplete run_command Process IDs"))
    XCTAssertTrue(
      dismissedContent.contains(
        "Latest read-only workspace baseline after dismissed/unconfirmed command: branch=main head=4ed384046 dirty (modified=1: a.rs)"
      ))
  }

  func testLocalizedTurnOutputPreservesWorkspaceFingerprintIntoApiTurnMessages() throws {
    let pid = "proc_xyz_789"
    let fingerprint = "branch=main head=2b3497b75 dirty (modified=1: foo.swift)"
    let response: [String: Any] = [
      "pauseCode": "process_terminal_unconfirmed",
      "pauseParams": [
        "processId": pid,
        "totalCalls": 1,
        "workspaceFingerprint": fingerprint,
      ],
      "output": "Process ID: \(pid).\nWorkspace snapshot (read-only): \(fingerprint)",
    ]

    for language in [ForgeAppLanguage.en, ForgeAppLanguage.zhHans] {
      let rendered = NativeWorkspace.localizedTurnOutput(from: response, language: language)
      XCTAssertTrue(rendered.contains(pid))
      XCTAssertTrue(rendered.contains("Workspace snapshot (read-only): \(fingerprint)"))

      var thread = ChatThread(requirementId: "req")
      thread.messages = [
        ChatMessage(role: "user", text: "run check"),
        ChatMessage(role: "assistant", text: rendered, incomplete: true),
      ]
      let activePrompt = NativeWorkspace.apiTurnMessages(
        thread, prompt: "continue", contextPaths: [])
      let activeContent = try XCTUnwrap(activePrompt.last?["content"])
      XCTAssertTrue(activeContent.contains("Prior incomplete run_command Process IDs"))
      XCTAssertTrue(activeContent.contains("Workspace snapshot (read-only): \(fingerprint)"))

      thread.dismissedProcessIds = [pid]
      let dismissedPrompt = NativeWorkspace.apiTurnMessages(
        thread, prompt: "continue", contextPaths: [])
      let dismissedContent = try XCTUnwrap(dismissedPrompt.last?["content"])
      XCTAssertFalse(dismissedContent.contains("Prior incomplete run_command Process IDs"))
      XCTAssertTrue(
        dismissedContent.contains(
          "Latest read-only workspace baseline after dismissed/unconfirmed command: \(fingerprint)")
      )
    }
  }

  func testMultipleTimedOutTurnsRecoverIndependentlyAfterSingleReply() throws {
    var threadA = ChatThread(
      repoId: "repo-1", checkoutId: "checkout-1", projectId: "project-1", requirementId: "req-a")
    threadA.pendingDraft = "draft-a"
    threadA.messages = [ChatMessage(role: "user", text: "question A", clientTurnId: "turn-a")]
    threadA.pendingClientTurn = PendingClientTurn(id: "turn-a", thread: threadA)

    var threadB = ChatThread(
      repoId: "repo-1", checkoutId: "checkout-1", projectId: "project-1", requirementId: "req-b")
    threadB.pendingDraft = "draft-b"
    threadB.messages = [ChatMessage(role: "user", text: "question B", clientTurnId: "turn-b")]
    threadB.pendingClientTurn = PendingClientTurn(id: "turn-b", thread: threadB)

    let recovered = NativeWorkspace.recoverPendingClientTurns([threadA, threadB])
    XCTAssertEqual(recovered.count, 2)

    let recA = recovered[0]
    let recB = recovered[1]
    XCTAssertNil(recA.pendingClientTurn)
    XCTAssertNil(recB.pendingClientTurn)
    XCTAssertEqual(recA.pendingDraft, "draft-a")
    XCTAssertEqual(recB.pendingDraft, "draft-b")
    XCTAssertEqual(recA.messages.last?.clientTurnId, "turn-a")
    XCTAssertEqual(recB.messages.last?.clientTurnId, "turn-b")
    XCTAssertEqual(recA.messages.last?.requirementId, "req-a")
    XCTAssertEqual(recB.messages.last?.requirementId, "req-b")
    XCTAssertTrue(recA.messages.last?.effectOutcomeUnknown == true)
    XCTAssertTrue(recB.messages.last?.effectOutcomeUnknown == true)

    // Reply only to threadA with a terminal receipt; threadB must remain unconfirmed.
    var recAReplied = recA
    recAReplied.messages.append(
      ChatMessage(role: "assistant", text: "resolved A", clientTurnId: "turn-a"))
    let afterSingleReply = NativeWorkspace.recoverPendingClientTurns([recAReplied, recB])
    XCTAssertEqual(afterSingleReply[0].messages.last?.text, "resolved A")
    XCTAssertTrue(afterSingleReply[1].messages.last?.effectOutcomeUnknown == true)
    XCTAssertEqual(afterSingleReply[1].messages.count, 2)
    let promptB = NativeWorkspace.apiTurnMessages(
      afterSingleReply[1], prompt: "核对 B", contextPaths: [])
    XCTAssertTrue(promptB.last?["content"]?.contains("Prior client turn turn-b") == true)
    XCTAssertFalse(promptB.last?["content"]?.contains("Prior client turn turn-a") == true)
  }
}
