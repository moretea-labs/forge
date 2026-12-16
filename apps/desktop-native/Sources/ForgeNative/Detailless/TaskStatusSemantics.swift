import Foundation
import SwiftUI

/// Dimension 1: Goal lifecycle (目标生命周期) — independent of live execution state.
enum TaskGoalLifecycle: String, Equatable, Sendable {
  case active
  case completed
  case cancelled

  var label: String {
    switch self {
    case .active: return "未完成"
    case .completed: return "已完成"
    case .cancelled: return "已取消"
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
    case .waiting: return "等待开始"
    case .queued: return "排队中"
    case .running: return "执行中"
    case .paused: return "已暂停"
    case .blocked: return "已阻塞"
    case .failed: return "执行失败"
    case .unknown: return "状态未知"
    case .settled: return "已结束"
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
    case .none: return "无需你处理"
    case .needsDecision: return "需要你确认"
    case .needsMoreInfo: return "需要补充信息"
    case .waitingAcceptance: return "等待验收"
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
      return "等待验收"
    case .needsDecision:
      return "需要确认"
    case .needsMoreInfo:
      return "需补充信息"
    case .none:
      switch goalLifecycle {
      case .completed: return "已完成"
      case .cancelled: return "已取消"
      case .active: return executionState.label
      }
    }
  }

  /// Concise status line for task detail header (e.g. "执行中" or "已暂停 · 需要你确认").
  var detailSummaryLabel: String {
    switch goalLifecycle {
    case .completed:
      return "已完成"
    case .cancelled:
      return "已取消"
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
        primary: TaskActionSpec(kind: .reviewDeliverables, title: "查看交付物", icon: .checkCircle),
        secondary: TaskActionSpec(kind: .reopenTask, title: "重新打开", icon: .rotateCw)
      )
    case .cancelled:
      return TaskActionPlan(
        primary: TaskActionSpec(kind: .viewContext, title: "查看记录", icon: .fileText),
        secondary: TaskActionSpec(kind: .reopenTask, title: "重新打开", icon: .rotateCw)
      )
    case .active:
      switch dims.userResponsibility {
      case .waitingAcceptance:
        return TaskActionPlan(
          primary: TaskActionSpec(kind: .reviewDeliverables, title: "查看结果", icon: .checkCircle),
          secondary: TaskActionSpec(kind: .requestChanges, title: "补充要求", icon: .pencil)
        )
      case .needsDecision, .needsMoreInfo:
        return TaskActionPlan(
          primary: TaskActionSpec(kind: .handleDecision, title: "处理决策", icon: .inbox),
          secondary: TaskActionSpec(kind: .viewContext, title: "查看上下文", icon: .bubble)
        )
      case .none:
        switch dims.executionState {
        case .running:
          return TaskActionPlan(
            primary: TaskActionSpec(kind: .viewProgress, title: "查看进展", icon: .activity),
            secondary: TaskActionSpec(kind: .pauseExecution, title: "暂停", icon: .square)
          )
        case .failed:
          return TaskActionPlan(
            primary: TaskActionSpec(kind: .retryExecution, title: "重试", icon: .rotateCw),
            secondary: TaskActionSpec(kind: .viewFailureReason, title: "查看原因", icon: .alertTriangle)
          )
        case .paused:
          return TaskActionPlan(
            primary: TaskActionSpec(kind: .resumeExecution, title: "继续执行", icon: .play),
            secondary: TaskActionSpec(kind: .editGoal, title: "修改目标", icon: .pencil)
          )
        case .blocked:
          return TaskActionPlan(
            primary: TaskActionSpec(kind: .viewContext, title: "查看阻塞", icon: .alertTriangle),
            secondary: TaskActionSpec(kind: .editGoal, title: "调整目标", icon: .pencil)
          )
        case .unknown:
          return TaskActionPlan(
            primary: TaskActionSpec(kind: .verifyStatus, title: "核实状态", icon: .rotateCw),
            secondary: TaskActionSpec(kind: .viewDiagnostics, title: "查看诊断", icon: .code2)
          )
        case .waiting, .queued, .settled:
          return TaskActionPlan(
            primary: TaskActionSpec(kind: .startExecution, title: "开始执行", icon: .play),
            secondary: TaskActionSpec(kind: .editGoal, title: "编辑目标", icon: .pencil)
          )
        }
      }
    }
  }
}

/// Non-conflated filter categories for the Tasks workspace.
enum TaskWorkspaceFilter: String, CaseIterable, Identifiable, Sendable {
  case all
  case needsMe
  case running
  case waiting
  case attentionOther
  case completed
  case archived

  var id: String { rawValue }

  var title: String {
    switch self {
    case .all: return "全部"
    case .needsMe: return "需我处理"
    case .running: return "执行中"
    case .waiting: return "等待中"
    case .attentionOther: return "暂停与异常"
    case .completed: return "已完成"
    case .archived: return "已归档"
    }
  }

  func matches(_ dims: TaskSemanticDimensions) -> Bool {
    switch self {
    case .all:
      return true
    case .needsMe:
      return dims.goalLifecycle == .active && dims.userResponsibility.requiresUserAction
    case .running:
      return dims.goalLifecycle == .active && dims.executionState == .running
    case .waiting:
      return dims.goalLifecycle == .active
        && !dims.userResponsibility.requiresUserAction
        && (dims.executionState == .waiting || dims.executionState == .queued)
    case .attentionOther:
      return dims.goalLifecycle == .active
        && !dims.userResponsibility.requiresUserAction
        && (dims.executionState == .paused
          || dims.executionState == .blocked
          || dims.executionState == .failed
          || dims.executionState == .unknown)
    case .completed:
      return dims.goalLifecycle == .completed
    case .archived:
      return dims.goalLifecycle == .completed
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
    f.dateFormat = "M月d日"
    return f
  }()

  static func relativeLabel(for isoString: String?, now: Date = Date()) -> String? {
    guard let isoString, let date = ForgeISO8601.parse(isoString) else { return nil }
    let seconds = max(0, now.timeIntervalSince(date))
    if seconds < 60 { return "刚刚" }
    let minutes = Int(seconds / 60)
    if minutes < 60 { return "\(minutes) 分钟前" }
    let hours = Int(seconds / 3600)
    if hours < 24 { return "\(hours) 小时前" }
    let days = Int(seconds / 86400)
    if days == 1 { return "昨天" }
    if days < 7 { return "\(days) 天前" }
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
