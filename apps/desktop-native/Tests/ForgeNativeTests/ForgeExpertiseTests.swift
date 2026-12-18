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
    expected.name = "mocha"
    XCTAssertEqual(restored, expected)
    let legacyForge = ForgeBotProfile(id: ForgeBotProfile.defaultId, name: "Forge")
    XCTAssertEqual(legacyForge.restoringDefaultName().name, "mocha")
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

  func testNormalizedExpertiseAndEffectiveSummary() {
    XCTAssertNil(
      ForgeBotProfile.normalizedExpertise(
        ["product": .automatic, "design": .automatic, "architecture": .automatic],
        isDefault: true
      )
    )
    XCTAssertNil(
      ForgeBotProfile.normalizedExpertise(
        ["product": .manual, "design": .manual, "architecture": .manual],
        isDefault: false
      )
    )
    XCTAssertEqual(
      ForgeBotProfile.normalizedExpertise(
        ["product": .manual, "design": .preferred, "architecture": .automatic],
        isDefault: true
      ),
      ["product": .manual, "design": .preferred]
    )
    let summary = ForgeBotProfile.effectiveExpertiseSummary(
      preferences: ["product": .manual, "design": .preferred, "architecture": .automatic],
      isDefault: false,
      hasCustomInstructions: true,
      boundWorkspaceCount: 2
    )
    XCTAssertTrue(summary.contains("设计(优先)"))
    XCTAssertTrue(summary.contains("架构(自动)"))
    XCTAssertFalse(summary.contains("产品("))
    XCTAssertTrue(summary.contains("专属提示词"))
    XCTAssertTrue(summary.contains("限定 2 个空间"))
    XCTAssertTrue(summary.contains("权限归控制层"))
  }

  @MainActor
  func testDefaultInitIsolatesStoreDuringTests() {
    let workspace = NativeWorkspace()
    let tempRoot = FileManager.default.temporaryDirectory.standardizedFileURL.path
    XCTAssertTrue(
      workspace.store.standardizedFileURL.path.hasPrefix(tempRoot),
      "NativeWorkspace() must isolate its store in temporaryDirectory during swift test, got \(workspace.store.path)"
    )
  }

  @MainActor
  func testCreateAndUpdateBotPersistExpertisePreferences() throws {
    let tempStore = FileManager.default.temporaryDirectory
      .appendingPathComponent("forge-expertise-test-\(UUID().uuidString)/conversations.json")
    let workspace = NativeWorkspace(store: tempStore)
    let custom = try XCTUnwrap(
      workspace.createBot(
        name: "架构师",
        mascotStyle: .prismStar,
        expertise: ["architecture": .preferred, "design": .automatic, "product": .manual]
      )
    )
    XCTAssertEqual(custom.expertise, ["architecture": .preferred, "design": .automatic])
    workspace.updateBot(
      custom.id,
      expertise: .some(["architecture": .manual, "design": .manual, "product": .manual])
    )
    let updated = try XCTUnwrap(workspace.bots.first(where: { $0.id == custom.id }))
    XCTAssertNil(updated.expertise)

    workspace.updateBot(
      ForgeBotProfile.defaultId,
      expertise: .some(["design": .manual, "product": .automatic, "architecture": .preferred])
    )
    let defaultBot = try XCTUnwrap(
      workspace.bots.first(where: { $0.id == ForgeBotProfile.defaultId })
    )
    XCTAssertEqual(defaultBot.expertise, ["design": .manual, "architecture": .preferred])
  }
}
