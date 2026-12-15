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
}
