import Foundation
import XCTest

/// Contract tests guarding the remaining ForgeNative workspace stores, models, and UI views
/// whose `localizedDescription` call sites must route through
/// `ForgeBridgeErrorLocalizer.presentableNotice` or `ForgeBridgeErrorLocalizer.contextualNotice`.
final class ForgeNativeRemainingErrorRoutingContractTests: XCTestCase {
  func testRemainingStoresModelsAndUIErrorNoticesRouteThroughLocalizer() throws {
    let root = repoRoot()
    let allowedMarkers = [
      "ForgeBridgeErrorLocalizer.presentableNotice",
      "ForgeBridgeErrorLocalizer.contextualNotice",
    ]
    let targets: [(relPath: String, minSites: Int)] = [
      ("apps/desktop-native/Sources/ForgeNative/AutomationWorkspaceStore+Schedules.swift", 3),
      ("apps/desktop-native/Sources/ForgeNative/BotBrowserSlashCommand.swift", 5),
      ("apps/desktop-native/Sources/ForgeNative/CredentialVaultModels.swift", 10),
      ("apps/desktop-native/Sources/ForgeNative/GlobalRequirementActivity.swift", 8),
      ("apps/desktop-native/Sources/ForgeNative/KnowledgeWorkspaceStore+Operations.swift", 3),
      ("apps/desktop-native/Sources/ForgeNative/NativeWorkspace+ExtensionsAndSchedules.swift", 2),
      ("apps/desktop-native/Sources/ForgeNative/NativeWorkspace+LocalDbAndMcp.swift", 2),
      ("apps/desktop-native/Sources/ForgeNative/NativeWorkspace+SemanticRecords.swift", 2),
      ("apps/desktop-native/Sources/ForgeNative/UI/BotComposerPanel+Routing.swift", 1),
      ("apps/desktop-native/Sources/ForgeNative/UI/BotInlineSystemCardView.swift", 2),
      ("apps/desktop-native/Sources/ForgeNative/UI/BotInspectorProcessControlRow.swift", 2),
      ("apps/desktop-native/Sources/ForgeNative/UI/BrowserBookmarksPopoverView.swift", 2),
      ("apps/desktop-native/Sources/ForgeNative/UI/BrowserDiagnosticsPopoverView.swift", 2),
      ("apps/desktop-native/Sources/ForgeNative/UI/BrowserFindBarView.swift", 1),
      ("apps/desktop-native/Sources/ForgeNative/UI/BrowserHistoryPopoverView.swift", 1),
      ("apps/desktop-native/Sources/ForgeNative/UI/BrowserHandoffControls.swift", 2),
      ("apps/desktop-native/Sources/ForgeNative/UI/BrowserInlineAuthControls.swift", 4),
      ("apps/desktop-native/Sources/ForgeNative/UI/BrowserPageToolsMenu.swift", 4),
      ("apps/desktop-native/Sources/ForgeNative/UI/BrowserSplitDrawerView.swift", 6),
      ("apps/desktop-native/Sources/ForgeNative/UI/BrowserStorageInspectorPopoverView.swift", 2),
      ("apps/desktop-native/Sources/ForgeNative/UI/BrowserWorkspaceView.swift", 6),
      ("apps/desktop-native/Sources/ForgeNative/UI/ExtensionsHubSection+Actions.swift", 5),
      ("apps/desktop-native/Sources/ForgeNative/UI/ForgeSidebarContextList.swift", 1),
      ("apps/desktop-native/Sources/ForgeNative/UI/HistoryCleanupSheet.swift", 2),
      ("apps/desktop-native/Sources/ForgeNative/UI/ProjectCheckoutPolicyStrip.swift", 1),
      ("apps/desktop-native/Sources/ForgeNative/UI/RecordKnowledgeSheet.swift", 1),
      ("apps/desktop-native/Sources/ForgeNative/UI/ReleaseSprintControl.swift", 1),
      ("apps/desktop-native/Sources/ForgeNative/UI/SettingsBackupSection.swift", 4),
      ("apps/desktop-native/Sources/ForgeNative/UI/SettingsModelsSection+Editor.swift", 1),
      ("apps/desktop-native/Sources/ForgeNative/UI/SettingsModelsSection.swift", 4),
      ("apps/desktop-native/Sources/ForgeNative/UI/SubsystemDirectWorkspaceView.swift", 1),
      ("apps/desktop-native/Sources/ForgeNative/UI/TaskRuntimeObservationSection.swift", 1),
      ("apps/desktop-native/Sources/ForgeNative/WorkflowGovernanceStore+Operations.swift", 1),
    ]

    for target in targets {
      let fileURL = root.appendingPathComponent(target.relPath)
      let lines = try String(contentsOf: fileURL, encoding: .utf8).components(separatedBy: .newlines)
      var checkedCount = 0

      for (idx, line) in lines.enumerated() {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        if trimmed.hasPrefix("//") { continue }
        if trimmed.contains("logger.error(") || trimmed.contains("logger.warning(") || trimmed.contains("logger.info(") || trimmed.contains("logger.debug(") { continue }
        guard trimmed.contains("localizedDescription") else { continue }
        checkedCount += 1
        let startIdx = max(0, idx - 1)
        let endIdx = min(lines.count - 1, idx + 4)
        let window = lines[startIdx...endIdx].joined(separator: " ")
        let routed = allowedMarkers.contains(where: { window.contains($0) })
        XCTAssertTrue(
          routed,
          "Expected \(target.relPath):\(idx + 1) to route localizedDescription through ForgeBridgeErrorLocalizer.presentableNotice/contextualNotice, got: \(trimmed)"
        )
      }

      XCTAssertGreaterThanOrEqual(
        checkedCount,
        target.minSites,
        "Expected at least \(target.minSites) localizedDescription sites in \(target.relPath), found \(checkedCount)"
      )
    }
  }

  private func repoRoot() -> URL {
    URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()  // ForgeNativeTests
      .deletingLastPathComponent()  // Tests
      .deletingLastPathComponent()  // desktop-native
      .deletingLastPathComponent()  // apps
      .deletingLastPathComponent()  // repo root
  }
}
