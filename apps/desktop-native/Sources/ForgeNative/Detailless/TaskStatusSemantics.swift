import Foundation
import SwiftUI

/// Dimension 1: Goal lifecycle (目标生命周期) — independent of live execution state.
enum TaskGoalLifecycle: String, Equatable, Sendable {
  case active
  case completed
  case cancelled

  var label: String {
    switch self {
    case .active: return L10n.t("task.status.incomplete")
    case .completed: return L10n.t("task.status.completed")
    case .cancelled: return L10n.t("designSystem.status.canceled")
    }
  }
}

/// Dimension 2: Actual execution state (实际执行状态).
enum TaskExecutionState: String, Equatable, Sendable {
  case waiting
  case queued
  case running
  case paused
  case blocked
  case failed
  case unknown
  case settled

  var label: String {
    switch self {
    case .waiting: return L10n.t("task.status.waitingToStart")
    case .queued: return L10n.t("designSystem.status.queued")
    case .running: return L10n.t("menubar.status.running")
    case .paused: return L10n.t("designSystem.status.paused")
    case .blocked: return L10n.t("task.status.blocked")
    case .failed: return L10n.t("projection.status.executionFailed")
    case .unknown: return L10n.t("designSystem.status.unknown")
    case .settled: return L10n.t("task.status.ended")
    }
  }
}

/// Dimension 3: User responsibility (用户责任).
enum TaskUserResponsibility: String, Equatable, Sendable {
  case none
  case needsDecision
  case needsMoreInfo
  case waitingAcceptance

  var label: String {
    switch self {
    case .none: return L10n.t("task.status.noActionNeeded")
    case .needsDecision: return L10n.t("task.decision.bannerTitle")
    case .needsMoreInfo: return L10n.t("taskStatus.needsMoreInfo")
    case .waitingAcceptance: return L10n.t("task.status.awaitingAcceptance")
    }
  }

  var requiresUserAction: Bool {
    self != .none
  }
}

/// Unified 3-dimensional semantic classification for a Forge Task (canonical Requirement).
struct TaskSemanticDimensions: Equatable, Sendable {
  let goalLifecycle: TaskGoalLifecycle
  let executionState: TaskExecutionState
  let userResponsibility: TaskUserResponsibility

  /// Primary concise status label shown on task list rows and headers.
  var primaryStatusLabel: String {
    switch userResponsibility {
    case .waitingAcceptance:
      return L10n.t("task.status.awaitingAcceptance")
    case .needsDecision:
      return L10n.t("taskStatus.needsConfirmation")
    case .needsMoreInfo:
      return L10n.t("task.status.needsMoreInfo")
    case .none:
      switch goalLifecycle {
      case .completed: return L10n.t("task.status.completed")
      case .cancelled: return L10n.t("designSystem.status.canceled")
      case .active: return executionState.label
      }
    }
  }

  /// Concise status line for task detail header (e.g. "执行中" or "已暂停 · 需要你确认").
  var detailSummaryLabel: String {
    switch goalLifecycle {
    case .completed:
      return L10n.t("task.status.completed")
    case .cancelled:
      return L10n.t("designSystem.status.canceled")
    case .active:
      if userResponsibility.requiresUserAction {
        return "\(executionState.label) · \(userResponsibility.label)"
      }
      return executionState.label
    }
  }

  func toneColor(in theme: ForgeTheme) -> Color {
    if goalLifecycle == .completed { return theme.semantic.delivered.color }
    if goalLifecycle == .cancelled { return theme.ink.tertiary.color }
    switch userResponsibility {
    case .waitingAcceptance: return theme.semantic.accent.color
    case .needsDecision, .needsMoreInfo: return theme.semantic.decision.color
    case .none:
      switch executionState {
      case .running: return theme.semantic.running.color
      case .failed: return theme.semantic.failed.color
      case .blocked, .paused: return theme.semantic.decision.color
      case .queued, .waiting, .unknown, .settled: return theme.semantic.idle.color
      }
    }
  }

  /// Derives the 3 independent dimensions from canonical status + evidence/acceptance signals.
  static func derive(
    status: ForgeTaskStatus,
    hasEvidence: Bool = false,
    hasUnfinishedCriteria: Bool = false,
    stopReason: String? = nil
  ) -> TaskSemanticDimensions {
    let normalizedStop = (stopReason ?? "").lowercased()
    switch status {
    case .delivered:
      return TaskSemanticDimensions(
        goalLifecycle: .completed, executionState: .settled, userResponsibility: .none)
    case .cancelled:
      return TaskSemanticDimensions(
        goalLifecycle: .cancelled, executionState: .settled, userResponsibility: .none)
    case .running:
      return TaskSemanticDimensions(
        goalLifecycle: .active, executionState: .running, userResponsibility: .none)
    case .queued:
      return TaskSemanticDimensions(
        goalLifecycle: .active, executionState: .queued, userResponsibility: .none)
    case .waitingDecision:
      let needsInfo = normalizedStop.contains("input") || normalizedStop.contains("clarif")
      if !needsInfo && hasEvidence && !hasUnfinishedCriteria {
        return TaskSemanticDimensions(
          goalLifecycle: .active,
          executionState: .paused,
          userResponsibility: .waitingAcceptance
        )
      }
      return TaskSemanticDimensions(
        goalLifecycle: .active,
        executionState: .paused,
        userResponsibility: needsInfo ? .needsMoreInfo : .needsDecision
      )
    case .paused:
      return TaskSemanticDimensions(
        goalLifecycle: .active, executionState: .paused, userResponsibility: .none)
    case .blocked:
      let needsInfo = normalizedStop.contains("clarif") || normalizedStop.contains("missing")
      return TaskSemanticDimensions(
        goalLifecycle: .active,
        executionState: .blocked,
        userResponsibility: needsInfo ? .needsMoreInfo : .none
      )
    case .failed:
      return TaskSemanticDimensions(
        goalLifecycle: .active, executionState: .failed, userResponsibility: .none)
    case .unknown:
      return TaskSemanticDimensions(
        goalLifecycle: .active, executionState: .unknown, userResponsibility: .none)
    case .idleRequirement:
      if hasEvidence && !hasUnfinishedCriteria {
        return TaskSemanticDimensions(
          goalLifecycle: .active,
          executionState: .waiting,
          userResponsibility: .waitingAcceptance
        )
      }
      return TaskSemanticDimensions(
        goalLifecycle: .active, executionState: .waiting, userResponsibility: .none)
    }
  }
}

/// State-driven action kinds replacing static "让 Bot 推进".
enum TaskActionKind: String, Equatable, Sendable {
  case startExecution
  case editGoal
  case viewProgress
  case pauseExecution
  case handleDecision
  case viewContext
  case retryExecution
  case viewFailureReason
  case resumeExecution
  case reviewDeliverables
  case requestChanges
  case reopenTask
  case verifyStatus
  case viewDiagnostics
}

struct TaskActionSpec: Equatable, Sendable {
  let kind: TaskActionKind
  let title: String
  let icon: ForgeLucideIcon
}

struct TaskActionPlan: Equatable, Sendable {
  let primary: TaskActionSpec
  let secondary: TaskActionSpec

  /// Returns state-driven primary and secondary actions matching the user's current decision need.
  static func forDimensions(_ dims: TaskSemanticDimensions) -> TaskActionPlan {
    switch dims.goalLifecycle {
    case .completed:
      return TaskActionPlan(
        primary: TaskActionSpec(
          kind: .reviewDeliverables, title: L10n.t("task.action.viewDeliverables"),
          icon: .checkCircle),
        secondary: TaskActionSpec(
          kind: .reopenTask, title: L10n.t("task.action.reopen"), icon: .rotateCw)
      )
    case .cancelled:
      return TaskActionPlan(
        primary: TaskActionSpec(
          kind: .viewContext, title: L10n.t("task.action.viewHistory"), icon: .fileText),
        secondary: TaskActionSpec(
          kind: .reopenTask, title: L10n.t("task.action.reopen"), icon: .rotateCw)
      )
    case .active:
      switch dims.userResponsibility {
      case .waitingAcceptance:
        return TaskActionPlan(
          primary: TaskActionSpec(
            kind: .reviewDeliverables, title: L10n.t("task.action.viewResult"), icon: .checkCircle),
          secondary: TaskActionSpec(
            kind: .requestChanges, title: L10n.t("task.action.addRequirements"), icon: .pencil)
        )
      case .needsDecision, .needsMoreInfo:
        return TaskActionPlan(
          primary: TaskActionSpec(
            kind: .handleDecision, title: L10n.t("task.action.handleDecision"), icon: .inbox),
          secondary: TaskActionSpec(
            kind: .viewContext, title: L10n.t("task.action.viewContext"), icon: .bubble)
        )
      case .none:
        switch dims.executionState {
        case .running:
          return TaskActionPlan(
            primary: TaskActionSpec(
              kind: .viewProgress, title: L10n.t("task.action.viewProgress"), icon: .activity),
            secondary: TaskActionSpec(
              kind: .pauseExecution, title: L10n.t("task.action.pause"), icon: .square)
          )
        case .failed:
          return TaskActionPlan(
            primary: TaskActionSpec(
              kind: .retryExecution, title: L10n.t("task.action.retry"), icon: .rotateCw),
            secondary: TaskActionSpec(
              kind: .viewFailureReason, title: L10n.t("task.action.viewCause"), icon: .alertTriangle
            )
          )
        case .paused:
          return TaskActionPlan(
            primary: TaskActionSpec(
              kind: .resumeExecution, title: L10n.t("task.action.resumeExecution"), icon: .play),
            secondary: TaskActionSpec(
              kind: .editGoal, title: L10n.t("task.action.modifyGoal"), icon: .pencil)
          )
        case .blocked:
          return TaskActionPlan(
            primary: TaskActionSpec(
              kind: .viewContext, title: L10n.t("task.action.viewBlocker"), icon: .alertTriangle),
            secondary: TaskActionSpec(
              kind: .editGoal, title: L10n.t("task.action.adjustGoal"), icon: .pencil)
          )
        case .unknown:
          return TaskActionPlan(
            primary: TaskActionSpec(
              kind: .verifyStatus, title: L10n.t("task.action.verifyStatus"), icon: .rotateCw),
            secondary: TaskActionSpec(
              kind: .viewDiagnostics, title: L10n.t("task.action.viewDiagnostics"), icon: .code2)
          )
        case .waiting, .queued, .settled:
          return TaskActionPlan(
            primary: TaskActionSpec(
              kind: .startExecution, title: L10n.t("task.action.startExecution"), icon: .play),
            secondary: TaskActionSpec(
              kind: .editGoal, title: L10n.t("task.action.editGoal"), icon: .pencil)
          )
        }
      }
    }
  }
}

/// Non-conflated filter categories for the Tasks workspace aligned with kernel states.
enum TaskWorkspaceFilter: String, CaseIterable, Identifiable, Sendable {
  case all
  case needsMe
  case running
  case waiting
  case ended = "completed"

  var id: String { rawValue }

  var title: String {
    switch self {
    case .all: return L10n.t("common.all")
    case .needsMe: return L10n.t("task.status.needsMyAttention")
    case .running: return L10n.t("menubar.status.running")
    case .waiting: return L10n.t("task.status.waitingToStart")
    case .ended: return L10n.t("task.status.ended")
    }
  }

  func matches(_ dims: TaskSemanticDimensions) -> Bool {
    switch self {
    case .all:
      return true
    case .needsMe:
      return dims.goalLifecycle == .active
        && (dims.userResponsibility.requiresUserAction
          || dims.executionState == .failed
          || dims.executionState == .blocked)
    case .running:
      return dims.goalLifecycle == .active
        && !dims.userResponsibility.requiresUserAction
        && dims.executionState == .running
    case .waiting:
      return dims.goalLifecycle == .active
        && !dims.userResponsibility.requiresUserAction
        && (dims.executionState == .waiting
          || dims.executionState == .queued
          || dims.executionState == .paused
          || dims.executionState == .unknown)
    case .ended:
      return dims.goalLifecycle == .completed || dims.goalLifecycle == .cancelled
    }
  }
}

/// Sanitizes internal machine IDs (e.g. `project_270bd126164592acfdc96bca`) so they never leak into list rows.
enum TaskProjectNameSanitizer {
  static func looksLikeInternalId(_ value: String) -> Bool {
    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return false }
    let lower = trimmed.lowercased()
    if lower.hasPrefix("project_") || lower.hasPrefix("repo_") || lower.hasPrefix("proj_") {
      let suffix = lower.split(separator: "_", maxSplits: 1).last.map(String.init) ?? ""
      if suffix.count >= 8 && suffix.allSatisfy({ $0.isHexDigit || $0 == "-" }) {
        return true
      }
    }
    return false
  }

  static func displayName(
    rawProjectId: String?,
    semanticProjectNames: [String: String],
    repositoryNames: [String: String] = [:]
  ) -> String? {
    guard let raw = rawProjectId?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty
    else { return nil }
    if let mapped = semanticProjectNames[raw]?.trimmingCharacters(in: .whitespacesAndNewlines),
      !mapped.isEmpty, !looksLikeInternalId(mapped)
    {
      return mapped
    }
    if let repoMapped = repositoryNames[raw]?.trimmingCharacters(in: .whitespacesAndNewlines),
      !repoMapped.isEmpty, !looksLikeInternalId(repoMapped)
    {
      return repoMapped
    }
    if looksLikeInternalId(raw) {
      return nil
    }
    return raw
  }
}

/// Concise relative and clock time formatters for task rows and stale-data banners.
enum TaskRelativeTimeFormatter {
  private static let lock = NSLock()
  private static let clockFormatter: DateFormatter = {
    let f = DateFormatter()
    f.dateFormat = "HH:mm"
    return f
  }()
  private static let monthDayFormatter: DateFormatter = {
    let f = DateFormatter()
    f.dateFormat = L10n.t("task.time.shortDateFormat")
    return f
  }()

  static func relativeLabel(for isoString: String?, now: Date = Date()) -> String? {
    guard let isoString, let date = ForgeISO8601.parse(isoString) else { return nil }
    let seconds = max(0, now.timeIntervalSince(date))
    if seconds < 60 { return L10n.t("task.time.justNow") }
    let minutes = Int(seconds / 60)
    if minutes < 60 { return L10n.t("task.time.minutesAgo", "\(minutes)") }
    let hours = Int(seconds / 3600)
    if hours < 24 { return L10n.t("task.time.hoursAgo", "\(hours)") }
    let days = Int(seconds / 86400)
    if days == 1 { return L10n.t("task.time.yesterday") }
    if days < 7 { return L10n.t("task.time.daysAgo", "\(days)") }
    lock.lock()
    defer { lock.unlock() }
    return monthDayFormatter.string(from: date)
  }

  static func clockTime(for date: Date) -> String {
    lock.lock()
    defer { lock.unlock() }
    return clockFormatter.string(from: date)
  }
}
