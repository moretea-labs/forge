import Foundation
import XCTest

@testable import ForgeNative

final class AgentWorkSurfaceLayoutTests: XCTestCase {
  func testInspectorUsesTrailingOverlayUntilExplicitlyMaximized() {
    let widths: [CGFloat] = [560, 889, 890, 958, 1400]
    let presentations = widths.map { _ in
      AgentWorkSurfaceLayout.presentation(isVisible: true, isMaximized: false)
    }
    XCTAssertEqual(presentations, Array(repeating: .overlay, count: widths.count))
  }

  func testOverlayWidthStaysWithinReadableBounds() {
    XCTAssertEqual(AgentWorkSurfaceLayout.conversationMinimumWidth, 420)
    XCTAssertEqual(AgentWorkSurfaceLayout.workSurfaceMinimumWidth, 340)
    XCTAssertEqual(AgentWorkSurfaceLayout.workSurfaceMaximumWidth, 420)
    XCTAssertEqual(AgentWorkSurfaceLayout.overlayWidth(availableWidth: 560), 340)
    XCTAssertEqual(AgentWorkSurfaceLayout.overlayWidth(availableWidth: 890), 340)
    XCTAssertEqual(
      AgentWorkSurfaceLayout.overlayWidth(availableWidth: 958), 364.04, accuracy: 0.001)
    XCTAssertEqual(AgentWorkSurfaceLayout.overlayWidth(availableWidth: 1400), 420)
  }

  func testClosedAndMaximizedWorkSurfacePresentationIsExplicit() {
    XCTAssertEqual(
      AgentWorkSurfaceLayout.presentation(isVisible: false, isMaximized: false),
      .conversationOnly
    )
    XCTAssertEqual(
      AgentWorkSurfaceLayout.presentation(isVisible: true, isMaximized: false),
      .overlay
    )
    XCTAssertEqual(
      AgentWorkSurfaceLayout.presentation(isVisible: true, isMaximized: true),
      .replacement
    )
  }

  func testOnlyVisibleSelectedInspectorTabIsActive() {
    XCTAssertTrue(AgentWorkSurface.isActive(.planning, selected: .planning, inspectorVisible: true))
    XCTAssertFalse(AgentWorkSurface.isActive(.planning, selected: .files, inspectorVisible: true))
    XCTAssertFalse(
      AgentWorkSurface.isActive(.planning, selected: .planning, inspectorVisible: false))
  }

  func testInspectorAttachmentsAreScopedToTheSelectedConversation() {
    let selected = ChatThread(id: "selected")
    let other = ChatThread(id: "other")
    let scoped = AgentAssetsDashboard.scopedThreads(
      from: [selected, other],
      selectedThreadId: "selected",
      threadScoped: true
    )
    XCTAssertEqual(scoped.map(\.id), ["selected"])
    XCTAssertEqual(
      AgentAssetsDashboard.scopedThreads(
        from: [selected, other], selectedThreadId: "selected", threadScoped: false
      ).map(\.id),
      ["selected", "other"]
    )
    XCTAssertTrue(
      AgentAssetsDashboard.scopedThreads(
        from: [selected, other], selectedThreadId: nil, threadScoped: true
      ).isEmpty
    )
  }

  func testInspectorPanesGateHeavyContentAndUseConversationScopedAttachments() throws {
    let testFile = URL(fileURLWithPath: #filePath)
    let packageRoot =
      testFile
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
    let sourceURL = packageRoot.appendingPathComponent(
      "Sources/ForgeNative/AgentWorkbenchViews.swift")
    let source = try String(contentsOf: sourceURL, encoding: .utf8)

    XCTAssertTrue(source.contains("AgentChangesPane(model:model,isActive:isActive(.changes))"))
    XCTAssertTrue(source.contains("threadScoped:true"))
    XCTAssertTrue(
      source.contains(
        "AgentPlanningInspector(model:model,inline:true,isActive:isActive(.planning))"))
    XCTAssertTrue(
      source.contains(
        "AgentKnowledgeInspector(model:model,inline:true,isActive:isActive(.knowledge))"))
    XCTAssertTrue(
      source.contains("AgentCapabilitiesInspector(model:model,isActive:isActive(.capabilities))"))
  }

  func testConversationHeaderExposesSingleInspectorToggleByDefault() {
    XCTAssertEqual(
      AgentConversationHeaderContract.requiredActionIdentifiers, ["agent.inspector.toggle"])
    XCTAssertEqual(
      AgentWorkSurface.allCases.map(\.rawValue),
      ["changes", "files", "planning", "knowledge", "capabilities"])
    XCTAssertEqual(AgentConversationHeaderContract.filesIdentifier, "agent.files")
    XCTAssertFalse(
      AgentConversationHeaderContract.requiredActionIdentifiers.contains("agent.changes"))
  }

  func testCapabilityInspectorShowsOnlyBackendBackedExtensionsAndOffersRecovery() throws {
    let testFile = URL(fileURLWithPath: #filePath)
    let packageRoot =
      testFile
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
    let capURL = packageRoot.appendingPathComponent(
      "Sources/ForgeNative/AgentCapabilitiesInspector.swift")
    let capSource = try String(contentsOf: capURL, encoding: .utf8)

    XCTAssertTrue(capSource.contains("ForEach(AgentCapabilityExtension.visibleCases)"))
    XCTAssertFalse(capSource.contains("Text(\"扩展能力\")"))
    XCTAssertTrue(capSource.contains("actionTitle:extensionActionTitle(extensionPoint)"))
    XCTAssertTrue(capSource.contains("return mcpRefreshTitle"))
    XCTAssertTrue(capSource.contains("await model.loadToolSurface()"))
  }

  func testCapabilityExtensionSlotsKeepStableBackendIndependentIdentity() {
    XCTAssertEqual(AgentCapabilitiesContract.panelIdentifier, "agent.capabilities.panel")
    XCTAssertEqual(AgentCapabilitiesContract.pluginIdentifier, "agent.capability.plugins")
    XCTAssertEqual(
      AgentCapabilityExtension.allCases.map(\.rawValue),
      ["skills", "mcp", "agents", "commands", "hooks"])
    XCTAssertEqual(
      AgentCapabilityExtension.allCases.map(\.title),
      ["Skills", "MCP / 外部工具", "Agents", "Commands", "Hooks"])
    XCTAssertEqual(AgentCapabilityExtension.visibleCases.map(\.rawValue), ["skills", "mcp", "agents", "commands", "hooks"])
    XCTAssertEqual(AgentCapabilityExtension.visibleCases.map(\.title), ["Skills", "MCP / 外部工具", "Agents", "Commands", "Hooks"])
    XCTAssertEqual(
      AgentCapabilityExtension.allCases.map(\.accessibilityIdentifier),
      [
        "agent.capability.skills",
        "agent.capability.mcp",
        "agent.capability.agents",
        "agent.capability.commands",
        "agent.capability.hooks",
      ])
  }

  func testInspectorReopensLastAvailableTabAndFallsBackWhenContextChanges() {
    let all = AgentWorkSurface.availableTabs(
      hasCheckout: true, hasProject: true, hasRepository: true)
    XCTAssertEqual(all, AgentWorkSurface.allCases)
    XCTAssertEqual(AgentWorkSurface.preferredTab(selected: .knowledge, available: all), .knowledge)
    let noWorkspace = AgentWorkSurface.availableTabs(
      hasCheckout: false, hasProject: false, hasRepository: false)
    XCTAssertEqual(noWorkspace, [.files, .capabilities])
    XCTAssertEqual(
      AgentWorkSurface.preferredTab(selected: .changes, available: noWorkspace), .files)
    XCTAssertEqual(AgentWorkSurface.preferredTab(selected: .files, available: noWorkspace), .files)
    XCTAssertEqual(
      AgentWorkSurface.preferredTab(selected: .capabilities, available: noWorkspace), .capabilities)
  }

  func testInspectorOpensAndClosesFromTheSamePersistentControl() throws {
    let testFile = URL(fileURLWithPath: #filePath)
    let packageRoot =
      testFile
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
    let sourceURL = packageRoot.appendingPathComponent(
      "Sources/ForgeNative/AgentWorkbenchViews.swift")
    let source = try String(contentsOf: sourceURL, encoding: .utf8)

    XCTAssertTrue(source.contains("var inspectorToggleButton"))
    XCTAssertTrue(source.contains("if workSurfaceVisible {"))
    XCTAssertTrue(source.contains("closeWorkSurface()"))
    XCTAssertFalse(source.contains(#".accessibilityIdentifier("agent.work-surface.close")"#))
  }

  func testInspectorRendersAsPeerLevelSideBySideCanvasCard() throws {
    let testFile = URL(fileURLWithPath: #filePath)
    let packageRoot =
      testFile
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
    let sourceURL = packageRoot.appendingPathComponent(
      "Sources/ForgeNative/AgentWorkbenchViews.swift")
    let source = try String(contentsOf: sourceURL, encoding: .utf8)

    XCTAssertFalse(
      source.contains(".overlay(alignment:.trailing)"),
      "Inspector must render as a peer-level side-by-side canvas card, not an overlay covering chat"
    )
    XCTAssertTrue(source.contains("return HStack(spacing:8) {"))
    XCTAssertTrue(source.contains("// Peer-level right inspector card"))
    XCTAssertTrue(source.contains("ForgePaneResizeHandle"))
  }

  func testResizablePaneWidthsRespectBoundsAndResetToDefaults() {
    XCTAssertEqual(
      AgentWorkSurfaceLayout.resolvedInspectorWidth(preferredWidth: 0, availableWidth: 1200),
      AgentWorkSurfaceLayout.overlayWidth(availableWidth: 1200)
    )
    XCTAssertEqual(
      AgentWorkSurfaceLayout.resolvedInspectorWidth(preferredWidth: 200, availableWidth: 1200),
      AgentWorkSurfaceLayout.workSurfaceMinimumWidth
    )
    XCTAssertEqual(
      AgentWorkSurfaceLayout.resolvedInspectorWidth(preferredWidth: 480, availableWidth: 1200),
      480
    )
    XCTAssertEqual(
      AgentWorkSurfaceLayout.resolvedInspectorWidth(preferredWidth: 900, availableWidth: 1200),
      560
    )
    XCTAssertEqual(
      ForgeClientDesign.Shell.resolvedSidebarWidth(preferredWidth: 0, windowWidth: 1200),
      ForgeClientDesign.Shell.sidebarWidth(windowWidth: 1200)
    )
    XCTAssertEqual(
      ForgeClientDesign.Shell.resolvedSidebarWidth(preferredWidth: 320, windowWidth: 1200),
      320
    )
    XCTAssertEqual(
      ForgeClientDesign.Shell.resolvedSidebarWidth(preferredWidth: 500, windowWidth: 1200),
      360
    )
  }

}
