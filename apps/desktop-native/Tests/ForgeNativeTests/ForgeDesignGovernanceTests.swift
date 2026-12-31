import XCTest

@testable import ForgeNative

/// Automated design governance gate for Forge Client V3:
/// - Zero hardcoded dark-only appearance locks
/// - Zero legacy ForgePalette / ForgeGlyph / ForgeSurfaceCard / ForgeDisclosureCard
/// - Zero legacy beveled buttons, segmented pickers, checkboxes, roundedBorder text fields, or SwiftUI materials
/// - Zero legacy dual-router overrides (detaillessSurfaceOverride, ForgeSidebarDestination)
/// - Single unified ForgePageShell across all destinations
final class ForgeDesignGovernanceTests: XCTestCase {
  private var sourceRoot: URL {
    URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent("Sources/ForgeNative")
  }

  private func allSwiftFiles() throws -> [URL] {
    let enumerator = FileManager.default.enumerator(
      at: sourceRoot,
      includingPropertiesForKeys: nil
    )
    var files: [URL] = []
    while let url = enumerator?.nextObject() as? URL {
      if url.pathExtension == "swift" {
        files.append(url)
      }
    }
    return files.sorted { $0.path < $1.path }
  }

  func testAppAndThemeSupportDualAppearance() throws {
    let appSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("ForgeNativeApp.swift"),
      encoding: .utf8
    )
    XCTAssertFalse(appSource.contains(".preferredColorScheme(.dark)"))
    XCTAssertTrue(appSource.contains("ForgeAppearanceStore"))
    XCTAssertTrue(appSource.contains("ForgeShellView"))
  }

  func testZeroLegacyVisualTokensCardsAndControls() throws {
    let forbiddenTokens = [
      "ForgePalette.",
      "ForgeSurfaceCard",
      "ForgeDisclosureCard",
      "ForgeGlyph",
      "ForgeSidebarDestination",
      "detaillessSurfaceOverride",
      ".buttonStyle(.bordered)",
      ".buttonStyle(.borderedProminent)",
      ".buttonStyle(.borderless)",
      ".buttonStyle(.link)",
      ".pickerStyle(.segmented)",
      ".toggleStyle(.checkbox)",
      ".textFieldStyle(.roundedBorder)",
      ".ultraThinMaterial",
      ".thinMaterial",
      ".regularMaterial",
      ".thickMaterial",
      ".ultraThickMaterial",
    ]
    for file in try allSwiftFiles() {
      let rel = file.path.replacingOccurrences(of: sourceRoot.path + "/", with: "")
      let text = try String(contentsOf: file, encoding: .utf8)
      let code = text.components(separatedBy: .newlines)
        .filter { !$0.trimmingCharacters(in: .whitespaces).hasPrefix("//") }
        .joined(separator: "\n")
      for token in forbiddenTokens {
        XCTAssertFalse(code.contains(token), "Forbidden legacy token '\(token)' in \(rel)")
      }
      if !rel.hasPrefix("DesignSystem/") {
        XCTAssertFalse(
          code.contains("Color(red:"), "Hardcoded RGB Color(red:) outside DesignSystem in \(rel)")
      }
    }
  }

  func testPrimaryWorkspacesMountCleanCanvasShellAndMissionStrip() throws {
    let missionSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/BotChatView.swift"), encoding: .utf8)
    XCTAssertTrue(
      missionSource.contains("MissionCommandStripView("),
      "Mission landing view must surface the multi-Bot team & live takeover command strip"
    )
    for rel in [
      "UI/RequirementsWorkspaceView.swift",
      "UI/WorkflowsWorkspaceView.swift",
      "UI/SettingsWorkspaceView.swift",
    ] {
      let text = try String(contentsOf: sourceRoot.appendingPathComponent(rel), encoding: .utf8)
      XCTAssertTrue(text.contains("ForgePageShell("), "\(rel) must use ForgePageShell")
    }
  }

  func testMissionLandingSurfacesTeamAndTakeoverWithoutMdWrappingShortReplies() throws {
    let botChatSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/BotChatView.swift"),
      encoding: .utf8
    )
    let stripSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/MissionCommandStripView.swift"),
      encoding: .utf8
    )
    let spotlightSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/BotSpotlightPanelController.swift"),
      encoding: .utf8
    )

    XCTAssertTrue(botChatSource.contains("MissionCommandStripView("))
    XCTAssertTrue(stripSource.contains("onToggleBrowserTakeover"))
    XCTAssertTrue(stripSource.contains("onToggleInspector"))
    XCTAssertFalse(
      BotMarkdownReaderSheet.shouldPromoteToDocumentCard("好的，已帮你切换到目标分支并开始运行测试。"),
      "Short conversational replies must not be wrapped into MD document cards"
    )
    XCTAssertTrue(spotlightSource.contains("forgeGlassOverlay("))
  }

  func testAppNavigationMenuCoversAllDestinations() throws {
    let appSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("ForgeNativeApp.swift"),
      encoding: .utf8
    )
    for destination in DetaillessDestination.allCases {
      XCTAssertTrue(
        (appSource.contains("DetaillessDestination.\(destination.rawValue)")
          || appSource.contains("ForgeWindowRouter.shared.navigate(to: .\(destination.rawValue))")),
        "ForgeNativeApp.swift missing menu command for \(destination.rawValue)"
      )
    }
    XCTAssertTrue(
      appSource.contains("ForgeWindowRouter.shared.openSettings(.usage)"),
      "ForgeNativeApp.swift should route usage to Settings(.usage)"
    )
  }

  func testClientWiresComponentsAndSubsystemsEndToEnd() throws {
    let botChatSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/BotChatView.swift"),
      encoding: .utf8
    )
    let capabilitiesSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/BotInspectorCapabilitiesTab.swift"),
      encoding: .utf8
    )
    let contentRendererSource = try String(
      contentsOf: sourceRoot.deletingLastPathComponent()
        .appendingPathComponent("ForgeExtensionHost/ForgeContentRenderer.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(contentRendererSource.contains("ForgeComponentHostBlockView"))
    XCTAssertTrue(contentRendererSource.contains("ForgeMermaidBlockView"))
    let botAssistantRowSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/BotAssistantMessageRow.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(
      botChatSource.contains("resolveActiveComponent")
        || botAssistantRowSource.contains("resolveActiveComponent"))
    XCTAssertTrue(
      capabilitiesSource.contains("openSubsystem(")
        || capabilitiesSource.contains("forgeOpenSubsystem"))

    let shellSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/ForgeShellView.swift"),
      encoding: .utf8
    )
    let paletteSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/ForgeCommandPaletteOverlay.swift"),
      encoding: .utf8
    )
    let sidebarContextSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/ForgeSidebarContextList.swift"),
      encoding: .utf8
    )
    let destinationSurfaceSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/ForgeShellDestinationSurface.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(
      shellSource.contains("SubsystemDirectWorkspaceView")
        || destinationSurfaceSource.contains("SubsystemDirectWorkspaceView"))
    XCTAssertTrue(shellSource.contains("enabledSubsystems"))
    XCTAssertTrue(paletteSource.contains("matchedActions.first"))
    XCTAssertTrue(sidebarContextSource.contains("renameInputFocused"))
  }

  func testAssistantFirstNavigationAndInspectorContract() throws {
    XCTAssertEqual(
      DetaillessDestination.primaryCases,
      [.bot, .requirements, .workflows]
    )
    XCTAssertTrue(DetaillessDestination.libraryCases.isEmpty)

    let inspectorSource =
      try String(
        contentsOf: sourceRoot.appendingPathComponent("UI/BotInspectorPanel.swift"),
        encoding: .utf8
      ) + "\n"
      + (try String(
        contentsOf: sourceRoot.appendingPathComponent("UI/BotInspectorPanel+Progress.swift"),
        encoding: .utf8
      ))
    let composerSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/BotComposerPanel.swift"),
      encoding: .utf8
    )
    XCTAssertEqual(
      BotInspectorTab.allCases, [.progress, .attachments, .changes, .knowledge, .capabilities])
    XCTAssertFalse(
      FileManager.default.fileExists(
        atPath: sourceRoot.appendingPathComponent("UI/AgentSessionView.swift").path),
      "Retired dual-mode AgentSessionView.swift must remain physically deleted"
    )
    XCTAssertTrue(composerSource.contains("handleDroppedFileProviders"))
    XCTAssertTrue(composerSource.contains("isDropTargeted"))
    XCTAssertTrue(inspectorSource.contains("latestTurnActivityEvents"))

    let runtimeObservationSource =
      try String(
        contentsOf: sourceRoot.appendingPathComponent("UI/TaskRuntimeObservationSection.swift"),
        encoding: .utf8
      ) + "\n"
      + (try String(
        contentsOf: sourceRoot.appendingPathComponent("UI/TaskDetailPaneView.swift"),
        encoding: .utf8
      ))
    let requirementsHeaderSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/RequirementsWorkspaceView.swift"),
      encoding: .utf8
    ) + "\n"
      + (try String(
        contentsOf: sourceRoot.appendingPathComponent("UI/RequirementsWorkspaceView+HeaderAndFilters.swift"),
        encoding: .utf8
      ))
    let topologySource = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/ActivityExecutionTopologyView.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(runtimeObservationSource.contains("ActivityExecutionTopologyView"))
    XCTAssertTrue(requirementsHeaderSource.contains("ForgeSearchField"))
    XCTAssertTrue(topologySource.contains("horizontalForkConnector"))
    XCTAssertTrue(topologySource.contains("sequentialRail"))
    XCTAssertTrue(runtimeObservationSource.contains("onControlAutopilot"))
    XCTAssertTrue(runtimeObservationSource.contains("autopilotOutcomeUnknown"))
    XCTAssertTrue(runtimeObservationSource.contains("ForgeDisclosureRow"))

    XCTAssertTrue(composerSource.contains("AgentVoiceDictation"))
    XCTAssertTrue(composerSource.contains("agent.voice.toggle"))
    XCTAssertTrue(composerSource.contains("DetaillessRoutingPolicyStore"))
    let agentStripSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/AgentInlineActivityStrip.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(agentStripSource.contains("openTaskItem("))

    let settingsSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/SettingsWorkspaceView.swift"),
      encoding: .utf8
    )
    let settingsModelsSource =
      try String(
        contentsOf: sourceRoot.appendingPathComponent("UI/SettingsModelsSection.swift"),
        encoding: .utf8
      ) + "\n"
      + (try String(
        contentsOf: sourceRoot.appendingPathComponent("UI/SettingsModelsSection+RoutingPolicy.swift"),
        encoding: .utf8
      ))
    let settingsBackupSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/SettingsBackupSection.swift"),
      encoding: .utf8
    )
    let settingsPermissionsSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/SettingsPermissionsSection.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(settingsModelsSource.contains("preferredModelId"))
    XCTAssertTrue(settingsModelsSource.contains("fallbackModelId"))
    XCTAssertTrue(settingsSource.contains("isCurrentTabLoading"))
    XCTAssertTrue(settingsSource.contains("SettingsNavGroup"))
    XCTAssertTrue(settingsSource.contains("settingsNavigationColumn"))
    XCTAssertTrue(settingsSource.contains("settingsSearchQuery"))
    XCTAssertTrue(settingsSource.contains("case bot"))
    XCTAssertTrue(settingsSource.contains("case usage"))
    XCTAssertTrue(settingsSource.contains("case backup"))
    XCTAssertTrue(settingsBackupSource.contains("global_backup"))
    XCTAssertFalse(settingsPermissionsSource.contains("allowAutoLogin"))
    XCTAssertFalse(settingsPermissionsSource.contains("requireApprovalBeforeExternalWrite"))

    let requirementsSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/RequirementsWorkspaceView.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(
      requirementsSource.contains("openActivityPanel(")
        || requirementsSource.contains("TaskRuntimeObservationSection")
    )

    let taskDetailSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/TaskDetailPaneView.swift"),
      encoding: .utf8
    )
    let decisionActionsSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/UserRequestDecisionActions.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(taskDetailSource.contains("UserRequestDecisionActions"))
    XCTAssertTrue(decisionActionsSource.contains("onDecision(\"rejected\")"))

    let librarySource = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/LibraryWorkspaceViews.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(librarySource.contains("pluginSearchQuery"))
    XCTAssertTrue(decisionActionsSource.contains("grant_permission"))

    let knowledgeSource =
      try String(
        contentsOf: sourceRoot.appendingPathComponent("UI/KnowledgeWorkspaceView.swift"),
        encoding: .utf8
      ) + "\n"
      + (try String(
        contentsOf: sourceRoot.appendingPathComponent("UI/KnowledgeWorkspaceDetailPane.swift"),
        encoding: .utf8
      ))
    XCTAssertTrue(knowledgeSource.contains("ForgePageShell("))
    XCTAssertTrue(knowledgeSource.contains("ForgeContentRenderView("))

    let extSource =
      try String(
        contentsOf: sourceRoot.appendingPathComponent("UI/ExtensionsHubSection.swift"),
        encoding: .utf8
      ) + "\n"
      + (try String(
        contentsOf: sourceRoot.appendingPathComponent("UI/ExtensionsHubSection+Actions.swift"),
        encoding: .utf8
      ))
    XCTAssertFalse(extSource.contains("ExtensionBlueprintSpec"))
    XCTAssertFalse(extSource.contains("investment-tracker"))
    XCTAssertTrue(extSource.contains("rollback_subsystem"))
    XCTAssertTrue(extSource.contains("uninstall_extension"))
    XCTAssertTrue(extSource.contains("revoke_subsystem_capabilities"))
    XCTAssertFalse(extSource.contains("forgeOpenCredentialVault"))
    XCTAssertTrue(extSource.contains("summonBot(") || extSource.contains("forgeSummonBot"))
    XCTAssertTrue(extSource.contains("exportBlueprint"))

    let workflowsSource =
      try String(
        contentsOf: sourceRoot.appendingPathComponent("UI/WorkflowsWorkspaceView.swift"),
        encoding: .utf8
      ) + "\n"
      + (try String(
        contentsOf: sourceRoot.appendingPathComponent("UI/WorkflowsCatalogSection.swift"),
        encoding: .utf8
      ))
    let workflowSheetsSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/WorkflowSheets.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(workflowSheetsSource.contains("saveWorkflowConfig"))
    XCTAssertTrue(workflowsSource.contains("uninstallWorkflow"))
    XCTAssertFalse(workflowsSource.contains("allowAutoLogin"))
    XCTAssertFalse(workflowSheetsSource.contains("allowAutoLogin"))
    XCTAssertTrue(workflowsSource.contains("common.clearSearch"))

    XCTAssertFalse(settingsSource.contains("allowAutoLogin"))
    XCTAssertFalse(settingsSource.contains("requireApprovalBeforeExternalWrite"))

    let bridgeSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("ForgeBridge.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(bridgeSource.contains("uninstall_workflow"))
    XCTAssertTrue(bridgeSource.contains("install_workflow_package"))
    XCTAssertTrue(bridgeSource.contains("read_workflow_config"))
    XCTAssertTrue(bridgeSource.contains("save_workflow_config"))
  }

  func testWorkflowCatalogParsesDynamicConfigSchemaBindingsAndPermissions() {
    let raw: [String: Any] = [
      "workflows": [
        [
          "status": "active",
          "revision": 3,
          "scope": ["kind": "controller"],
          "descriptor": [
            "workflowId": "custom.notes-sync",
            "version": "1.2.0",
            "engine": "forge",
            "title": "Notes Sync",
            "permissions": ["notes.read", "notes.write"],
            "configSchema": [
              "syncIntervalMin": [
                "type": "number",
                "title": "同步间隔（分钟）",
                "required": true,
                "default": 15,
              ],
              "dryRun": [
                "type": "boolean",
                "title": "仅演练",
                "default": false,
              ],
            ],
            "bindings": [
              "notesAccount": [
                "kind": "credential",
                "title": "Notes 凭据",
                "required": true,
              ]
            ],
          ],
          "config": [
            "values": ["syncIntervalMin": 30, "dryRun": true],
            "bindings": ["notesAccount": "cred_notes_1"],
          ],
        ]
      ]
    ]

    let items = NativeWorkspace.workflowCatalogItems(raw)
    XCTAssertEqual(items.count, 1)
    let item = items[0]
    XCTAssertEqual(item.workflowId, "custom.notes-sync")
    XCTAssertTrue(item.isActive)
    XCTAssertEqual(item.permissions, ["notes.read", "notes.write"])
    XCTAssertEqual(item.configSchema.count, 2)
    XCTAssertEqual(item.bindingsContract.count, 1)
    XCTAssertEqual(item.boundCount, 1)
    XCTAssertEqual(item.config?.values["dryRun"], .bool(true))
    XCTAssertEqual(item.config?.values["syncIntervalMin"], .number(30))
  }

  func testAllVerticalScrollViewsUseUnifiedForgeScrollView() throws {
    let uiRoot = sourceRoot.appendingPathComponent("UI")
    let enumerator = FileManager.default.enumerator(at: uiRoot, includingPropertiesForKeys: nil)
    while let url = enumerator?.nextObject() as? URL {
      guard url.pathExtension == "swift" else { continue }
      let text = try String(contentsOf: url, encoding: .utf8)
      let hasRawVerticalScrollView =
        text.range(
          of: #"(?<![A-Za-z])ScrollView\s*\{"#,
          options: .regularExpression
        ) != nil
      XCTAssertFalse(
        hasRawVerticalScrollView,
        "UI/\(url.lastPathComponent) must use ForgeScrollView instead of raw ScrollView {"
      )
    }
    XCTAssertNotEqual(
      ForgeTheme.precisionPorcelain.scrollThumb, ForgeTheme.precisionGraphite.scrollThumb)
    XCTAssertNotEqual(
      ForgeTheme.precisionPorcelain.scrollThumbHover, ForgeTheme.precisionGraphite.scrollThumbHover)
  }

  func testComponentPreviewAdaptsWithoutSaasHeader() throws {
    let previewSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/ForgeInstalledComponentPreview.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(previewSource.contains("ForgeScrollView {"))
    XCTAssertFalse(previewSource.contains("idealHeight: 360"))
    XCTAssertFalse(previewSource.contains("Forge 扩展目录"))
    XCTAssertTrue(previewSource.contains("ForgePreviewContentHeightKey"))
  }

  func testAllUIIconsUseForgeIconInsteadOfRawSystemImage() throws {
    let uiRoot = sourceRoot.appendingPathComponent("UI")
    let enumerator = FileManager.default.enumerator(at: uiRoot, includingPropertiesForKeys: nil)
    while let url = enumerator?.nextObject() as? URL {
      guard url.pathExtension == "swift" else { continue }
      let text = try String(contentsOf: url, encoding: .utf8)
      XCTAssertFalse(
        text.contains("Image(systemName:"),
        "UI/\(url.lastPathComponent) must use ForgeIcon instead of raw Image(systemName:)"
      )
    }
  }

  func testZeroBorderlessMenuStyleInUIViews() throws {
    let uiRoot = sourceRoot.appendingPathComponent("UI")
    let enumerator = FileManager.default.enumerator(at: uiRoot, includingPropertiesForKeys: nil)
    while let url = enumerator?.nextObject() as? URL {
      guard url.pathExtension == "swift" else { continue }
      let text = try String(contentsOf: url, encoding: .utf8)
      XCTAssertFalse(
        text.contains(".menuStyle(.borderlessButton)"),
        "UI/\(url.lastPathComponent) must use ForgeFlatMenuTrigger or custom popover instead of .menuStyle(.borderlessButton)"
      )
    }
  }

  func testUnified44ptHeaderHeightAndEnvironmentActivityCornerReservation() throws {
    XCTAssertEqual(
      ForgeTheme.precisionGraphite.metrics.headerHeight,
      ForgeTheme.precisionPorcelain.metrics.headerHeight,
      "Light and dark themes must share symmetric header metrics"
    )

    let botChat = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/BotChatView.swift"), encoding: .utf8)
    let subsystem = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/SubsystemDirectWorkspaceView.swift"),
      encoding: .utf8)
    let shell = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/ForgeShellView.swift"), encoding: .utf8)
    let primitives = try String(
      contentsOf: sourceRoot.appendingPathComponent("DesignSystem/ForgeSurfacePrimitives.swift"),
      encoding: .utf8)

    XCTAssertFalse(botChat.contains("headerHeight: 40"))
    XCTAssertFalse(subsystem.contains("headerHeight: 40"))
    XCTAssertTrue(primitives.contains("forgeReserveActivityCornerSpace"))
    XCTAssertTrue(shell.contains("forgeReserveActivityCornerSpace"))
  }

  func testDeSaasPageHeadersAndKnowledgeTerminology() throws {
    let settings = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/SettingsWorkspaceView.swift"), encoding: .utf8
    )
    XCTAssertFalse(settings.contains("tab.subtitle"))
    XCTAssertTrue(settings.contains("title: tab.title"))

    let workflows = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/WorkflowsWorkspaceView.swift"),
      encoding: .utf8)
    XCTAssertEqual(
      workflows.components(separatedBy: "ForgeInlineTabBar(").count - 1,
      1,
      "WorkflowsWorkspaceView must have at most one ForgeInlineTabBar"
    )

    let knowledge = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/KnowledgeWorkspaceView.swift"),
      encoding: .utf8)
    XCTAssertTrue(knowledge.contains(#"title: L10n.t("nav.knowledge")"#))
    XCTAssertFalse(knowledge.contains(#"Text("记忆库")"#))
    XCTAssertTrue(knowledge.contains("localizedScopeLabel"))
  }

  func testMissionCommandCenterAndLiveRibbonContract() throws {
    let botChat = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/BotChatView.swift"), encoding: .utf8)
    let strip = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/MissionCommandStripView.swift"), encoding: .utf8)

    XCTAssertTrue(botChat.contains("MissionCommandStripView("))
    XCTAssertTrue(botChat.contains("MissionOutcomesPulseView("))
    XCTAssertTrue(botChat.contains("MissionLiveStatusRibbon.make("))
    XCTAssertTrue(strip.contains("struct MissionLiveStatusRibbon"))
    XCTAssertTrue(strip.contains("struct MissionOutcomesPulseView"))
    XCTAssertTrue(strip.contains("mission.ribbon.handoffAlert"))
    XCTAssertTrue(strip.contains("mission.ribbon.pendingDecision"))
    XCTAssertTrue(strip.contains("mission.ribbon.botOverflow"))
    XCTAssertTrue(strip.contains("mission.ribbon.flywheel"))
    XCTAssertTrue(strip.contains("mission.ribbon.goals"))
  }

  func testV4ThreeSpaceIAShortcutsInspectorRibbonAndSidebarSignalsContract() throws {
    // 1. Canonical 3-Space IA shortcut contract (no dead ⌘4/⌘5/⌘6 badges)
    XCTAssertEqual(DetaillessDestination.bot.menuShortcutBadge, "⌘1")
    XCTAssertEqual(DetaillessDestination.requirements.menuShortcutBadge, "⌘2")
    XCTAssertEqual(DetaillessDestination.workflows.menuShortcutBadge, "⌘3")
    XCTAssertNil(DetaillessDestination.project.menuShortcutBadge)
    XCTAssertNil(DetaillessDestination.knowledge.menuShortcutBadge)
    XCTAssertNil(DetaillessDestination.plugins.menuShortcutBadge)
    XCTAssertEqual(DetaillessDestination.browser.menuShortcutBadge, "⌘⌥B")
    XCTAssertEqual(DetaillessDestination.settings.menuShortcutBadge, "⌘,")

    let appSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("ForgeNativeApp.swift"), encoding: .utf8)
    let routerSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("ForgeWindowRouter.swift"), encoding: .utf8)
    let quickActions = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/ForgeCommandPaletteQuickActions.swift"),
      encoding: .utf8)
    let paletteOverlay = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/ForgeCommandPaletteOverlay.swift"),
      encoding: .utf8)
    let shellSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/ForgeShellView.swift"), encoding: .utf8)
    let botWorkspace = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/BotWorkspaceView.swift"), encoding: .utf8)
    let settingsBot = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/SettingsBotSection.swift"), encoding: .utf8)

    for forbidden in ["\"⌘4\"", "\"⌘5\"", "\"⌘6\"", "\"⌘⇧M\"", "toggleClientMode"] {
      XCTAssertFalse(quickActions.contains(forbidden), "QuickActions must not contain \(forbidden)")
      XCTAssertFalse(paletteOverlay.contains(forbidden), "PaletteOverlay must not contain \(forbidden)")
      XCTAssertFalse(appSource.contains(forbidden), "ForgeNativeApp must not contain \(forbidden)")
      XCTAssertFalse(routerSource.contains(forbidden), "ForgeWindowRouter must not contain \(forbidden)")
      XCTAssertFalse(shellSource.contains(forbidden), "ForgeShellView must not contain \(forbidden)")
    }
    XCTAssertFalse(settingsBot.contains("settings.bot.defaultMode"))
    XCTAssertTrue(botWorkspace.contains("BotInspectorPanel("))

    // 2. MissionLiveStatusRibbon >5 bots overflow partitioning
    let sampleBots = (1...7).map { idx in
      ForgeBotProfile(id: "bot-\(idx)", name: "Bot \(idx)", roleSummary: nil)
    }
    let partitioned = MissionLiveStatusRibbonLogic.partitionBots(sampleBots)
    XCTAssertEqual(partitioned.visible.count, 5)
    XCTAssertEqual(partitioned.overflow.map(\.id), ["bot-6", "bot-7"])

    let smallPartition = MissionLiveStatusRibbonLogic.partitionBots(Array(sampleBots.prefix(3)))
    XCTAssertEqual(smallPartition.visible.count, 3)
    XCTAssertTrue(smallPartition.overflow.isEmpty)

    // 3. 3-Space sidebar runtime activeDot signal mapping
    XCTAssertTrue(
      ForgeSidebarSpaceSignalLogic.activeDot(
        for: .bot, botRunning: true, goalsRunning: false, workflowsRunning: false))
    XCTAssertFalse(
      ForgeSidebarSpaceSignalLogic.activeDot(
        for: .bot, botRunning: false, goalsRunning: true, workflowsRunning: true))
    XCTAssertTrue(
      ForgeSidebarSpaceSignalLogic.activeDot(
        for: .requirements, botRunning: false, goalsRunning: true, workflowsRunning: false))
    XCTAssertTrue(
      ForgeSidebarSpaceSignalLogic.activeDot(
        for: .workflows, botRunning: false, goalsRunning: false, workflowsRunning: true))
    XCTAssertFalse(
      ForgeSidebarSpaceSignalLogic.activeDot(
        for: .settings, botRunning: true, goalsRunning: true, workflowsRunning: true))
  }

  func testBotEmptyHeroBansGenericChatFallbacksAndHardcodedProviderFlag() throws {
    let heroSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/BotChatEmptyHeroAndUserRow.swift"),
      encoding: .utf8
    )
    let botChatSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/BotChatView.swift"),
      encoding: .utf8
    )

    for forbidden in [
      "chipOrganizeIdea",
      "chipSummarizeProgress",
      "chipDraftBrief",
      "promptOrganizeIdea",
      "promptSummarizeProgress",
      "promptDraftBrief",
      "noProviderBanner",
      "hasConfiguredProvider",
      "onOpenProviderSetup",
    ] {
      XCTAssertFalse(
        heroSource.contains(forbidden),
        "BotChatEmptyHeroAndUserRow.swift must not contain retired generic/dead token '\(forbidden)'"
      )
    }

    XCTAssertFalse(
      botChatSource.contains("hasConfiguredProvider: true"),
      "BotChatView.swift must not pass hardcoded hasConfiguredProvider: true"
    )
    XCTAssertFalse(
      botChatSource.contains("onOpenProviderSetup:"),
      "BotChatView.swift must not wire dead onOpenProviderSetup closure"
    )
    XCTAssertTrue(heroSource.contains("BotEmptyHeroStarterBuilder"))
    XCTAssertTrue(botChatSource.contains("pendingHandoffTabs"))
    XCTAssertTrue(botChatSource.contains("refreshWorkflowMemoriesAsync()"))
    XCTAssertTrue(botChatSource.contains("WorkflowMemoryPromotionLookup.deduplicatedCandidates"))
    XCTAssertTrue(
      botChatSource.contains("@ObservedObject private var globalActivityStore: GlobalActivityStore"),
      "BotChatView must observe globalActivityStore so Mission strip, outcomes pulse, and running-goal starters refresh reactively"
    )
    XCTAssertFalse(
      botChatSource.contains("model.globalActivityStore.cachedItems"),
      "BotChatView must read model.globalActivityItems instead of stale globalActivityStore.cachedItems directly"
    )
  }
}
