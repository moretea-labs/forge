import XCTest
@testable import ForgeNative

final class CrossSurfaceDecisionClosureTests: XCTestCase {
  private var uiDir: URL {
    URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent("Sources/ForgeNative/UI")
  }

  func testQuotedDecisionFormatsPromptPrefixWithMetadataAndSummary() {
    let decision = BotQuotedDecision(
      id: "req-42",
      title: "Approve production release",
      projectName: "Forge",
      summary: "Confirm macOS v0.1.153 rollout",
      requirementId: "REQ-42",
      requestId: "ur-42"
    )
    let prefix = decision.formattedPromptPrefix
    XCTAssertTrue(prefix.contains("Approve production release"))
    XCTAssertTrue(prefix.contains("Forge"))
    XCTAssertTrue(prefix.contains("Requirement: REQ-42"))
    XCTAssertTrue(prefix.contains("Request: ur-42"))
    XCTAssertTrue(prefix.contains("> Confirm macOS v0.1.153 rollout"))
    XCTAssertTrue(prefix.hasSuffix("\n\n"))
  }

  func testSpotlightSupportsInlineQuotedDecisionWaitingTasksAndLiveObservation() throws {
    let spotlight = try String(
      contentsOf: uiDir.appendingPathComponent("BotSpotlightView.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(spotlight.contains("userRequestsStatusStore: UserRequestsStatusStore"))
    XCTAssertTrue(spotlight.contains("globalActivityStore: GlobalActivityStore"))
    XCTAssertTrue(spotlight.contains("quotedDecisionByBotId"))
    XCTAssertTrue(spotlight.contains("botSpotlight.quotedDecisionStrip"))
    XCTAssertTrue(spotlight.contains("waitingDecisionTasks: currentWaitingDecisions"))
    XCTAssertTrue(spotlight.contains("onQuoteDecision:"))
    XCTAssertTrue(spotlight.contains("onHandleWaitingTask:"))
    XCTAssertTrue(spotlight.contains("onOpenSettings:"))
    XCTAssertTrue(spotlight.contains("formattedPromptPrefix"))
    XCTAssertTrue(spotlight.contains("workspace.waitingDecisionTasks(forBot: bot.id, limit: 5).count"))
  }

  func testMenuBarSupportsInlineDecisionResolutionAndErrorRecovery() throws {
    let menuBar = try String(
      contentsOf: uiDir.appendingPathComponent("ForgeMenuBarPopoverView.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(menuBar.contains("UserRequestDecisionActions("))
    XCTAssertTrue(menuBar.contains("compact: true"))
    XCTAssertTrue(menuBar.contains("resolveMenuBarDecision("))
    XCTAssertTrue(menuBar.contains("ForgeRecoverableErrorBanner("))
    XCTAssertTrue(menuBar.contains("menubar.decisions.copyErrorDiagnostics"))
    XCTAssertTrue(menuBar.contains("onOpenSettings:"))
  }

  func testBotDecisionCardsSectionRoutesQuoteAndSettingsCallbacks() throws {
    let section = try String(
      contentsOf: uiDir.appendingPathComponent("BotDecisionCardsSection.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(section.contains("onQuoteDecision: ((BotQuotedDecision) -> Void)? = nil"))
    XCTAssertTrue(section.contains("onHandleWaitingTask: ((String) -> Void)? = nil"))
    XCTAssertTrue(section.contains("onOpenSettings: ((SettingsTab) -> Void)? = nil"))
    XCTAssertTrue(section.contains("emitQuoteDecision("))
    XCTAssertTrue(section.contains("userRequestsStatusStore.resolving"))
  }
}
