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

  func testAllPrimaryViewsUseUnifiedForgePageShell() throws {
    let uiFiles = [
      "UI/BotWorkspaceView.swift",
      "UI/ActivityWorkspaceView.swift",
      "UI/InboxWorkspaceView.swift",
      "UI/ProjectWorkspaceView.swift",
      "UI/WorkflowsWorkspaceView.swift",
      "UI/LibraryWorkspaceViews.swift",
      "UI/SettingsWorkspaceView.swift",
    ]
    for rel in uiFiles {
      let text = try String(contentsOf: sourceRoot.appendingPathComponent(rel), encoding: .utf8)
      XCTAssertTrue(text.contains("ForgePageShell("), "\(rel) must use unified ForgePageShell")
    }
  }

  func testAppNavigationMenuCoversAllDestinations() throws {
    let appSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("ForgeNativeApp.swift"),
      encoding: .utf8
    )
    for destination in DetaillessDestination.allCases {
      XCTAssertTrue(
        appSource.contains("DetaillessDestination.\(destination.rawValue)"),
        "ForgeNativeApp.swift missing menu command for \(destination.rawValue)"
      )
    }
  }

  func testClientWiresComponentsAndSubsystemsEndToEnd() throws {
    let botSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/BotWorkspaceView.swift"),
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
    XCTAssertTrue(botSource.contains("resolveActiveComponent"))
    XCTAssertTrue(capabilitiesSource.contains("forgeOpenSubsystem"))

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
    XCTAssertTrue(shellSource.contains("SubsystemDirectWorkspaceView"))
    XCTAssertTrue(shellSource.contains("enabledSubsystems"))
    XCTAssertTrue(paletteSource.contains("matchedActions.first"))
    XCTAssertTrue(sidebarContextSource.contains("renameInputFocused"))
  }

  func testAssistantFirstNavigationAndInspectorContract() throws {
    XCTAssertEqual(
      DetaillessDestination.primaryCases,
      [.bot, .activity, .workflows, .inbox]
    )

    let botSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/BotWorkspaceView.swift"),
      encoding: .utf8
    )
    let inspectorSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/BotInspectorPanel.swift"),
      encoding: .utf8
    )
    let composerSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/BotComposerPanel.swift"),
      encoding: .utf8
    )
    for tab in [
      "case progress", "case attachments", "case changes", "case knowledge", "case capabilities",
    ] {
      XCTAssertTrue(inspectorSource.contains(tab), "BotInspectorPanel missing inspector tab \(tab)")
    }
    XCTAssertTrue(botSource.contains("inlineActivityStrip"))
    XCTAssertTrue(composerSource.contains("handleDroppedFileProviders"))
    XCTAssertTrue(composerSource.contains("isDropTargeted"))
    XCTAssertTrue(inspectorSource.contains("latestTurnActivityEvents"))

    let activitySource = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/ActivityWorkspaceView.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(activitySource.contains("ActivityDetailMode"))
    XCTAssertTrue(activitySource.contains("ForgeSearchField"))
    XCTAssertTrue(activitySource.contains("activityTreeView"))
    XCTAssertTrue(activitySource.contains("activityTimelineView"))
    XCTAssertTrue(activitySource.contains("controlAutopilot"))
    XCTAssertTrue(activitySource.contains("autopilotOutcomeUnknown"))
    XCTAssertTrue(activitySource.contains("ForgeDisclosureRow"))

    XCTAssertTrue(composerSource.contains("AgentVoiceDictation"))
    XCTAssertTrue(composerSource.contains("agent.voice.toggle"))
    XCTAssertTrue(composerSource.contains("DetaillessRoutingPolicyStore"))
    XCTAssertTrue(botSource.contains("forgeOpenActivityItem"))

    let settingsSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/SettingsWorkspaceView.swift"),
      encoding: .utf8
    )
    let settingsModelsSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/SettingsModelsSection.swift"),
      encoding: .utf8
    )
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

    let projectSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/ProjectWorkspaceView.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(projectSource.contains("forgeOpenActivityItem"))

    let inboxSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/InboxWorkspaceView.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(inboxSource.contains("ForgeSearchField"))
    XCTAssertTrue(inboxSource.contains("includeResolved:"))
    XCTAssertTrue(inboxSource.contains("decision: \"rejected\""))

    let librarySource = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/LibraryWorkspaceViews.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(librarySource.contains("pluginSearchQuery"))
    XCTAssertFalse(inboxSource.contains("batchResolve"))
    XCTAssertTrue(inboxSource.contains("允许一次"))
    XCTAssertTrue(inboxSource.contains("userRequestsError"))

    let knowledgeSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/KnowledgeWorkspaceView.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(knowledgeSource.contains("ForgePageShell("))
    XCTAssertTrue(knowledgeSource.contains("ForgeContentRenderView("))

    let extSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/ExtensionsHubSection.swift"),
      encoding: .utf8
    )
    XCTAssertFalse(extSource.contains("ExtensionBlueprintSpec"))
    XCTAssertFalse(extSource.contains("investment-tracker"))
    XCTAssertTrue(extSource.contains("rollback_subsystem"))
    XCTAssertTrue(extSource.contains("uninstall_extension"))
    XCTAssertTrue(extSource.contains("revoke_subsystem_capabilities"))
    XCTAssertTrue(extSource.contains("SettingsTab.backup"))
    XCTAssertTrue(extSource.contains("exportBlueprint"))

    let workflowsSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/WorkflowsWorkspaceView.swift"),
      encoding: .utf8
    )
    let workflowSheetsSource = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/WorkflowSheets.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(workflowSheetsSource.contains("saveWorkflowConfig"))
    XCTAssertTrue(workflowsSource.contains("uninstallWorkflow"))
    XCTAssertFalse(workflowsSource.contains("allowAutoLogin"))
    XCTAssertFalse(workflowSheetsSource.contains("allowAutoLogin"))
    XCTAssertTrue(workflowsSource.contains("清空搜索"))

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
              ],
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
}
