import SwiftUI

/// Unified 3-state browser + desktop Computer Use takeover signal for Mission strips/ribbons.
enum MissionTakeoverSignal: Equatable {
  case needsTakeover(browserHandoffCount: Int, desktopLockState: ComputerUseFeedbackProjection.LockState)
  case active(browserRunningCount: Int, browserTabCount: Int, desktopControlling: Bool)
  case idle

  var icon: ForgeLucideIcon {
    switch self {
    case .needsTakeover(let browserHandoffCount, _):
      return browserHandoffCount > 0 ? .globe : .cpu
    case .active(_, _, let desktopControlling):
      return desktopControlling ? .cpu : .globe
    case .idle:
      return .globe
    }
  }

  var routesToDesktopActivity: Bool {
    switch self {
    case .needsTakeover(let browserHandoffCount, _):
      return browserHandoffCount == 0
    case .active(_, _, let desktopControlling):
      return desktopControlling
    case .idle:
      return false
    }
  }

  var isUrgentTakeover: Bool {
    if case .needsTakeover = self { return true }
    return false
  }

  var compactLabel: String {
    switch self {
    case .needsTakeover(let browserHandoffCount, let desktopLockState):
      if browserHandoffCount > 0 {
        return L10n.t("mission.takeoverPending", "\(browserHandoffCount)")
      }
      return desktopLockState == .takingOver
        ? L10n.t("computerUse.hud.takingOverTitle")
        : L10n.t("computerUse.hud.handedOffTitle")
    case .active(let browserRunningCount, let browserTabCount, let desktopControlling):
      if desktopControlling {
        return L10n.t("computerUse.hud.controllingTitle")
      }
      if browserRunningCount > 0 {
        return L10n.t("browser.splitDrawer.agentControlling", "\(browserRunningCount)")
      }
      return L10n.t("mission.takeoverTabs", "\(browserTabCount)")
    case .idle:
      return L10n.t("mission.takeoverReady")
    }
  }

  var ribbonAlertLabel: String {
    switch self {
    case .needsTakeover(let browserHandoffCount, let desktopLockState):
      if browserHandoffCount > 0 {
        return L10n.t("mission.ribbon.handoffAlert", "\(browserHandoffCount)")
      }
      return desktopLockState == .takingOver
        ? L10n.t("computerUse.hud.takingOverTitle")
        : L10n.t("computerUse.hud.handedOffTitle")
    default:
      return compactLabel
    }
  }

  func tint(theme: ForgeTheme) -> Color? {
    switch self {
    case .needsTakeover:
      return theme.semantic.decision.color
    case .active:
      return theme.semantic.running.color
    case .idle:
      return nil
    }
  }
}

enum MissionTakeoverSignalResolver {
  static func resolve(
    browserPendingHandoffCount: Int,
    browserAgentRunningCount: Int,
    browserTabCount: Int,
    desktopLockState: ComputerUseFeedbackProjection.LockState
  ) -> MissionTakeoverSignal {
    let handoffs = max(0, browserPendingHandoffCount)
    if handoffs > 0 || desktopLockState == .handedOff || desktopLockState == .takingOver {
      return .needsTakeover(browserHandoffCount: handoffs, desktopLockState: desktopLockState)
    }
    let running = max(0, browserAgentRunningCount)
    let tabs = max(0, browserTabCount)
    if desktopLockState == .controlling || running > 0 || tabs > 0 {
      return .active(
        browserRunningCount: running,
        browserTabCount: tabs,
        desktopControlling: desktopLockState == .controlling
      )
    }
    return .idle
  }
}

/// Pure partitioning, deduplication, and Flywheel count logic for Mission strips & ribbons.
enum MissionLiveStatusRibbonLogic {
  static let maxVisibleBots = 5

  static func partitionBots(
    _ bots: [ForgeBotProfile],
    maxVisible: Int = maxVisibleBots
  ) -> (visible: [ForgeBotProfile], overflow: [ForgeBotProfile]) {
    let clampedLimit = max(0, maxVisible)
    guard bots.count > clampedLimit else {
      return (visible: bots, overflow: [])
    }
    return (
      visible: Array(bots.prefix(clampedLimit)),
      overflow: Array(bots.dropFirst(clampedLimit))
    )
  }

  /// Removes goals already surfaced in `MissionOutcomesPulseView` from `BotEmptyHeroView`
  /// so running / waiting-decision items never stack twice on the empty hero.
  static func deduplicateEmptyHero(
    pulseItems: [DetaillessActivityItem],
    runningGoals: [DetaillessActivityItem],
    waitingDecisionTasks: [DetaillessActivityItem]
  ) -> (runningGoals: [DetaillessActivityItem], waitingDecisionTasks: [DetaillessActivityItem]) {
    let surfacedIds = Set(pulseItems.prefix(3).map(\.requirementId))
    guard !surfacedIds.isEmpty else {
      return (runningGoals: runningGoals, waitingDecisionTasks: waitingDecisionTasks)
    }
    return (
      runningGoals: runningGoals.filter { !surfacedIds.contains($0.requirementId) },
      waitingDecisionTasks: waitingDecisionTasks.filter { !surfacedIds.contains($0.requirementId) }
    )
  }

  static func flywheelPendingCount(
    recalled: [RuntimeBotWorkflowMemoryItem],
    all: [RuntimeBotWorkflowMemoryItem],
    catalog: [WorkflowCatalogItem]
  ) -> Int {
    WorkflowMemoryPromotionLookup.deduplicatedCandidates(
      recalled: recalled,
      all: all,
      catalog: catalog
    )
    .filter { !$0.isPromoted }
    .count
  }
}
