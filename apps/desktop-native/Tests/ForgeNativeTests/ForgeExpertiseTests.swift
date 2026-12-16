import XCTest

@testable import ForgeNative

final class ForgeExpertiseTests: XCTestCase {
  func testLegacyDefaultKeepsIdentityAndOverrides() throws {
    let old = ForgeBotProfile(
      id: ForgeBotProfile.defaultId, name: "默认助手", systemInstructions: "local",
      defaultModel: "chosen", boundWorkspaceIds: ["workspace"])
    let restored = try JSONDecoder().decode(
      ForgeBotProfile.self, from: JSONEncoder().encode(old)
    ).restoringDefaultName()
    var expected = old
    expected.name = "Forge"
    XCTAssertEqual(restored, expected)
    expected.name = "Mine"
    XCTAssertEqual(expected.restoringDefaultName(), expected)
    let prompt = try XCTUnwrap(ForgeBotProfile.instructions(for: nil, in: [restored]))
    for method in ForgeExpertise.allCases {
      XCTAssertEqual(prompt.components(separatedBy: method.guidance).count, 2)
    }
    XCTAssertTrue(prompt.hasSuffix("local"))
  }

  func testRecoveredTurnKeepsEvidenceAndSingleMethodCopy() throws {
    let bot = ForgeBotProfile(id: ForgeBotProfile.defaultId, name: "Forge")
    var thread = ChatThread(requirementId: "req")
    thread.messages = [ChatMessage(role: "user", text: "original", clientTurnId: "turn")]
    thread.pendingClientTurn = PendingClientTurn(id: "turn", thread: thread)
    let recovered = try XCTUnwrap(NativeWorkspace.recoverPendingClientTurns([thread]).first)
    let messages = NativeWorkspace.apiTurnMessages(
      recovered, prompt: "只分析", contextPaths: [],
      botInstructions: ForgeBotProfile.instructions(for: recovered.botId, in: [bot]))
    let content = try XCTUnwrap(messages.last?["content"])
    XCTAssertTrue(content.contains("Prior client turn turn"))
    XCTAssertTrue(content.contains("只分析"))
    XCTAssertEqual(content.components(separatedBy: ForgeExpertise.product.guidance).count, 2)
  }

  func testCustomOptInIsScopedAndSurvivesReload() throws {
    var custom = ForgeBotProfile(name: "默认助手", systemInstructions: "private")
    XCTAssertEqual(custom.restoringDefaultName(), custom)
    XCTAssertNil(ForgeBotProfile.instructions(for: "missing", in: [custom]))
    XCTAssertNil(ForgeBotProfile.instructions(for: nil, in: [custom]))
    XCTAssertEqual(ForgeBotProfile.instructions(for: custom.id, in: [custom]), "private")
    custom.expertise = ["design": .preferred, "product": .manual]
    let loaded = try JSONDecoder().decode(ForgeBotProfile.self, from: JSONEncoder().encode(custom))
    let prompt = try XCTUnwrap(ForgeBotProfile.instructions(for: custom.id, in: [loaded]))
    XCTAssertTrue(prompt.contains("优先考虑" + ForgeExpertise.design.guidance))
    XCTAssertFalse(prompt.contains(ForgeExpertise.product.guidance))
    XCTAssertFalse(prompt.contains(ForgeExpertise.architecture.guidance))
  }
}
