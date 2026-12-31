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

  static func pendingFlywheelCandidates(
    recalled: [RuntimeBotWorkflowMemoryItem],
    all: [RuntimeBotWorkflowMemoryItem],
    catalog: [WorkflowCatalogItem]
  ) -> [WorkflowMemoryPromotionLookup.Candidate] {
    WorkflowMemoryPromotionLookup.deduplicatedCandidates(
      recalled: recalled,
      all: all,
      catalog: catalog
    )
    .filter { !$0.isPromoted }
  }

  static func flywheelPendingCount(
    recalled: [RuntimeBotWorkflowMemoryItem],
    all: [RuntimeBotWorkflowMemoryItem],
    catalog: [WorkflowCatalogItem]
  ) -> Int {
    pendingFlywheelCandidates(recalled: recalled, all: all, catalog: catalog).count
  }
}

/// Aggregated live pulse summary for `MissionOutcomesPulseView`.
struct MissionOutcomesPulseSummary: Equatable, Sendable {
  let waitingDecisionCount: Int
  let runningCount: Int
  let deliveredCount: Int

  var isEmpty: Bool {
    waitingDecisionCount == 0 && runningCount == 0 && deliveredCount == 0
  }

  var compactLabel: String {
    var parts: [String] = []
    if waitingDecisionCount > 0 {
      parts.append(L10n.t("mission.outcomes.countWaiting", "\(waitingDecisionCount)"))
    }
    if runningCount > 0 {
      parts.append(L10n.t("mission.outcomes.countRunning", "\(runningCount)"))
    }
    if deliveredCount > 0 {
      parts.append(L10n.t("mission.outcomes.countDelivered", "\(deliveredCount)"))
    }
    return parts.joined(separator: " · ")
  }
}

/// Pure prioritization, summarization, and subtitle/CTA helpers for `MissionOutcomesPulseView`.
enum MissionOutcomesPulseLogic {
  static func priorityRank(for status: ForgeTaskStatus) -> Int? {
    switch status {
    case .waitingDecision: return 0
    case .running: return 1
    case .delivered: return 2
    default: return nil
    }
  }

  static func prioritize(
    _ items: [DetaillessActivityItem],
    limit: Int = 3
  ) -> [DetaillessActivityItem] {
    guard limit > 0 else { return [] }
    let ranked = items.enumerated().compactMap { index, item -> (Int, Int, DetaillessActivityItem)? in
      guard let rank = priorityRank(for: item.status) else { return nil }
      return (rank, index, item)
    }
    return ranked
      .sorted { lhs, rhs in
        if lhs.0 != rhs.0 { return lhs.0 < rhs.0 }
        return lhs.1 < rhs.1
      }
      .prefix(limit)
      .map(\.2)
  }

  static func summarize(_ items: [DetaillessActivityItem]) -> MissionOutcomesPulseSummary {
    var waiting = 0
    var running = 0
    var delivered = 0
    for item in items {
      switch item.status {
      case .waitingDecision: waiting += 1
      case .running: running += 1
      case .delivered: delivered += 1
      default: break
      }
    }
    return MissionOutcomesPulseSummary(
      waitingDecisionCount: waiting,
      runningCount: running,
      deliveredCount: delivered
    )
  }

  static func subtitle(for item: DetaillessActivityItem) -> String? {
    let cleanTitle = item.title.trimmingCharacters(in: .whitespacesAndNewlines)
    if let rawBlocker = item.blocker?.trimmingCharacters(in: .whitespacesAndNewlines),
      !rawBlocker.isEmpty,
      rawBlocker != cleanTitle
    {
      return rawBlocker
    }
    let cleanStage = item.stageSummary.trimmingCharacters(in: .whitespacesAndNewlines)
    if !cleanStage.isEmpty && cleanStage != cleanTitle {
      return cleanStage
    }
    return nil
  }

  static func statusLabel(for status: ForgeTaskStatus) -> String {
    switch status {
    case .waitingDecision: return L10n.t("mission.outcomes.statusWaiting")
    case .running: return L10n.t("mission.outcomes.statusRunning")
    case .delivered: return L10n.t("mission.outcomes.statusDelivered")
    default: return status.rawValue
    }
  }

  static func actionLabel(for status: ForgeTaskStatus) -> String {
    switch status {
    case .waitingDecision: return L10n.t("mission.outcomes.actionDecide")
    case .running: return L10n.t("mission.outcomes.actionInspect")
    case .delivered: return L10n.t("mission.outcomes.actionReview")
    default: return L10n.t("mission.outcomes.actionInspect")
    }
  }
}
