import SwiftUI

/// Reusable sizing specification for any resizable desktop pane.
struct ForgePaneWidthSpec: Sendable {
  let defaultWidth: Double
  let minWidth: Double
  let maxWidth: Double
  let collapseThreshold: Double?
  let storageKey: String

  static let sidebar = ForgePaneWidthSpec(
    defaultWidth: 236,
    minWidth: 212,
    maxWidth: 360,
    collapseThreshold: 156,
    storageKey: "forge.v3.sidebarWidth"
  )

  static let browser = ForgePaneWidthSpec(
    defaultWidth: 520,
    minWidth: 340,
    maxWidth: 760,
    collapseThreshold: nil,
    storageKey: "forge.v3.browserSplitWidth"
  )

  static let document = ForgePaneWidthSpec(
    defaultWidth: 480,
    minWidth: 360,
    maxWidth: 960,
    collapseThreshold: nil,
    storageKey: "forge.v4.documentSplitWidth"
  )

  static let activity = ForgePaneWidthSpec(
    defaultWidth: 368,
    minWidth: 300,
    maxWidth: 560,
    collapseThreshold: nil,
    storageKey: "forge.v4.activityRailWidth"
  )

  static let inspector = ForgePaneWidthSpec(
    defaultWidth: 360,
    minWidth: 300,
    maxWidth: 540,
    collapseThreshold: nil,
    storageKey: "forge.v4.inspectorRailWidth"
  )
}

/// Single source of truth for dynamic pane width clamping and reserved overlay offsets.
enum ForgePaneLayoutState {
  static let centerMinWidth: Double = 360

  /// Computes a safe dynamic upper bound so adjacent panes never overflow the window.
  static func dynamicMaxWidth(
    for spec: ForgePaneWidthSpec,
    containerWidth: Double,
    reservedOtherWidth: Double,
    minCenterWidth: Double = centerMinWidth
  ) -> Double {
    let available = max(0, containerWidth - reservedOtherWidth - minCenterWidth)
    return min(spec.maxWidth, max(min(spec.minWidth, available), available))
  }

  /// Clamps a persisted or dragged pane width cleanly within `[safeMin, safeMax]`.
  static func clampedWidth(
    raw: Double,
    spec: ForgePaneWidthSpec,
    containerWidth: Double,
    reservedOtherWidth: Double,
    minCenterWidth: Double = centerMinWidth
  ) -> CGFloat {
    let safeMax = dynamicMaxWidth(
      for: spec,
      containerWidth: containerWidth,
      reservedOtherWidth: reservedOtherWidth,
      minCenterWidth: minCenterWidth
    )
    let safeMin = min(spec.minWidth, safeMax)
    return CGFloat(min(max(raw, safeMin), safeMax))
  }

  /// Unified reservation calculation shared between shell layout and floating overlays.
  static func rightRailReservedWidth(
    pane: ForgeRightRailPane,
    isSettingsSurface: Bool,
    destination: DetaillessDestination,
    containerWidth: Double,
    sidebarWidth: Double,
    browserWidth: Double,
    documentWidth: Double,
    documentExpanded: Bool,
    activityWidth: Double,
    inspectorWidth: Double
  ) -> CGFloat {
    guard !isSettingsSurface else { return 0 }
    switch pane {
    case .browser:
      guard destination != .browser else { return 0 }
      return clampedWidth(
        raw: browserWidth,
        spec: .browser,
        containerWidth: containerWidth,
        reservedOtherWidth: sidebarWidth
      )
    case .document:
      let maxAllowed = dynamicMaxWidth(
        for: .document,
        containerWidth: containerWidth,
        reservedOtherWidth: sidebarWidth
      )
      if documentExpanded { return CGFloat(maxAllowed) }
      return clampedWidth(
        raw: documentWidth,
        spec: .document,
        containerWidth: containerWidth,
        reservedOtherWidth: sidebarWidth
      )
    case .activity:
      return clampedWidth(
        raw: activityWidth,
        spec: .activity,
        containerWidth: containerWidth,
        reservedOtherWidth: sidebarWidth
      )
    case .inspector:
      guard destination == .bot else { return 0 }
      return clampedWidth(
        raw: inspectorWidth,
        spec: .inspector,
        containerWidth: containerWidth,
        reservedOtherWidth: sidebarWidth
      )
    case .none:
      return 0
    }
  }

  /// Normalizes active right-rail state when navigating between destinations so
  /// destination-scoped panes never leak into unrelated surfaces.
  static func normalizedRightRailPane(
    current: ForgeRightRailPane,
    nextDestination: DetaillessDestination
  ) -> ForgeRightRailPane {
    switch nextDestination {
    case .settings:
      if current == .activity || current == .inspector { return .none }
      return current
    case .browser:
      if current == .browser || current == .inspector { return .none }
      return current
    case .bot:
      return current
    case .requirements, .project, .workflows, .knowledge, .plugins:
      if current == .inspector { return .none }
      return current
    }
  }

  /// Invalidates a stored Bot return anchor when the active bot or thread diverges.
  static func reconciledBotReturnAnchor(
    _ anchor: BotReturnAnchor?,
    selectedBotId: String,
    selectedThreadId: String?
  ) -> BotReturnAnchor? {
    guard let anchor else { return nil }
    guard anchor.botId == selectedBotId, anchor.threadId == selectedThreadId else { return nil }
    return anchor
  }

  /// Computes the symmetric return anchor across Bot/Agent mode switches.
  static func resolvedModeToggleAnchor(
    currentMode: ForgeClientMode,
    nextMode: ForgeClientMode,
    existingAnchor: BotReturnAnchor?,
    botId: String,
    botName: String,
    threadId: String?
  ) -> BotReturnAnchor? {
    if nextMode == .bot { return nil }
    if currentMode == .bot && nextMode == .agent {
      return existingAnchor
        ?? BotReturnAnchor(
          botId: botId,
          botName: botName,
          threadId: threadId,
          messageId: nil,
          sourceLabel: nil
        )
    }
    return existingAnchor
  }

  /// Computes the next right-rail pane when switching between Bot and Agent modes.
  /// Shared parallel panes (`.activity`, `.browser`, `.document`) stay open so the user's
  /// observation context is preserved; only the Agent-scoped `.inspector` closes on `.bot`.
  static func rightRailPaneAfterModeSwitch(
    current: ForgeRightRailPane,
    nextMode: ForgeClientMode
  ) -> ForgeRightRailPane {
    if nextMode == .bot && current == .inspector {
      return .none
    }
    return current
  }

  /// Computes the symmetric client mode and right-rail transition for toggling Inspector (`⌘⌥I`).
  static func resolvedInspectorToggle(
    currentMode: ForgeClientMode,
    currentPane: ForgeRightRailPane
  ) -> (nextMode: ForgeClientMode, nextPane: ForgeRightRailPane, switchedFromBot: Bool) {
    if currentMode == .bot {
      return (nextMode: .agent, nextPane: .inspector, switchedFromBot: true)
    }
    return (
      nextMode: currentMode,
      nextPane: currentPane == .inspector ? .none : .inspector,
      switchedFromBot: false
    )
  }
}
