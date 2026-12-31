import AppKit
import XCTest

@testable import ForgeNative

final class ForgeClientDesktopFeaturesTests: XCTestCase {
  @MainActor
  func testSpotlightControllerInitializesAndTogglesCleanly() {
    let workspace = NativeWorkspace()
    let controller = BotSpotlightPanelController(
      workspace: workspace,
      appearanceStore: ForgeAppearanceStore.shared
    )
    XCTAssertNotNil(controller)
    controller.hide()
  }

  @MainActor
  func testMenuBarControllerInitializesWithStatusItem() {
    let workspace = NativeWorkspace()
    let controller = ForgeMenuBarController(
      workspace: workspace,
      appearanceStore: ForgeAppearanceStore.shared
    )
    XCTAssertNotNil(controller)
  }

  func testShellDecouplesSidebarToggleFromClientMode() throws {
    let shellPath = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent("Sources/ForgeNative/UI/ForgeShellView.swift")
    let source = try String(contentsOf: shellPath, encoding: .utf8)
    XCTAssertFalse(
      source.contains(
        "clientModeRaw = (sidebarCollapsed ? ForgeClientMode.bot : ForgeClientMode.agent).rawValue"),
      "ForgeShellView must keep sidebar visibility independent from clientModeRaw"
    )
    XCTAssertTrue(
      source.contains("sidebarCollapsed.toggle()"),
      "ForgeShellView must still toggle sidebar visibility via ⌘\\"
    )
  }

  func testBotInspectorExposesRealAgentProfilesHooksAndExecutors() throws {
    let capPath = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent("Sources/ForgeNative/UI/BotInspectorCapabilitiesTab.swift")
    let source = try String(contentsOf: capPath, encoding: .utf8)
    XCTAssertTrue(source.contains("botInspectorCapabilities.agentsCustomRoles"))
    XCTAssertTrue(source.contains("model.consultAgentProfile(profile)"))
    XCTAssertTrue(source.contains("botInspectorCapabilities.hooksRouting"))
    XCTAssertTrue(source.contains("botInspectorCapabilities.executors"))
    XCTAssertTrue(source.contains("botInspectorCapabilities.mcpToolsSurface"))
  }

  func testUsageWorkspaceIncludesProjectBreakdownAndReceiptCoverage() throws {
    let libPath = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent("Sources/ForgeNative/UI/UsageBreakdownSection.swift")
    let source = try String(contentsOf: libPath, encoding: .utf8)
    XCTAssertTrue(source.contains("usage.breakdown.projectUsageDistribution"))
    XCTAssertTrue(source.contains("usage.breakdown.receiptCoverageSummary"))
    XCTAssertTrue(source.contains("usage.breakdown.withoutUsageReceiptCount"))
  }

  func testContentRendererAndAttachmentsSupportDownloadAndMissingCheck() throws {
    let fcrPath = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent("Sources/ForgeExtensionHost/ForgeContentRenderer.swift")
    let fcrSource = try String(contentsOf: fcrPath, encoding: .utf8)
    XCTAssertTrue(fcrSource.contains("ForgeRenderedImageBlock"))
    XCTAssertTrue(fcrSource.contains("NSSavePanel"))

    let uiDir = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent("Sources/ForgeNative/UI")
    let inspectorSource =
      try String(
        contentsOf: uiDir.appendingPathComponent("BotInspectorPanel.swift"), encoding: .utf8)
      + "\n"
      + (try String(
        contentsOf: uiDir.appendingPathComponent("BotInspectorPanel+Attachments.swift"),
        encoding: .utf8))
    XCTAssertTrue(inspectorSource.contains("botInspectorAttachments.expired"))
    XCTAssertTrue(inspectorSource.contains("NSSavePanel"))
    XCTAssertTrue(inspectorSource.contains("copyAttachmentSafely"))
    XCTAssertFalse(inspectorSource.contains("try? FileManager.default.copyItem"))
  }

  func testCopyAttachmentSafelyHandlesNewOverwriteSameFileAndMissingSource() throws {
    let fm = FileManager.default
    let dir = fm.temporaryDirectory.appendingPathComponent("forge-att-save-\(UUID().uuidString)")
    try fm.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? fm.removeItem(at: dir) }

    let src = dir.appendingPathComponent("source.txt")
    let dest = dir.appendingPathComponent("dest.txt")
    try Data("v1".utf8).write(to: src)

    try BotInspectorPanel.copyAttachmentSafely(from: src, to: dest, fileManager: fm)
    XCTAssertEqual(try Data(contentsOf: dest), Data("v1".utf8))

    try Data("v2".utf8).write(to: src)
    try BotInspectorPanel.copyAttachmentSafely(from: src, to: dest, fileManager: fm)
    XCTAssertEqual(try Data(contentsOf: dest), Data("v2".utf8))

    try BotInspectorPanel.copyAttachmentSafely(from: src, to: src, fileManager: fm)
    XCTAssertEqual(try Data(contentsOf: src), Data("v2".utf8))

    let missing = dir.appendingPathComponent("missing.txt")
    XCTAssertThrowsError(
      try BotInspectorPanel.copyAttachmentSafely(from: missing, to: dest, fileManager: fm)
    )
    XCTAssertEqual(try Data(contentsOf: dest), Data("v2".utf8))

    let leftovers = try fm.contentsOfDirectory(atPath: dir.path).filter {
      $0.hasPrefix(".forge-save-")
    }
    XCTAssertTrue(leftovers.isEmpty)
  }

  func testExportFilenameSanitizationAndErrorSurfacing() throws {
    XCTAssertEqual(
      ForgeExportFilename.sanitize("feat/auth: fix\\v2\0\nline", extension: "md", fallback: "doc"),
      "feat-auth- fix-v2 line.md"
    )
    XCTAssertEqual(
      ForgeExportFilename.sanitize("   \n\t  ", extension: "md", fallback: "forge-conversation"),
      "forge-conversation.md"
    )
    XCTAssertEqual(
      ForgeExportFilename.sanitize("..secret.md", extension: "md", fallback: "doc"),
      "secret.md"
    )
    XCTAssertEqual(
      ForgeExportFilename.sanitize("design.HTML", extension: "html", fallback: "forge-design"),
      "design.html"
    )

    let uiRoot = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent("Sources/ForgeNative/UI")
    for file in [
      "ForgeSidebarContextList.swift",
      "BotMarkdownReaderSheet.swift",
      "BotDocumentWorkspacePane.swift",
    ] {
      let src = try String(contentsOf: uiRoot.appendingPathComponent(file), encoding: .utf8)
      XCTAssertTrue(src.contains("ForgeExportFilename.sanitize"), "\(file) should sanitize export filenames")
      XCTAssertTrue(src.contains("UTType(filenameExtension:"), "\(file) should use extension-derived UTType")
    }
    for file in ["BotMarkdownReaderSheet.swift", "BotDocumentWorkspacePane.swift"] {
      let src = try String(contentsOf: uiRoot.appendingPathComponent(file), encoding: .utf8)
      XCTAssertTrue(src.contains("markdownReader.saveFailedDetail"), "\(file) should surface write errors")
    }
  }

  func testActivityDetailSurfacesAutopilotObservabilityFields() throws {
    let uiRoot = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent("Sources/ForgeNative/UI")
    let actSource = try String(
      contentsOf: uiRoot.appendingPathComponent("TaskRuntimeObservationSection.swift"),
      encoding: .utf8)
    XCTAssertTrue(actSource.contains("Forge Autopilot"))
    XCTAssertTrue(actSource.contains("task.runtime.unknownStale"))
    XCTAssertTrue(actSource.contains("pendingProcessId"))
  }

  func testWorkflowFlowLayoutAndChildWorkflowExpansion() {
    let graph = WorkflowGraphSpec(
      nodes: [
        WorkflowGraphNodeSpec(
          nodeId: "prep",
          kind: "capability",
          capabilityId: "content.draft",
          workflowId: nil,
          scriptRef: nil,
          approvalPrompt: nil,
          waitSources: [],
          joinPolicy: nil
        ),
        WorkflowGraphNodeSpec(
          nodeId: "xhs_step",
          kind: "workflow",
          capabilityId: nil,
          workflowId: "xhs.publish",
          scriptRef: nil,
          approvalPrompt: nil,
          waitSources: [],
          joinPolicy: nil
        ),
      ],
      edges: [
        WorkflowGraphEdgeSpec(edgeId: "e1", from: "prep", to: "xhs_step", on: "success")
      ]
    )
    let layout = WorkflowFlowLayoutEngine.layout(graph)
    XCTAssertEqual(layout.nodes.count, 2)
    XCTAssertEqual(layout.nodes[0].column, 0)
    XCTAssertEqual(layout.nodes[1].column, 1)
    XCTAssertTrue(layout.nodes[1].node.isChildWorkflow)
    XCTAssertEqual(layout.nodes[1].node.displayTitle, "xhs.publish")
  }

  func testGlobalPrimaryButtonColorCustomization() {
    let darkMonochrome = ForgeTheme.precisionGraphite.withPrimaryButtonColor(
      preset: .monochrome,
      customHex: 0x2563EB
    )
    XCTAssertEqual(darkMonochrome.semantic.primaryButtonBackground, ForgeColorSpec(hex: 0xF2F4F8))

    let cobalt = ForgeTheme.precisionPorcelain.withPrimaryButtonColor(
      preset: .cobalt,
      customHex: 0x2563EB
    )
    XCTAssertEqual(cobalt.semantic.primaryButtonBackground, ForgeColorSpec(hex: 0x2563EB))
    XCTAssertEqual(cobalt.semantic.primaryButtonForeground, ForgeColorSpec(hex: 0xFFFFFF))

    let brightCustom = ForgeTheme.precisionPorcelain.withPrimaryButtonColor(
      preset: .custom,
      customHex: 0xFDE047
    )
    XCTAssertEqual(brightCustom.semantic.primaryButtonForeground, ForgeColorSpec(hex: 0x151821))
  }

  @MainActor
  func testBotLocalIntentRouterAndInlineStreamStore() {
    // Explicit slash command matching stays deterministic
    let slashModel = BotLocalIntentRouter.match("/model")
    XCTAssertEqual(slashModel?.kind, .modelSwitcher)
    XCTAssertTrue(slashModel?.isExplicitSlashCommand == true)
    XCTAssertEqual(slashModel?.confidence, 1.0)
    XCTAssertEqual(BotLocalIntentRouter.match("/theme")?.kind, .appearanceAndButtonColor)
    XCTAssertEqual(BotLocalIntentRouter.match("/vault")?.kind, .credentialVault)
    XCTAssertEqual(BotLocalIntentRouter.match("/schedule")?.kind, .scheduleOverview)
    XCTAssertEqual(BotLocalIntentRouter.match("/workflow")?.kind, .workflowCatalog)
    XCTAssertEqual(BotLocalIntentRouter.match("/provider")?.kind, .providerSetup)
    XCTAssertEqual(BotLocalIntentRouter.match("/extensions")?.kind, .extensionCatalog)
    XCTAssertEqual(BotLocalIntentRouter.match("/usage")?.kind, .usageSummary)

    // HL-03: Natural-language prompts (short or long) are never intercepted locally
    XCTAssertNil(BotLocalIntentRouter.match("帮我切换模型"))
    XCTAssertNil(BotLocalIntentRouter.match("修改按钮颜色"))
    XCTAssertNil(BotLocalIntentRouter.match("打开凭据管理"))
    XCTAssertNil(BotLocalIntentRouter.match("查看定时任务"))
    XCTAssertNil(BotLocalIntentRouter.match("打开工作流画布"))
    XCTAssertNil(BotLocalIntentRouter.match("帮我配置模型"))
    XCTAssertNil(BotLocalIntentRouter.match("查看组件库"))
    XCTAssertNil(BotLocalIntentRouter.match("查看用量"))
    XCTAssertNil(BotLocalIntentRouter.match("分析一下为什么切换模型后延迟变高"))

    let longPrompt = String(repeating: "请帮我分析一下为什么这个模型切换之后还是报错", count: 3)
    XCTAssertNil(BotLocalIntentRouter.match(longPrompt))

    // Slash command suggestions filter
    let suggestions = BotLocalIntentRouter.matchingSlashCommands(for: "/mo")
    XCTAssertEqual(suggestions.map(\.command), ["/model"])

    // BotStreamStore lifecycle: append -> resolve -> bypass
    let store = BotStreamStore(storageURL: nil, loadFromDisk: false)
    let match = BotLocalIntentMatch(
      kind: .modelSwitcher, confidence: 0.92, matchedRule: "nl:切换模型", isExplicitSlashCommand: false)
    let item = store.appendLocalCard(
      threadId: "t-1", afterMessageId: "m-1", userPrompt: "帮我切换模型", match: match)
    XCTAssertTrue(store.heroTransitionedThreadIds.contains("t-1"))
    XCTAssertEqual(store.items(for: "t-1").count, 1)

    store.markResolved(itemId: item.id, threadId: "t-1", summary: "已切换至 Claude")
    XCTAssertEqual(store.items(for: "t-1").first?.resolvedSummary, "已切换至 Claude")

    store.markBypassed(itemId: item.id, threadId: "t-1")
    XCTAssertEqual(store.items(for: "t-1").first?.isBypassedToLLM, true)
  }

  @MainActor
  func testModelStabilityRouterCooldownAndFailover() {
    let router = ModelStabilityRouter()
    let now = Date()

    // Error classification
    XCTAssertTrue(ModelStabilityRouter.isRecoverableError("HTTP 429 rate limit exceeded"))
    XCTAssertTrue(ModelStabilityRouter.isRecoverableError("Request timed out (504)"))
    XCTAssertFalse(ModelStabilityRouter.isRecoverableError("401 unauthorized: invalid api key"))
    XCTAssertFalse(ModelStabilityRouter.isRecoverableError("Task was cancelled"))

    // Exponential backoff: 15s -> 30s
    router.recordFailure(providerId: "openai", errorMessage: "429 rate limit", now: now)
    XCTAssertEqual(router.cooldownRemainingSeconds(for: "openai", now: now), 15)
    router.recordFailure(providerId: "openai", errorMessage: "503 service unavailable", now: now)
    XCTAssertEqual(router.cooldownRemainingSeconds(for: "openai", now: now), 30)

    let profiles = [
      ApiProviderProfileDetail(
        id: "openai",
        providerId: "openai",
        label: "OpenAI",
        endpoint: "https://api.openai.com/v1",
        model: "gpt-5",
        apiProtocol: "openai_responses",
        credentialRef: nil,
        hasKey: true,
        endpointReady: true
      ),
      ApiProviderProfileDetail(
        id: "anthropic",
        providerId: "anthropic",
        label: "Anthropic",
        endpoint: "https://api.anthropic.com",
        model: "claude-sonnet-4-5",
        apiProtocol: "anthropic_messages",
        credentialRef: nil,
        hasKey: true,
        endpointReady: true
      ),
    ]

    // Auto mode proactively switches away from cooled-down primary to healthy fallback
    let autoRoute = router.resolveExecutionRoute(
      selectedProvider: "openai",
      threadModel: nil,
      profiles: profiles,
      codexSignedIn: false,
      policy: DetaillessRoutingPolicy(selectionMode: .auto),
      now: now
    )
    XCTAssertEqual(autoRoute.primaryProvider, "anthropic")
    XCTAssertEqual(autoRoute.primaryModel, "claude-sonnet-4-5")
    XCTAssertNotNil(autoRoute.routeNote)

    // Strict pin keeps primary and suppresses fallback
    let strictRoute = router.resolveExecutionRoute(
      selectedProvider: "openai",
      threadModel: "gpt-5",
      profiles: profiles,
      codexSignedIn: false,
      policy: DetaillessRoutingPolicy(selectionMode: .strictPin, preferredModelId: "gpt-5"),
      now: now
    )
    XCTAssertEqual(strictRoute.primaryProvider, "openai")
    XCTAssertNil(strictRoute.fallbackProvider)

    // Success clears cooldown
    router.recordSuccess(providerId: "openai", now: now)
    XCTAssertNil(router.cooldownRemainingSeconds(for: "openai", now: now))
  }

  func testCodexStyleUnifiedScrollSidebarDedicatedSettingsAndCommandPalette() throws {
    let uiRoot = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent("Sources/ForgeNative/UI")

    let shellSource = try String(
      contentsOf: uiRoot.appendingPathComponent("ForgeShellView.swift"), encoding: .utf8)
    let sidebarSource = try String(
      contentsOf: uiRoot.appendingPathComponent("ForgeSidebarContextList.swift"), encoding: .utf8)
    let settingsSource = try String(
      contentsOf: uiRoot.appendingPathComponent("SettingsWorkspaceView.swift"), encoding: .utf8)
    let paletteSource =
      try String(
        contentsOf: uiRoot.appendingPathComponent("ForgeCommandPaletteOverlay.swift"),
        encoding: .utf8
      ) + "\n"
      + (try String(
        contentsOf: uiRoot.appendingPathComponent("ForgeCommandPaletteQuickActions.swift"),
        encoding: .utf8
      ))

    let destinationSurfaceSource = try String(
      contentsOf: uiRoot.appendingPathComponent("ForgeShellDestinationSurface.swift"),
      encoding: .utf8)
    // 1. Settings hides main sidebar and provides dedicated full-takeover Settings sidebar with Back to app
    XCTAssertTrue(shellSource.contains("if !sidebarCollapsed && !isSettingsSurface"))
    XCTAssertTrue(
      shellSource.contains("onBackToApp: returnFromSettings")
        || destinationSurfaceSource.contains("onBackToApp: onReturnFromSettings"))
    let microViewsSource = try String(
      contentsOf: uiRoot.appendingPathComponent("ForgeShellMicroViews.swift"), encoding: .utf8)
    XCTAssertTrue(
      shellSource.contains("forge.shell.navBack")
        || microViewsSource.contains("forge.shell.navBack"))
    XCTAssertTrue(
      shellSource.contains("forge.shell.navForward")
        || microViewsSource.contains("forge.shell.navForward"))
    XCTAssertTrue(settingsSource.contains("settings.backToApp"))
    XCTAssertTrue(settingsSource.contains("L10n.t(\"settings.backToApp\")"))

    // 2. Sidebar tools scroll inside the unified ForgeScrollView alongside pinned/projects/recent threads
    XCTAssertTrue(sidebarSource.contains("ForgeScrollView {"))
    XCTAssertTrue(sidebarSource.contains("ForgeSidebarToolsSection("))
    XCTAssertTrue(sidebarSource.contains("ForgeSidebarProjectsSection("))
    XCTAssertTrue(sidebarSource.contains("L10n.t(\"sidebar.pinned\")"))
    XCTAssertTrue(sidebarSource.contains("togglePinThread("))

    // 3. Command Palette supports bottom category filter tabs and shortcut badges
    XCTAssertTrue(paletteSource.contains("CommandPaletteCategory"))
    XCTAssertTrue(paletteSource.contains("⌘N"))
    XCTAssertTrue(paletteSource.contains("⌘,"))
  }

  @MainActor
  func testThreadPinningRoundTripsThroughIndexEntryAndWorkspaceToggle() {
    let workspace = NativeWorkspace()
    let initialId =
      workspace.threads.first?.id
      ?? {
        workspace.newThread()
        return workspace.threads[0].id
      }()
    XCTAssertNotEqual(workspace.threads.first(where: { $0.id == initialId })?.isPinned, true)

    workspace.togglePinThread(initialId)
    let pinnedThread = workspace.threads.first(where: { $0.id == initialId })
    XCTAssertEqual(pinnedThread?.isPinned, true)

    let entry = ThreadIndexEntry(from: pinnedThread!)
    XCTAssertEqual(entry.isPinned, true)
    XCTAssertEqual(entry.makeStubThread().isPinned, true)

    workspace.togglePinThread(initialId)
    XCTAssertNil(workspace.threads.first(where: { $0.id == initialId })?.isPinned)
  }

  @MainActor
  func testThreadArchivingRoundTripsThroughIndexEntryAndWorkspaceToggle() {
    let workspace = NativeWorkspace()
    let initialId =
      workspace.threads.first?.id
      ?? {
        workspace.newThread()
        return workspace.threads[0].id
      }()
    workspace.togglePinThread(initialId)
    XCTAssertEqual(workspace.threads.first(where: { $0.id == initialId })?.isPinned, true)

    workspace.toggleArchiveThread(initialId)
    let archivedThread = workspace.threads.first(where: { $0.id == initialId })
    XCTAssertEqual(archivedThread?.isArchived, true)
    XCTAssertNil(archivedThread?.isPinned)
    XCTAssertNotEqual(workspace.selectedThreadId, initialId)

    // Pinning an archived thread must be a no-op
    workspace.togglePinThread(initialId)
    XCTAssertNil(workspace.threads.first(where: { $0.id == initialId })?.isPinned)

    // Deleting the active thread must skip archived threads
    if let activeToDelete = workspace.selectedThreadId {
      workspace.deleteThread(activeToDelete)
      XCTAssertNotEqual(workspace.selectedThreadId, initialId)
    } else {
      XCTFail("Expected an active thread to be selected after archiving")
    }

    let entry = ThreadIndexEntry(from: archivedThread!)
    XCTAssertEqual(entry.isArchived, true)
    XCTAssertEqual(entry.makeStubThread().isArchived, true)

    workspace.toggleArchiveThread(initialId)
    XCTAssertNil(workspace.threads.first(where: { $0.id == initialId })?.isArchived)
  }

  func testBotHeaderModeToggleNewThreadAndSingleAnchorPopovers() throws {
    let uiRoot = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent("Sources/ForgeNative/UI")

    let botHeader = try String(
      contentsOf: uiRoot.appendingPathComponent("BotChatView+Header.swift"), encoding: .utf8)
    let routing = try String(
      contentsOf: uiRoot.appendingPathComponent("BotComposerPanel+Routing.swift"), encoding: .utf8)
    let agentView = try String(
      contentsOf: uiRoot.appendingPathComponent("AgentSessionView.swift"), encoding: .utf8)
    let shell = try String(
      contentsOf: uiRoot.appendingPathComponent("ForgeShellView.swift"), encoding: .utf8)

    XCTAssertFalse(botHeader.contains("bot.header.modeToggle"))
    XCTAssertTrue(botHeader.contains("bot.header.newThread"))
    XCTAssertTrue(botHeader.contains("bot.header.threadHistory"))
    XCTAssertFalse(routing.contains("切换到 Agent 工作台"))
    XCTAssertFalse(agentView.contains("agent.header.modeToggle"))
    XCTAssertTrue(agentView.contains("if let anchor = navigationStore.botReturnAnchor"))
    XCTAssertTrue(agentView.contains("AgentReturnToBotPill(botName: anchor.botName)"))
    XCTAssertTrue(shell.contains(#"@SceneStorage("forge.v4.sidebarCollapsed")"#))
  }

  func testBotSwitcherChromeDeduplicationAndUnifiedIndicator() throws {
    XCTAssertTrue(ForgeBotSwitcherChromeLogic.shouldShowHeaderBotSwitcher(sidebarCollapsed: true))
    XCTAssertFalse(ForgeBotSwitcherChromeLogic.shouldShowHeaderBotSwitcher(sidebarCollapsed: false))

    XCTAssertEqual(
      ForgeBotSwitcherChromeLogic.indicatorState(
        selectedBotId: "a",
        currentHasPending: true,
        runningBotIds: ["b"],
        pendingDecisionCountByBot: ["b": 2]
      ),
      .currentPending
    )
    XCTAssertEqual(
      ForgeBotSwitcherChromeLogic.indicatorState(
        selectedBotId: "a",
        currentHasPending: false,
        runningBotIds: ["b"],
        pendingDecisionCountByBot: ["b": 1]
      ),
      .otherPending
    )
    XCTAssertEqual(
      ForgeBotSwitcherChromeLogic.indicatorState(
        selectedBotId: "a",
        currentHasPending: false,
        runningBotIds: ["b"],
        pendingDecisionCountByBot: [:]
      ),
      .otherRunning
    )
    XCTAssertEqual(
      ForgeBotSwitcherChromeLogic.indicatorState(
        selectedBotId: "a",
        currentHasPending: false,
        runningBotIds: ["a"],
        pendingDecisionCountByBot: [:]
      ),
      .none
    )

    let uiRoot = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent("Sources/ForgeNative/UI")
    let botHeader = try String(
      contentsOf: uiRoot.appendingPathComponent("BotChatView+Header.swift"), encoding: .utf8)
    let sidebar = try String(
      contentsOf: uiRoot.appendingPathComponent("ForgeSidebarContextList.swift"), encoding: .utf8)
    XCTAssertTrue(botHeader.contains("shouldShowHeaderBotSwitcher(sidebarCollapsed: sidebarCollapsed)"))
    XCTAssertTrue(botHeader.contains("isRunning: model.runningBotIds.contains(bot.id)"))
    XCTAssertTrue(sidebar.contains("totalPendingDecisionCount(forBot: bot.id)"))
    XCTAssertTrue(sidebar.contains("ForgeBotSwitcherChromeLogic.indicatorState("))
  }

  func testBrowserWorkbenchUnificationAndOverflowMenu() throws {
    let uiRoot = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent("Sources/ForgeNative/UI")

    let sidebarNav = try String(
      contentsOf: uiRoot.appendingPathComponent("ForgeSidebarNavigationSections.swift"),
      encoding: .utf8)
    let browserSlot = try String(
      contentsOf: uiRoot.appendingPathComponent("BrowserSplitDrawerSlot.swift"), encoding: .utf8)
    let browserView = try String(
      contentsOf: uiRoot.appendingPathComponent("BrowserWorkspaceView.swift"), encoding: .utf8)
    let browserTools = try String(
      contentsOf: uiRoot.appendingPathComponent("BrowserPageToolsMenu.swift"), encoding: .utf8)

    XCTAssertTrue(sidebarNav.contains("isBrowserOpen"))
    XCTAssertTrue(sidebarNav.contains("onToggleHidden: onToggleHidden"))
    XCTAssertTrue(sidebarNav.contains("onRemove: onRemove"))
    XCTAssertTrue(browserSlot.contains("onRestorePreviousDestination"))
    XCTAssertFalse(browserView.contains("BrowserBookmarksToolbarButton("))
    XCTAssertFalse(browserView.contains("BrowserHistoryToolbarButton("))
    XCTAssertFalse(browserView.contains("BrowserDownloadsToolbarButton("))
    XCTAssertTrue(browserTools.contains("browser.header.overflowMenu"))
  }

  func testBotSpotlightPanelPolicySeparatesTransientFromPinnedAndScopesEscape() {
    // Resign-key policy: transient hides, pinned Mini Bot stays visible
    XCTAssertTrue(
      BotSpotlightPanelPolicy.shouldHideOnResignKey(
        mode: .transientSpotlight, hasChildWindows: false, isPopoverKeyWindow: false))
    XCTAssertFalse(
      BotSpotlightPanelPolicy.shouldHideOnResignKey(
        mode: .transientSpotlight, hasChildWindows: true, isPopoverKeyWindow: false))
    XCTAssertFalse(
      BotSpotlightPanelPolicy.shouldHideOnResignKey(
        mode: .transientSpotlight, hasChildWindows: false, isPopoverKeyWindow: true))
    XCTAssertFalse(
      BotSpotlightPanelPolicy.shouldHideOnResignKey(
        mode: .pinnedMini, hasChildWindows: false, isPopoverKeyWindow: false))

    // Escape key must only be consumed when the Spotlight panel itself is key and targeted
    XCTAssertTrue(
      BotSpotlightPanelPolicy.shouldConsumeEscapeEvent(
        isPanelKeyWindow: true, eventMatchesPanel: true))
    XCTAssertFalse(
      BotSpotlightPanelPolicy.shouldConsumeEscapeEvent(
        isPanelKeyWindow: true, eventMatchesPanel: false))
    XCTAssertFalse(
      BotSpotlightPanelPolicy.shouldConsumeEscapeEvent(
        isPanelKeyWindow: false, eventMatchesPanel: true))

    // Multi-screen / off-screen bounds clamping
    let visible = NSRect(x: 1440, y: 0, width: 1920, height: 1080)
    let offRightTop = NSRect(x: 5000, y: 2000, width: 640, height: 420)
    let clampedRT = BotSpotlightPanelPolicy.clampedFrame(offRightTop, within: visible, margin: 16)
    XCTAssertEqual(clampedRT.maxX, visible.maxX - 16)
    XCTAssertEqual(clampedRT.maxY, visible.maxY - 16)

    let offLeftBottom = NSRect(x: 0, y: -500, width: 640, height: 420)
    let clampedLB = BotSpotlightPanelPolicy.clampedFrame(offLeftBottom, within: visible, margin: 16)
    XCTAssertEqual(clampedLB.minX, visible.minX + 16)
    XCTAssertEqual(clampedLB.minY, visible.minY + 16)

    // Collection behavior drops .transient when pinned
    XCTAssertTrue(
      BotSpotlightPanelPolicy.collectionBehavior(for: .transientSpotlight).contains(.transient))
    XCTAssertFalse(
      BotSpotlightPanelPolicy.collectionBehavior(for: .pinnedMini).contains(.transient))

    // Expanding from pinned Mini Bot restores diverged botId/threadId without touching transient mode
    let transientHandover = BotSpotlightPanelPolicy.handoverTarget(
      mode: .transientSpotlight,
      pinnedBotId: "bot-b",
      pinnedThreadId: "thread-b",
      selectedBotId: "bot-a",
      selectedThreadId: "thread-a"
    )
    XCTAssertNil(transientHandover.restoreBotId)
    XCTAssertNil(transientHandover.restoreThreadId)

    let pinnedDiverged = BotSpotlightPanelPolicy.handoverTarget(
      mode: .pinnedMini,
      pinnedBotId: "bot-b",
      pinnedThreadId: "thread-b",
      selectedBotId: "bot-a",
      selectedThreadId: "thread-a"
    )
    XCTAssertEqual(pinnedDiverged.restoreBotId, "bot-b")
    XCTAssertEqual(pinnedDiverged.restoreThreadId, "thread-b")

    let pinnedAligned = BotSpotlightPanelPolicy.handoverTarget(
      mode: .pinnedMini,
      pinnedBotId: "bot-a",
      pinnedThreadId: "thread-a",
      selectedBotId: "bot-a",
      selectedThreadId: "thread-a"
    )
    XCTAssertNil(pinnedAligned.restoreBotId)
    XCTAssertNil(pinnedAligned.restoreThreadId)
  }
}
