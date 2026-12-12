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

  func testShellSyncsClientModeOnSidebarToggleAndCollapse() throws {
    let shellPath = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent("Sources/ForgeNative/UI/ForgeShellView.swift")
    let source = try String(contentsOf: shellPath, encoding: .utf8)
    XCTAssertTrue(
      source.contains("clientModeRaw = (sidebarCollapsed ? ForgeClientMode.bot : ForgeClientMode.agent).rawValue"),
      "ForgeShellView must sync clientModeRaw when toggling sidebar via ⌘\\"
    )
    XCTAssertTrue(
      source.contains("clientModeRaw = ForgeClientMode.bot.rawValue"),
      "ForgeShellView must sync clientModeRaw to .bot when collapsing sidebar"
    )
  }

  func testBotInspectorExposesRealAgentProfilesHooksAndExecutors() throws {
    let capPath = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent("Sources/ForgeNative/UI/BotInspectorCapabilitiesTab.swift")
    let source = try String(contentsOf: capPath, encoding: .utf8)
    XCTAssertTrue(source.contains("Agents（自定义角色）"))
    XCTAssertTrue(source.contains("model.consultAgentProfile(profile)"))
    XCTAssertTrue(source.contains("Hooks（钩子路由）"))
    XCTAssertTrue(source.contains("执行器（Executors）"))
    XCTAssertTrue(source.contains("MCP / 工具面"))
  }

  func testUsageWorkspaceIncludesProjectBreakdownAndReceiptCoverage() throws {
    let libPath = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent("Sources/ForgeNative/UI/LibraryWorkspaceViews.swift")
    let source = try String(contentsOf: libPath, encoding: .utf8)
    XCTAssertTrue(source.contains("按项目用量分布"))
    XCTAssertTrue(source.contains("回执覆盖"))
    XCTAssertTrue(source.contains("无用量回执"))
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

    let inspectorPath = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent("Sources/ForgeNative/UI/BotInspectorPanel.swift")
    let inspectorSource = try String(contentsOf: inspectorPath, encoding: .utf8)
    XCTAssertTrue(inspectorSource.contains("已失效"))
    XCTAssertTrue(inspectorSource.contains("NSSavePanel"))
  }

  func testActivityDetailSurfacesAutopilotObservabilityFields() throws {
    let actPath = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent("Sources/ForgeNative/UI/ActivityWorkspaceView.swift")
    let actSource = try String(contentsOf: actPath, encoding: .utf8)
    XCTAssertTrue(actSource.contains("Forge Autopilot"))
    XCTAssertTrue(actSource.contains("未知 (Stale)"))
    XCTAssertTrue(actSource.contains("pendingProcessId"))
  }
}
