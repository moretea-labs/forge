import CoreGraphics
import Foundation
import XCTest

@testable import ForgeNative

final class ForgeQuickComposerAndHitTargetTests: XCTestCase {
  private let clusterSize = CGSize(width: 416, height: 256)

  func testSafeAnchorClearsExpandedLeftSidebarEvenWhenPointerIsOnRight() {
    let container = CGSize(width: 1080, height: 700)
    let sidebarWidth: CGFloat = 236
    let pointer = CGPoint(x: 920, y: 600)

    let center = ForgeBotQuickComposerOverlay.safeAnchor(
      in: container,
      leftRailReservedWidth: sidebarWidth,
      rightRailReservedWidth: 0,
      clusterSize: clusterSize,
      pointer: pointer
    )

    let minX = center.x - clusterSize.width / 2
    let maxX = center.x + clusterSize.width / 2
    XCTAssertGreaterThanOrEqual(minX, sidebarWidth, "Quick composer must never overlap the expanded left sidebar")
    XCTAssertLessThanOrEqual(maxX, container.width, "Quick composer must stay within window bounds")
  }

  func testClampedCenterRespectsBothLeftSidebarAndRightRail() {
    let container = CGSize(width: 1280, height: 760)
    let sidebarWidth: CGFloat = 240
    let rightRailWidth: CGFloat = 340

    let draggedFarLeft = ForgeBotQuickComposerOverlay.clampedCenter(
      anchor: CGPoint(x: 640, y: 400),
      offset: CGSize(width: -900, height: 0),
      in: container,
      leftRailReservedWidth: sidebarWidth,
      rightRailReservedWidth: rightRailWidth,
      clusterSize: clusterSize
    )
    XCTAssertGreaterThanOrEqual(
      draggedFarLeft.x - clusterSize.width / 2,
      sidebarWidth + 16,
      "Dragging left must clamp to the right of the expanded sidebar"
    )

    let draggedFarRight = ForgeBotQuickComposerOverlay.clampedCenter(
      anchor: CGPoint(x: 640, y: 400),
      offset: CGSize(width: 900, height: 0),
      in: container,
      leftRailReservedWidth: sidebarWidth,
      rightRailReservedWidth: rightRailWidth,
      clusterSize: clusterSize
    )
    XCTAssertLessThanOrEqual(
      draggedFarRight.x + clusterSize.width / 2,
      container.width - rightRailWidth - 16,
      "Dragging right must clamp to the left of the active right rail"
    )
  }

  func testShellAndSidebarHoverFillHitTargetGovernance() throws {
    let root = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent("Sources/ForgeNative")

    let modifiers = try String(contentsOf: root.appendingPathComponent("DesignSystem/ForgeThemeModifiers.swift"), encoding: .utf8)
    XCTAssertTrue(
      modifiers.contains(".contentShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))"),
      "ForgeHoverFillModifier must define a full-frame contentShape so plain icon buttons do not collapse hit targets"
    )

    let historyButtons = try String(contentsOf: root.appendingPathComponent("UI/ShellHistoryButtons.swift"), encoding: .utf8)
    XCTAssertTrue(historyButtons.contains(".frame(width: 26, height: 26)"))
    XCTAssertTrue(historyButtons.contains(".contentShape(Rectangle())"))

    let shell = try String(contentsOf: root.appendingPathComponent("UI/ForgeShellView.swift"), encoding: .utf8)
    XCTAssertTrue(shell.contains("leftRailReservedWidth: leftRailReservedWidth"))
    XCTAssertTrue(shell.contains(".onChange(of: destinationRaw)"))
    XCTAssertTrue(shell.contains(".onChange(of: activeSubsystemId)"))
  }
}
