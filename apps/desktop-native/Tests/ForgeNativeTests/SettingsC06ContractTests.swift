import XCTest

@testable import ForgeNative

final class SettingsC06ContractTests: XCTestCase {
  func testSettingsTabsCoverAllC06DomainsAndSearchKeywords() {
    XCTAssertEqual(
      SettingsTab.allCases,
      [.general, .bot, .models, .credentials, .security, .usage, .backup, .runtime]
    )
    XCTAssertTrue(SettingsTab.bot.matchesSearch("spotlight"))
    XCTAssertTrue(SettingsTab.usage.matchesSearch("budget"))
    XCTAssertTrue(SettingsTab.security.matchesSearch("permissions"))
    XCTAssertTrue(SettingsTab.credentials.matchesSearch("connections"))
    XCTAssertTrue(SettingsTab.backup.matchesSearch("data"))
    XCTAssertTrue(SettingsTab.runtime.matchesSearch("advanced"))
  }

  func testObservableUsageSummaryAggregatesRealReceiptsAndMarksUnobservedCostUnknown() {
    let receiptMsg = ChatMessage(
      role: "assistant",
      text: "done",
      usage: AgentTokenUsage(
        inputTokens: 1200, outputTokens: 300, totalTokens: 1500, reportedRounds: 1, totalRounds: 1),
      providerUsed: "openai",
      modelUsed: "gpt-5.2"
    )
    let missingReceiptMsg = ChatMessage(
      role: "assistant",
      text: "no usage receipt",
      usage: nil,
      providerUsed: "openai",
      modelUsed: "gpt-5.2"
    )
    let userMsg = ChatMessage(role: "user", text: "hello")
    let thread = ChatThread(
      title: "T1",
      provider: "openai",
      model: "gpt-5.2",
      messages: [userMsg, receiptMsg, missingReceiptMsg]
    )

    let autopilot = AutopilotStatusDetail(
      authorized: true,
      providerReady: true,
      runtimeActive: true,
      requiresReapproval: false,
      requirementRevision: 1,
      approvedRevision: 1,
      runStatus: "paused",
      runId: "run_1",
      pendingProcessId: nil,
      pendingCommandRequestId: nil,
      stopReason: "max_total_tokens_reached",
      currentPlanId: nil,
      lastSummary: nil,
      evidenceRefs: [],
      updatedAt: nil,
      model: "gpt-5.2",
      promptTokens: 800,
      completionTokens: 200,
      totalTokens: 1000,
      maxTotalTokens: 1000,
      turns: 4,
      maxTurns: 20,
      toolCalls: 6,
      maxToolCalls: 50,
      checkpointPlanIds: []
    )

    let summary = ObservableUsageSummary.build(
      threads: [thread],
      autopilotStatuses: ["REQ-1": autopilot]
    )

    XCTAssertEqual(summary.inputTokens, 1200)
    XCTAssertEqual(summary.outputTokens, 300)
    XCTAssertEqual(summary.totalTokens, 1500)
    XCTAssertEqual(summary.assistantMessages, 2)
    XCTAssertEqual(summary.receiptMessages, 1)
    XCTAssertEqual(summary.missingReceiptMessages, 1)
    XCTAssertTrue(summary.observedCostLabel.contains("未知"))
    XCTAssertTrue(summary.observedQuotaLabel.contains("未知"))
    XCTAssertEqual(summary.modelRows.count, 1)
    XCTAssertEqual(summary.modelRows.first?.totalTokens, 1500)
    XCTAssertEqual(summary.modelRows.first?.missingReceiptMessages, 1)
    XCTAssertEqual(summary.autopilotRows.count, 1)
    XCTAssertEqual(summary.autopilotRows.first?.needsBudgetRenewal, true)
    XCTAssertEqual(summary.autopilotRows.first?.maxTotalTokens, 1000)
  }

  func testLocalVaultStateParsingAndBridgeContract() {
    XCTAssertTrue(ForgeBridge.allowed.contains("read_local_vault_state"))
    XCTAssertTrue(ForgeBridge.allowed.contains("local_vault_control"))
    XCTAssertTrue(ForgeBridgeReadCoalescer.isCoalesceable("read_local_vault_state"))
    XCTAssertTrue(ForgeBridgeReadCoalescer.shouldInvalidateReadCache("local_vault_control"))

    let parsed = NativeWorkspace.localVaultState([
      "localVault": [
        "nativeOwnerAttached": true,
        "unlocked": true,
        "expiresAt": "2026-12-16T13:12:48.818Z",
      ],
      "keychainStatus": "ready",
      "entryCount": 1,
      "entries": [
        [
          "id": "49b472bc-ac2b-4153-b54d-dd5c594f2d7b",
          "origin": "https://accounts.example.com",
          "account": "user@example.com",
          "kind": "password",
          "createdAt": "2026-12-16T11:10:48.871Z",
          "updatedAt": "2026-12-16T11:10:48.871Z",
        ]
      ],
    ])
    XCTAssertTrue(parsed.status.nativeOwnerAttached)
    XCTAssertTrue(parsed.status.unlocked)
    XCTAssertEqual(parsed.status.keychainLabel, "Keychain 就绪")
    XCTAssertNotNil(parsed.status.expiresSummary)
    XCTAssertEqual(parsed.entries.count, 1)
    XCTAssertEqual(parsed.entries.first?.origin, "https://accounts.example.com")
    XCTAssertEqual(parsed.entries.first?.kindLabel, "密码")
  }
}
