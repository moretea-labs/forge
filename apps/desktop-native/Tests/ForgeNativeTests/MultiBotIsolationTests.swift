import Foundation
import XCTest

@testable import ForgeNative

final class MultiBotIsolationTests: XCTestCase {
  func testLegacyForgeBotProfileDecodesCleanly() throws {
    let legacyJSON = """
      {
        "id": "bot-legacy",
        "name": "旧版助手",
        "mascotStyleRaw": "aura_orb",
        "createdAt": 0,
        "updatedAt": 0
      }
      """
    let decoded = try JSONDecoder().decode(ForgeBotProfile.self, from: Data(legacyJSON.utf8))
    XCTAssertEqual(decoded.id, "bot-legacy")
    XCTAssertEqual(decoded.name, "旧版助手")
    XCTAssertEqual(decoded.mascotStyle, .auraOrb)
    XCTAssertNil(decoded.roleSummary)
    XCTAssertNil(decoded.systemInstructions)
    XCTAssertNil(decoded.defaultProvider)
    XCTAssertNil(decoded.defaultModel)
    XCTAssertNil(decoded.defaultRepoId)
    XCTAssertFalse(decoded.isDefault)
  }

  @MainActor
  func testMultiBotThreadIsolationCreateUpdateAndDelete() {
    let tempStore = FileManager.default.temporaryDirectory
      .appendingPathComponent("forge-multibot-\(UUID().uuidString).json")
    defer { try? FileManager.default.removeItem(at: tempStore) }

    let workspace = NativeWorkspace(store: tempStore)
    let defaultId = ForgeBotProfile.defaultId

    guard
      let codeBot = workspace.createBot(
        name: "代码审查",
        mascotStyle: .auraOrb,
        roleSummary: "只读架构",
        systemInstructions: "仅做架构审查，不修改文件。",
        defaultProvider: "api:openai",
        defaultModel: "gpt-5.4"
      )
    else {
      return XCTFail("Expected createBot to succeed")
    }

    XCTAssertEqual(workspace.selectedBotId, codeBot.id)
    XCTAssertEqual(workspace.activeBot.name, "代码审查")
    XCTAssertEqual(workspace.activeBot.roleSummary, "只读架构")
    XCTAssertEqual(workspace.activeBot.systemInstructions, "仅做架构审查，不修改文件。")
    XCTAssertEqual(workspace.threads(forBot: codeBot.id).count, 1)

    // Add a non-empty message to codeBot's thread
    if let idx = workspace.threads.firstIndex(where: { $0.id == workspace.selectedThreadId }) {
      workspace.threads[idx].messages.append(ChatMessage(role: "user", text: "审查这段代码"))
    }
    let codeThreadId = workspace.selectedThreadId!

    // Switch back to default bot and verify isolation
    workspace.selectBot(defaultId)
    XCTAssertEqual(workspace.selectedBotId, defaultId)
    XCTAssertFalse(workspace.activeBotThreads.contains(where: { $0.id == codeThreadId }))

    // Selecting a thread belonging to codeBot automatically switches active bot
    workspace.selectThread(codeThreadId)
    XCTAssertEqual(workspace.selectedBotId, codeBot.id)

    // Update bot
    workspace.updateBot(codeBot.id, name: "架构专家", roleSummary: .some("评审"))
    XCTAssertEqual(workspace.bots.first(where: { $0.id == codeBot.id })?.name, "架构专家")
    XCTAssertEqual(workspace.bots.first(where: { $0.id == codeBot.id })?.roleSummary, "评审")

    // Default bot cannot be deleted
    XCTAssertFalse(workspace.deleteBot(defaultId))

    // Deleting codeBot preserves non-empty thread under defaultId and switches active bot
    XCTAssertTrue(workspace.deleteBot(codeBot.id))
    XCTAssertFalse(workspace.bots.contains(where: { $0.id == codeBot.id }))
    XCTAssertEqual(workspace.selectedBotId, defaultId)
    XCTAssertEqual(
      workspace.threads.first(where: { $0.id == codeThreadId })?.botId,
      defaultId
    )
  }

  func testProviderPromptInjectsBotInstructionsWhenPresent() {
    let prompt = NativeWorkspace.providerPrompt(
      "请总结变更",
      contextPaths: [],
      botInstructions: "使用精炼中文要点回答。"
    )
    XCTAssertTrue(prompt.contains("[Forge Bot Persona & Isolation Instructions]"))
    XCTAssertTrue(prompt.contains("使用精炼中文要点回答。"))
    XCTAssertTrue(prompt.contains("forge_autopilot_control"))
    XCTAssertTrue(prompt.contains("do not volunteer internal mode labels"))
  }

  @MainActor
  func testBotDraftAndFollowUpQueueAreScopedByBotAndThread() async {
    let tempStore = FileManager.default.temporaryDirectory
      .appendingPathComponent("forge-multibot-queue-\(UUID().uuidString).json")
    defer { try? FileManager.default.removeItem(at: tempStore) }

    let workspace = NativeWorkspace(store: tempStore)
    let defaultId = ForgeBotProfile.defaultId
    let defaultThreadId = workspace.selectedThreadId!
    workspace.draft = "默认草稿"

    guard let workBot = workspace.createBot(name: "工作", mascotStyle: .prismStar) else {
      return XCTFail("Expected createBot to succeed")
    }
    let workThreadId = workspace.selectedThreadId!
    XCTAssertEqual(workspace.draft, "")
    workspace.draft = "工作草稿"

    workspace.pendingBotFollowUps = [
      NativeWorkspace.BotFollowUpItem(botId: defaultId, threadId: defaultThreadId, text: "默认追问"),
      NativeWorkspace.BotFollowUpItem(botId: workBot.id, threadId: workThreadId, text: "工作追问"),
    ]
    XCTAssertEqual(workspace.activePendingBotFollowUps.map(\.text), ["工作追问"])

    // Switching back to default bot isolates draft and active follow-up queue
    workspace.selectBot(defaultId)
    XCTAssertEqual(workspace.draft, "默认草稿")
    XCTAssertEqual(workspace.activePendingBotFollowUps.map(\.text), ["默认追问"])

    // Deleting workBot cleans up its queued follow-ups without touching default bot
    XCTAssertTrue(workspace.deleteBot(workBot.id))
    XCTAssertEqual(workspace.pendingBotFollowUps.map(\.text), ["默认追问"])
  }

  @MainActor
  func testBotDecisionCardsStayVisibleAcrossProjectsWhenRepoIdDiffers() {
    let tempStore = FileManager.default.temporaryDirectory
      .appendingPathComponent("forge-multibot-decisions-\(UUID().uuidString).json")
    defer { try? FileManager.default.removeItem(at: tempStore) }

    let workspace = NativeWorkspace(store: tempStore)
    let defaultId = ForgeBotProfile.defaultId
    workspace.repoId = "repo-current"
    let crossRepoRequest = UserRequestDetail(
      requestId: "req-mail-oauth",
      kind: "user_action_request",
      title: "MailClient OAuth required",
      summary: "Configure OAuth client",
      actionRequired: "grant_permission",
      status: "pending",
      targetRepoId: "repo-other",
      targetScopeKind: "repository",
      updatedAt: "2026-12-19T00:00:00Z"
    )
    let scopedGlobalRequest = UserRequestDetail(
      requestId: "req-global",
      kind: "user_decision_request",
      title: "Approve release note",
      summary: "Review copy",
      actionRequired: "product_decision",
      status: "pending",
      targetRepoId: nil,
      targetScopeKind: "global",
      updatedAt: "2026-12-19T00:00:01Z"
    )
    workspace.userRequests = [crossRepoRequest, scopedGlobalRequest]

    XCTAssertEqual(
      Set(workspace.cachedPendingDecisionCards.map(\.primaryRequest.requestId)),
      Set(["req-mail-oauth", "req-global"])
    )
    XCTAssertEqual(
      Set(workspace.cachedPendingDecisionCards(forBot: defaultId).map(\.primaryRequest.requestId)),
      Set(["req-mail-oauth", "req-global"])
    )
    XCTAssertEqual(workspace.pendingDecisionCount(forBot: defaultId), 2)
  }

  @MainActor
  func testSameRepoTwoBotsIsolateDecisionCardsByRequirementAndInvalidateOnThreadRebind() {
    let tempStore = FileManager.default.temporaryDirectory
      .appendingPathComponent("forge-multibot-samerepo-\(UUID().uuidString).json")
    defer { try? FileManager.default.removeItem(at: tempStore) }

    let workspace = NativeWorkspace(store: tempStore)
    let sharedRepo = "repo-shared"

    guard
      let botA = workspace.createBot(
        name: "Bot A", mascotStyle: .auraOrb, defaultRepoId: sharedRepo),
      let threadAId = workspace.selectedThreadId,
      let botB = workspace.createBot(
        name: "Bot B", mascotStyle: .prismStar, defaultRepoId: sharedRepo),
      let threadBId = workspace.selectedThreadId
    else {
      return XCTFail("Expected two bots on the same repo")
    }

    let now = Date()
    if let idxA = workspace.threads.firstIndex(where: { $0.id == threadAId }) {
      workspace.threads[idxA].repoId = sharedRepo
      workspace.threads[idxA].requirementId = "req-a"
      workspace.threads[idxA].updatedAt = now.addingTimeInterval(-60)
    }
    if let idxB = workspace.threads.firstIndex(where: { $0.id == threadBId }) {
      workspace.threads[idxB].repoId = sharedRepo
      workspace.threads[idxB].requirementId = "req-b"
      workspace.threads[idxB].updatedAt = now
    }

    workspace.userRequests = [
      UserRequestDetail(
        requestId: "ur-a",
        kind: "user_decision_request",
        title: "Question A",
        summary: "For req-a",
        actionRequired: "product_decision",
        status: "pending",
        targetRepoId: sharedRepo,
        targetScopeKind: "repository",
        updatedAt: "2026-12-22T09:00:00Z",
        targetRequirementId: "req-a"
      ),
      UserRequestDetail(
        requestId: "ur-b",
        kind: "user_decision_request",
        title: "Question B",
        summary: "For req-b",
        actionRequired: "product_decision",
        status: "pending",
        targetRepoId: sharedRepo,
        targetScopeKind: "repository",
        updatedAt: "2026-12-22T09:01:00Z",
        targetRequirementId: "req-b"
      ),
      UserRequestDetail(
        requestId: "ur-repo-only",
        kind: "user_decision_request",
        title: "Repo question",
        summary: "No requirement bound",
        actionRequired: "product_decision",
        status: "pending",
        targetRepoId: sharedRepo,
        targetScopeKind: "repository",
        updatedAt: "2026-12-22T09:02:00Z"
      ),
    ]

    // Requirement-bound questions stay strictly isolated per Bot; repo-only goes to most recent thread (botB)
    XCTAssertEqual(
      Set(workspace.cachedPendingDecisionCards(forBot: botA.id).map(\.primaryRequest.requestId)),
      Set(["ur-a"])
    )
    XCTAssertEqual(
      Set(workspace.cachedPendingDecisionCards(forBot: botB.id).map(\.primaryRequest.requestId)),
      Set(["ur-b", "ur-repo-only"])
    )

    // Rebinding threadB's requirementId to req-a without touching userRequests/bots/repoId must invalidate cache
    if let idxA = workspace.threads.firstIndex(where: { $0.id == threadAId }),
      let idxB = workspace.threads.firstIndex(where: { $0.id == threadBId })
    {
      workspace.threads[idxA].requirementId = "req-b"
      workspace.threads[idxB].requirementId = "req-a"
      workspace.threads[idxB].updatedAt = now.addingTimeInterval(30)
    }

    XCTAssertEqual(
      Set(workspace.cachedPendingDecisionCards(forBot: botA.id).map(\.primaryRequest.requestId)),
      Set(["ur-b"])
    )
    XCTAssertEqual(
      Set(workspace.cachedPendingDecisionCards(forBot: botB.id).map(\.primaryRequest.requestId)),
      Set(["ur-a", "ur-repo-only"])
    )
  }

  @MainActor
  func testWaitingDecisionTasksStayIsolatedPerBot() throws {
    let tempStore = FileManager.default.temporaryDirectory
      .appendingPathComponent("forge-multibot-waiting-\(UUID().uuidString).json")
    defer { try? FileManager.default.removeItem(at: tempStore) }

    let workspace = NativeWorkspace(store: tempStore)
    let sharedRepo = "repo-shared"

    guard
      let botA = workspace.createBot(
        name: "Bot A", mascotStyle: .auraOrb, defaultRepoId: sharedRepo),
      let threadAId = workspace.selectedThreadId,
      let botB = workspace.createBot(
        name: "Bot B", mascotStyle: .prismStar, defaultRepoId: sharedRepo),
      let threadBId = workspace.selectedThreadId
    else {
      return XCTFail("Expected two bots on the same repo")
    }

    let now = Date()
    if let idxA = workspace.threads.firstIndex(where: { $0.id == threadAId }) {
      workspace.threads[idxA].repoId = sharedRepo
      workspace.threads[idxA].requirementId = "req-a"
      workspace.threads[idxA].updatedAt = now.addingTimeInterval(-60)
    }
    if let idxB = workspace.threads.firstIndex(where: { $0.id == threadBId }) {
      workspace.threads[idxB].repoId = sharedRepo
      workspace.threads[idxB].requirementId = "req-b"
      workspace.threads[idxB].updatedAt = now
    }

    let recordA = try XCTUnwrap(
      NativeWorkspace.globalActivityRecord([
        "requirementId": "req-a",
        "title": "Wait A",
        "state": "open",
        "status": "waiting_decision",
        "projectId": sharedRepo,
      ]))
    let recordB = try XCTUnwrap(
      NativeWorkspace.globalActivityRecord([
        "requirementId": "req-b",
        "title": "Wait B",
        "state": "open",
        "status": "waiting_decision",
        "projectId": sharedRepo,
      ]))
    workspace.globalActivityRecords = [recordA, recordB]

    XCTAssertEqual(workspace.waitingDecisionTasks(forBot: botA.id).map(\.requirementId), ["req-a"])
    XCTAssertEqual(workspace.waitingDecisionTasks(forBot: botB.id).map(\.requirementId), ["req-b"])
    XCTAssertEqual(workspace.totalPendingDecisionCount(forBot: botA.id), 1)
    XCTAssertEqual(workspace.totalPendingDecisionCount(forBot: botB.id), 1)
  }
}
