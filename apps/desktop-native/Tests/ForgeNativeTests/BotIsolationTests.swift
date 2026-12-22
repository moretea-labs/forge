import XCTest

@testable import ForgeNative

@MainActor
final class BotIsolationTests: XCTestCase {
  func testCreateAndSwitchBotsIsolatesThreadsAndMascotStyle() async throws {
    let dir = FileManager.default.temporaryDirectory
      .appendingPathComponent("forge-bot-isolation-\(UUID().uuidString)", isDirectory: true)
    let storeURL = dir.appendingPathComponent("conversations.json")
    defer { try? FileManager.default.removeItem(at: dir) }

    let workspace = NativeWorkspace(store: storeURL)
    XCTAssertEqual(workspace.bots.count, 1)
    XCTAssertEqual(workspace.activeBot.id, ForgeBotProfile.defaultId)

    _ = workspace.createBot(name: "工作", mascotStyle: .prismStar)
    XCTAssertEqual(workspace.bots.count, 2)
    XCTAssertEqual(workspace.activeBot.name, "工作")
    XCTAssertEqual(workspace.activeBotMascotStyle, .prismStar)
    let workBotId = workspace.selectedBotId
    let workThreadId = workspace.selectedThreadId

    _ = workspace.createBot(name: "生活", mascotStyle: .jellyBuddy)
    XCTAssertEqual(workspace.bots.count, 3)
    XCTAssertEqual(workspace.activeBot.name, "生活")
    XCTAssertEqual(workspace.activeBotMascotStyle, .jellyBuddy)
    let lifeBotId = workspace.selectedBotId
    XCTAssertNotEqual(workspace.selectedThreadId, workThreadId)

    workspace.selectBot(workBotId)
    XCTAssertEqual(workspace.selectedBotId, workBotId)
    XCTAssertEqual(workspace.activeBotMascotStyle, .prismStar)
    XCTAssertEqual(workspace.selectedThreadId, workThreadId)

    await workspace.flushPersistence()

    // Reload from disk and verify bots + selection persist
    let reloaded = NativeWorkspace(store: storeURL)
    XCTAssertEqual(reloaded.bots.count, 3)
    XCTAssertEqual(reloaded.selectedBotId, workBotId)
    XCTAssertEqual(reloaded.activeBot.name, "工作")
    XCTAssertEqual(reloaded.activeBotMascotStyle, .prismStar)
    XCTAssertTrue(reloaded.bots.contains(where: { $0.id == lifeBotId && $0.name == "生活" }))
  }

  func testActivityAndPrimaryNavigationExcludeStandaloneInbox() {
    XCTAssertEqual(ActivityFilterTab.allCases, [.all, .running, .needsMe, .ended])
    XCTAssertEqual(DetaillessDestination.primaryCases, [.bot, .requirements, .workflows])
  }

  func testSwitchingAndUpdatingBotsDoesNotMutateGlobalMascotStore() {
    let originalGlobalStyle = ForgeMascotStore.shared.style
    defer { ForgeMascotStore.shared.style = originalGlobalStyle }

    let sentinelStyle: ForgeBotMascotStyle =
      originalGlobalStyle == .orbitAtom ? .cloudSprite : .orbitAtom
    ForgeMascotStore.shared.style = sentinelStyle

    let dir = FileManager.default.temporaryDirectory
      .appendingPathComponent("forge-bot-mascot-isolation-\(UUID().uuidString)", isDirectory: true)
    let storeURL = dir.appendingPathComponent("conversations.json")
    defer { try? FileManager.default.removeItem(at: dir) }

    let workspace = NativeWorkspace(store: storeURL)
    XCTAssertEqual(ForgeMascotStore.shared.style, sentinelStyle)

    guard let workBot = workspace.createBot(name: "工作", mascotStyle: .prismStar) else {
      return XCTFail("Expected createBot to succeed")
    }
    let workThreadId = workspace.selectedThreadId!
    XCTAssertEqual(workspace.activeBotMascotStyle, .prismStar)
    XCTAssertEqual(ForgeMascotStore.shared.style, sentinelStyle)

    workspace.updateBotMascot(workBot.id, style: .flameCore)
    XCTAssertEqual(workspace.activeBotMascotStyle, .flameCore)
    XCTAssertEqual(ForgeMascotStore.shared.style, sentinelStyle)

    workspace.selectBot(ForgeBotProfile.defaultId)
    XCTAssertEqual(ForgeMascotStore.shared.style, sentinelStyle)

    workspace.selectThread(workThreadId)
    XCTAssertEqual(workspace.activeBotMascotStyle, .flameCore)
    XCTAssertEqual(ForgeMascotStore.shared.style, sentinelStyle)
  }

  func testSendPromptInBotWithoutSwitchingPreservesMainWindowSelection() async {
    let dir = FileManager.default.temporaryDirectory
      .appendingPathComponent("forge-bot-nonswitch-send-\(UUID().uuidString)", isDirectory: true)
    let storeURL = dir.appendingPathComponent("conversations.json")
    defer { try? FileManager.default.removeItem(at: dir) }

    let workspace = NativeWorkspace(store: storeURL)
    guard let workBot = workspace.createBot(name: "工作", mascotStyle: .prismStar),
      let workThreadId = workspace.selectedThreadId
    else {
      return XCTFail("Expected work bot and thread")
    }

    // Main window switches back to default bot
    workspace.selectBot(ForgeBotProfile.defaultId)
    let mainBotId = workspace.selectedBotId
    let mainThreadId = workspace.selectedThreadId
    let beforeWorkCards = BotStreamStore.shared.items(for: workThreadId).count
    let beforeMainCards = BotStreamStore.shared.items(for: mainThreadId).count

    // pinnedMini sends an explicit slash command to workBot without switching selection
    let blockReason = await workspace.sendPromptInBot(
      "/model",
      botId: workBot.id,
      threadId: workThreadId,
      switchSelection: false
    )
    XCTAssertNil(blockReason)
    XCTAssertEqual(workspace.selectedBotId, mainBotId)
    XCTAssertEqual(workspace.selectedThreadId, mainThreadId)
    XCTAssertEqual(BotStreamStore.shared.items(for: workThreadId).count, beforeWorkCards + 1)
    XCTAssertEqual(BotStreamStore.shared.items(for: mainThreadId).count, beforeMainCards)
  }
}
