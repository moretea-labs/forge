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

  func testSubsystemFloatingBotDockGuardsActiveBaselineAndAchievesCrossSurfaceParity() throws {
    XCTAssertTrue(SubsystemFloatingBotDock.shouldOverwriteActiveTurnBaseline(isBusy: false))
    XCTAssertFalse(SubsystemFloatingBotDock.shouldOverwriteActiveTurnBaseline(isBusy: true))

    let dock = try String(
      contentsOf: uiDir.appendingPathComponent("SubsystemFloatingBotDock.swift"),
      encoding: .utf8
    )
    XCTAssertFalse(dock.contains("hasPendingDecision: false"))
    XCTAssertTrue(dock.contains("hasPendingDecision: hasPendingDecision"))
    XCTAssertTrue(dock.contains("BotDecisionCardsSection("))
    XCTAssertTrue(dock.contains("BotQueuedFollowUpRow("))
    XCTAssertTrue(dock.contains("subsystem.botDock.quotedDecisionStrip"))
    XCTAssertTrue(dock.contains("subsystem.botDock.pendingDecisionDot"))
    XCTAssertTrue(dock.contains("shouldOverwriteActiveTurnBaseline(isBusy: isBusy)"))

    let hostView = try String(
      contentsOf: uiDir.appendingPathComponent("SubsystemDirectWorkspaceView.swift"),
      encoding: .utf8
    )
    XCTAssertFalse(hostView.contains("model.draft ="))
    XCTAssertTrue(hostView.contains("model.sendPromptInBot("))
    XCTAssertTrue(hostView.contains("pendingDecisionCards: model.cachedPendingDecisionCards(forBot:"))
    XCTAssertTrue(hostView.contains("pendingFollowUps: model.pendingBotFollowUps("))
  }

  func testDecisionNoteFormattingAndShortRequestId() {
    XCTAssertEqual(
      UserRequestDecisionActions.formattedDecision(base: "approved", note: ""),
      "approved"
    )
    XCTAssertEqual(
      UserRequestDecisionActions.formattedDecision(base: "approved", note: "   "),
      "approved"
    )
    XCTAssertEqual(
      UserRequestDecisionActions.formattedDecision(base: "approved", note: " ship v0.1.161 "),
      "approved: ship v0.1.161"
    )
    XCTAssertEqual(
      UserRequestDecisionActions.formattedDecision(base: "rejected", note: "wait for tests"),
      "rejected: wait for tests"
    )
    XCTAssertEqual(UserRequestProvenanceStrip.shortRequestId("ur-short"), "ur-short")
    XCTAssertEqual(
      UserRequestProvenanceStrip.shortRequestId("ur-1234567890abcdef"),
      "ur-123456789…"
    )
  }

  func testCrossSurfaceDraftOnlyVoiceDictationAndProvenanceParity() throws {
    let spotlight = try String(
      contentsOf: uiDir.appendingPathComponent("BotSpotlightView.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(spotlight.contains("VoiceDictationTriggerButton("))
    XCTAssertTrue(spotlight.contains("VoiceDictationInlineAccessory("))
    XCTAssertTrue(spotlight.contains("!voiceDictation.blocksSend"))
    XCTAssertTrue(spotlight.contains("AgentVoiceDictation.mergedDraft("))

    let quickComposer = try String(
      contentsOf: uiDir.appendingPathComponent("ForgeBotQuickComposerOverlay.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(quickComposer.contains("VoiceDictationTriggerButton("))
    XCTAssertTrue(quickComposer.contains("VoiceDictationInlineAccessory("))
    XCTAssertTrue(quickComposer.contains("!voiceDictation.blocksSend"))

    let dock = try String(
      contentsOf: uiDir.appendingPathComponent("SubsystemFloatingBotDock.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(dock.contains("VoiceDictationTriggerButton("))
    XCTAssertTrue(dock.contains("VoiceDictationInlineAccessory("))
    XCTAssertTrue(dock.contains("!voiceDictation.blocksSend"))

    let cards = try String(
      contentsOf: uiDir.appendingPathComponent("BotDecisionCardsSection.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(cards.contains("UserRequestProvenanceStrip(request: req)"))
    XCTAssertTrue(cards.contains("resolveDecision(req, decision: decision, dismiss: false)"))

    let taskDetail = try String(
      contentsOf: uiDir.appendingPathComponent("TaskDetailPaneView.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(taskDetail.contains("UserRequestProvenanceStrip(request: request)"))
    XCTAssertTrue(taskDetail.contains("request.localizedActionRequired"))

    let menuBar = try String(
      contentsOf: uiDir.appendingPathComponent("ForgeMenuBarPopoverView.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(menuBar.contains("UserRequestProvenanceStrip(request: req)"))

    let steering = try String(
      contentsOf: uiDir.appendingPathComponent("ActivitySteeringComposer.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(steering.contains("VoiceDictationTriggerButton("))
    XCTAssertTrue(steering.contains("VoiceDictationInlineAccessory("))
    XCTAssertTrue(steering.contains("!voiceDictation.blocksSend"))
    XCTAssertTrue(steering.contains("AgentVoiceDictation.mergedDraft("))
  }

  func testAnnotatedDecisionOutcomeLabelPreservesApprovalStatusAndNote() {
    let enApproved = L10n.t("workspace.inbox.statusApproved", language: .en)
    let enRejected = L10n.t("workspace.inbox.statusRejected", language: .en)
    let enHandled = L10n.t("workspace.inbox.statusHandled", language: .en)

    XCTAssertEqual(NativeWorkspace.decisionOutcomeLabel(for: "approved", language: .en), enApproved)
    XCTAssertEqual(
      NativeWorkspace.decisionOutcomeLabel(for: "approved: ship v0.1.163", language: .en),
      "\(enApproved) · ship v0.1.163"
    )
    XCTAssertEqual(NativeWorkspace.decisionOutcomeLabel(for: "rejected", language: .en), enRejected)
    XCTAssertEqual(
      NativeWorkspace.decisionOutcomeLabel(for: "rejected: wait for tests", language: .en),
      "\(enRejected) · wait for tests"
    )
    XCTAssertEqual(NativeWorkspace.decisionOutcomeLabel(for: "approved:", language: .en), enApproved)
    XCTAssertEqual(NativeWorkspace.decisionOutcomeLabel(for: "custom_action", language: .en), enHandled)

    let zhApproved = L10n.t("workspace.inbox.statusApproved", language: .zhHans)
    XCTAssertEqual(
      NativeWorkspace.decisionOutcomeLabel(for: "approved: 立即发布", language: .zhHans),
      "\(zhApproved) · 立即发布"
    )
  }

  func testUnifiedPersistentPluginAuthorizationParsingFormattingAndCrossSurfaceParity() throws {
    let payload: [String: Any] = [
      "authorizations": [
        [
          "grantId": "grant-gh-1",
          "pluginId": "github",
          "capabilityId": "github.pull_requests",
          "target": ["kind": "repository", "id": "moretea-labs/forge"],
          "scopes": ["pr.read", "pr.write"],
          "riskCeiling": "remote_write",
          "expiresAt": "2027-02-01T12:30:00Z",
        ],
        [
          "grantId": "grant-gmail-1",
          "pluginId": "gmail",
          "capabilityId": "gmail.read",
          "target": ["kind": "account", "id": "me@example.com"],
          "scopes": ["mail.read"],
          "riskCeiling": "readonly",
          "expiresAt": "2027-02-02T08:00:00.000Z",
        ],
      ],
      "totalCount": 2,
      "truncated": false,
    ]

    let allSnapshot = NativeWorkspace.pluginAuthorizationSnapshot(payload, pluginId: nil)
    XCTAssertEqual(allSnapshot?.pluginId, PluginAuthorizationSnapshot.allPluginsScopeId)
    XCTAssertEqual(allSnapshot?.items.count, 2)
    XCTAssertEqual(allSnapshot?.items.first?.isHighRisk, true)
    XCTAssertEqual(allSnapshot?.items.last?.isHighRisk, false)
    XCTAssertFalse(allSnapshot?.items.first?.formattedExpiresAt.isEmpty ?? true)

    let singlePayload: [String: Any] = [
      "authorizations": [
        [
          "grantId": "grant-gh-1",
          "pluginId": "github",
          "capabilityId": "github.pull_requests",
          "target": ["kind": "repository", "id": "moretea-labs/forge"],
          "scopes": ["pr.read"],
          "riskCeiling": "readonly",
          "expiresAt": "2027-02-01T12:30:00Z",
        ]
      ],
      "totalCount": 1,
      "truncated": false,
    ]
    let singleSnapshot = NativeWorkspace.pluginAuthorizationSnapshot(singlePayload, pluginId: "github")
    XCTAssertEqual(singleSnapshot?.pluginId, "github")
    XCTAssertEqual(singleSnapshot?.items.count, 1)
    XCTAssertNil(NativeWorkspace.pluginAuthorizationSnapshot(singlePayload, pluginId: "gmail"))

    if let allSnapshot {
      XCTAssertNotNil(
        NativeWorkspace.pluginAuthorizationRevocationWarning(
          grantId: "grant-gh-1", refreshed: allSnapshot
        )
      )
      XCTAssertNil(
        NativeWorkspace.pluginAuthorizationRevocationWarning(
          grantId: "grant-revoked", refreshed: allSnapshot
        )
      )
    }

    let settingsPerms = try String(
      contentsOf: uiDir.appendingPathComponent("SettingsPermissionsSection.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(settingsPerms.contains("PluginAuthorizationGrantListView("))
    XCTAssertTrue(settingsPerms.contains("model.loadAllPluginAuthorizations()"))
    XCTAssertTrue(settingsPerms.contains("settings.permissions.activeGrants.title"))

    let settingsConnections = try String(
      contentsOf: uiDir.appendingPathComponent("SettingsConnectionsSection.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(settingsConnections.contains("settings.connections.manageActiveGrants"))
    XCTAssertTrue(settingsConnections.contains("ForgeWindowRouter.shared.openSettings(.security)"))

    let libraryDetail = try String(
      contentsOf: uiDir.appendingPathComponent("LibraryWorkspaceViews+DetailSheets.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(libraryDetail.contains("PluginAuthorizationGrantListView("))
  }
}
