import Combine
import Foundation
import OSLog

struct NativeWorkspaceStore: Codable {
  private static let logger = Logger(
    subsystem: "com.forge.desktop", category: "NativeWorkspaceStore"
  )
  static let currentSchemaVersion = 1

  let schemaVersion: Int
  let threads: [ChatThread]
  let selectedThreadId: String?
  let selectedProjectId: String?
  let repoId: String?
  let checkoutId: String?

  init(
    threads: [ChatThread], selectedThreadId: String? = nil, selectedProjectId: String?,
    repoId: String?, checkoutId: String?
  ) {
    schemaVersion = Self.currentSchemaVersion
    self.threads = threads
    self.selectedThreadId = selectedThreadId
    self.selectedProjectId = selectedProjectId
    self.repoId = repoId
    self.checkoutId = checkoutId
  }

  static func decode(_ data: Data) throws -> NativeWorkspaceStore {
    let primaryError: Error
    do {
      let snapshot = try JSONDecoder().decode(Self.self, from: data)
      guard snapshot.schemaVersion == currentSchemaVersion else {
        logger.error("Unsupported NativeWorkspaceStore schemaVersion: \(snapshot.schemaVersion)")
        throw ForgeBridgeError.invalidResponse
      }
      return snapshot
    } catch let bridgeError as ForgeBridgeError {
      throw bridgeError
    } catch {
      primaryError = error
    }
    do {
      let legacyThreads = try JSONDecoder().decode([ChatThread].self, from: data)
      logger.info("Decoded legacy NativeWorkspaceStore thread array format (\(legacyThreads.count) threads)")
      let first = legacyThreads.first
      return NativeWorkspaceStore(
        threads: legacyThreads, selectedThreadId: first?.id, selectedProjectId: first?.projectId,
        repoId: first?.repoId, checkoutId: first?.checkoutId
      )
    } catch {
      logger.error(
        "Failed to decode NativeWorkspaceStore (primary: \(primaryError.localizedDescription, privacy: .public), legacy: \(error.localizedDescription, privacy: .public))"
      )
      throw error
    }
  }
}
struct AgentGitDiff: Codable {
  let repoId: String
  let checkoutId: String
  let branch: String
  let head: String
  let staged: Bool
  let paths: [String]
  let nameOnly: [String]
  let stat: String
  let patch: String
  let truncated: Bool
  var untracked: [String]? = nil
  var untrackedFiles: [String] { untracked ?? [] }
  var reviewScopeFileCount: Int {
    nameOnly.count + (staged ? 0 : untrackedFiles.count)
  }
}

struct AgentLiveActivityEvent: Codable, Identifiable {
  let phase: String
  let label: String
  let detail: String?
  let status: String
  let startedAt: String
  let completedAt: String?
  let toolCallId: String?
  var eventId: String? = nil
  var eventSeq: Int? = nil
  var output: String? = nil
  var outputTruncated: Bool? = nil
  var durationMs: Double? = nil
  var serverDurationMs: Double? = nil
  var canonicalDurationMs: Double? = nil

  var id: String { eventId ?? toolCallId ?? "\(startedAt)|\(phase)|\(label)|\(detail ?? "")" }
  var displayTitle: String { Self.displayTitle(for: label) }
  var runtimeProcessId: String? {
    guard let detail, !detail.isEmpty else { return nil }
    if detail.hasPrefix("proc_") || detail.hasPrefix("lightweight:") || detail.hasPrefix("durable:") {
      return detail
    }
    return nil
  }

  var correlationLabel: String? {
    guard let detail, !detail.isEmpty else { return nil }
    if detail.hasPrefix("proc_") || detail.hasPrefix("lightweight:") || detail.hasPrefix("durable:") {
      return "Process · \(detail)"
    }
    if detail.hasPrefix("mcp-call:") || detail.hasPrefix("forge-desktop-api-") {
      return "Request · \(detail)"
    }
    return detail
  }
  var statusLabel: String {
    switch status {
    case "running": return L10n.t("menubar.status.running")
    case "output": return L10n.t("workspace.activity.streamingOutput")
    case "completed": return L10n.t("task.status.completed")
    case "failed": return L10n.t("designSystem.status.failed")
    case "unknown": return L10n.t("workspace.activity.unknownResult")
    case "cancelled": return L10n.t("designSystem.status.canceled")
    default: return status
    }
  }
  var durationLabel: String? {
    let measured =
      durationMs
      ?? completedAt.flatMap {
        Self.elapsedMilliseconds(startedAt: startedAt, completedAt: $0)
      }
    return measured.flatMap(Self.durationLabel(milliseconds:))
  }

  static func durationLabel(milliseconds measured: Double) -> String? {
    guard measured.isFinite, measured > 0 else { return nil }
    let milliseconds = Int(measured.rounded())
    if milliseconds < 1_000 { return "\(milliseconds) ms" }
    if milliseconds < 60_000 {
      let tenths = (milliseconds + 50) / 100
      return "\(tenths / 10).\(tenths % 10) s"
    }
    return "\(milliseconds / 60_000)m \((milliseconds % 60_000) / 1_000)s"
  }

  var runtimeTimingLabel: String? {
    let canonical = canonicalDurationMs.flatMap(Self.durationLabel(milliseconds:))
    let server = serverDurationMs.flatMap(Self.durationLabel(milliseconds:))
    if let canonicalDurationMs, let canonical {
      if let serverDurationMs, serverDurationMs > canonicalDurationMs,
        let forwarding = Self.durationLabel(milliseconds: serverDurationMs - canonicalDurationMs)
      {
        return L10n.t("workspace.metrics.coreAndForwardTime", "\(canonical)", "\(forwarding)")
      }
      return L10n.t("workspace.metrics.coreTime", "\(canonical)")
    }
    return server.map { L10n.t("workspace.metrics.coreTime", "\($0)") }
  }

  static func displayTitle(for label: String) -> String {
    guard let key = toolDisplayTitleKeys[label] else { return label }
    return L10n.t(key)
  }

  static func elapsedMilliseconds(startedAt: String, completedAt: String) -> Double? {
    guard let started = parseTimestamp(startedAt),
      let completed = parseTimestamp(completedAt)
    else { return nil }
    let elapsed = completed.timeIntervalSince(started)
    guard elapsed.isFinite, elapsed > 0 else { return nil }
    return (elapsed * 1_000).rounded()
  }

  private static func parseTimestamp(_ value: String) -> Date? {
    ForgeISO8601.parse(value)
  }

  private static let toolDisplayTitleKeys: [String: String] = [
    "read_repository_file": "workspace.activity.readFile",
    "read_file": "workspace.activity.readFile",
    "search_code": "feedback.live.searchCode",
    "repository_git_status": "workspace.activity.checkGitStatus",
    "git_status": "workspace.activity.checkGitStatus",
    "repository_git_diff": "workspace.activity.viewCodeDiff",
    "git_diff": "workspace.activity.viewCodeDiff",
    "git_diff_paths": "workspace.activity.viewCodeDiff",
    "execute_command": "workspace.activity.executeCommand",
    "run_command": "workspace.activity.runCommand",
    "repository_safe_patch_apply": "workspace.activity.editSourceCode",
    "apply_patch": "workspace.activity.editSourceCode",
    "patch_plan": "workspace.activity.previewPatchPlan",
    "repository_git_commit": "workspace.activity.commitCode",
    "git_commit": "workspace.activity.commitCode",
    "git_commit_paths": "workspace.activity.commitCode",
    "rh_status": "workspace.activity.readRuntimeStatus",
    "rh_context": "feedback.live.readProjectContext",
    "requirement_get": "feedback.live.readTaskRequirements",
    "ios.xcode_test": "feedback.live.runIosTests",
    "forge_ext_save_component": "feedback.live.savePrivateComponent",
    "forge_ext_catalog": "feedback.live.readComponentCatalog",
    "forge_extensions": "workspace.activity.discoverExtensions",
    "forge_task_list": "feedback.live.readTaskList",
    "forge_task_admit": "feedback.live.registerTaskRequirements",
    "forge_task_revise": "feedback.live.updateTaskRequirements",
    "rh_project": "feedback.live.updateTaskRecord",
    "forge_project": "workspace.activity.readForgeProjectContext",
    "forge_context": "workspace.activity.discoverForgeCapabilities",
    "forge_status": "workspace.activity.readForgeRuntimeStatus",
    "forge_capability_execute": "workspace.activity.executeForgeCapability",
    "mcp_doctor": "workspace.activity.checkMcpConnection",
    "process_get": "workspace.activity.checkExecutionStatus",
    "process_status": "workspace.activity.checkExecutionStatus",
    "process_cancel": "workspace.activity.cancelProcess",
    "process_wait": "feedback.live.awaitingExecutionResult",
    "recall_knowledge": "feedback.live.recallKnowledge",
    "record_learning": "feedback.live.recordLearning",
    "memory_feedback": "feedback.live.updateMemoryFeedback",
    "plugin_action_execute": "workspace.activity.invokePlugin",
    "computer": "workspace.activity.desktopAction",
  ]
}

struct AgentActivitySummary: Equatable {
  let totalCount: Int
  let retainedCount: Int
  let runningCount: Int
  let issueCount: Int
  let slowestDurationMs: Double?

  var compactLabel: String {
    if totalCount == 0 { return L10n.t("workspace.activity.executionProcess") }
    if runningCount > 0 { return L10n.t("workspace.metrics.callsRunning", "\(totalCount)", "\(runningCount)") }
    if issueCount > 0 { return L10n.t("workspace.metrics.callsWithErrors", "\(totalCount)", "\(issueCount)") }
    if let slowestDurationMs,
      let duration = AgentLiveActivityEvent.durationLabel(milliseconds: slowestDurationMs)
    {
      return L10n.t("workspace.metrics.callsWithSlowest", "\(totalCount)", "\(duration)")
    }
    return L10n.t("workspace.metrics.callsCount", "\(totalCount)")
  }

  var accessibilityLabel: String {
    if totalCount == 0 { return L10n.t("workspace.activity.hasExecutionRecords") }
    var parts = [L10n.t("workspace.metrics.totalToolCalls", "\(totalCount)")]
    if runningCount > 0 { parts.append(L10n.t("workspace.metrics.runningCalls", "\(runningCount)")) }
    if issueCount > 0 { parts.append(L10n.t("workspace.metrics.failedOrUnknownCalls", "\(issueCount)")) }
    if let slowestDurationMs,
      let duration = AgentLiveActivityEvent.durationLabel(milliseconds: slowestDurationMs)
    {
      parts.append(L10n.t("workspace.metrics.slowestKnownCall", "\(duration)"))
    }
    if retainedCount < totalCount { parts.append(L10n.t("workspace.metrics.retainingRecentCalls", "\(retainedCount)")) }
    return parts.joined(separator: "，")
  }
}

struct AgentLiveActivity: Codable {
  let conversationId: String
  let status: String
  let phase: String?
  let toolActivityCount: Int
  let lastActivity: String?
  let startedAt: String?
  let updatedAt: String?
  let events: [AgentLiveActivityEvent]?

  var priorEvents: [AgentLiveActivityEvent] {
    guard let events, events.count > 1 else { return [] }
    return Array(events.dropLast())
  }

  var recentPriorEvents: [AgentLiveActivityEvent] {
    Array(priorEvents.suffix(4))
  }
}

// API provider receipts are persisted with their message, not in a second
// stats store. Historical messages without receipts remain unknown.
struct AgentTokenUsage: Codable, Equatable {
  let inputTokens: Int
  let outputTokens: Int
  let totalTokens: Int
  let reportedRounds: Int
  let totalRounds: Int

  var complete: Bool { reportedRounds == totalRounds }

  static func fromProviderReceipt(_ receipt: [String: Any]) -> AgentTokenUsage? {
    guard let input = receipt["inputTokens"] as? Int, input >= 0,
      let output = receipt["outputTokens"] as? Int, output >= 0,
      let total = receipt["totalTokens"] as? Int,
      let reported = receipt["reportedRounds"] as? Int,
      let rounds = receipt["totalRounds"] as? Int,
      reported > 0, reported <= rounds
    else { return nil }
    let (expectedTotal, overflow) = input.addingReportingOverflow(output)
    guard !overflow, total == expectedTotal else { return nil }
    return AgentTokenUsage(
      inputTokens: input, outputTokens: output, totalTokens: total,
      reportedRounds: reported, totalRounds: rounds
    )
  }
}
struct AgentProviderTiming: Codable, Equatable {
  let totalRounds: Int
  let totalDurationMs: Double
  let firstTokenReportedRounds: Int
  let finalRoundTimeToFirstTokenMs: Double?
  let finalRoundDurationMs: Double?
  let slowestTimeToFirstTokenMs: Double?

  static func fromProviderReceipt(_ receipt: [String: Any]) -> AgentProviderTiming? {
    guard let rounds = receipt["totalRounds"] as? Int, rounds > 0,
      let totalDuration = (receipt["totalDurationMs"] as? NSNumber)?.doubleValue,
      totalDuration.isFinite, totalDuration >= 0,
      let reported = receipt["firstTokenReportedRounds"] as? Int,
      reported >= 0, reported <= rounds
    else { return nil }
    func duration(_ key: String) -> Double? {
      guard let value = (receipt[key] as? NSNumber)?.doubleValue,
        value.isFinite, value >= 0
      else { return nil }
      return value
    }
    return AgentProviderTiming(
      totalRounds: rounds,
      totalDurationMs: totalDuration,
      firstTokenReportedRounds: reported,
      finalRoundTimeToFirstTokenMs: duration("finalRoundTimeToFirstTokenMs"),
      finalRoundDurationMs: duration("finalRoundDurationMs"),
      slowestTimeToFirstTokenMs: duration("slowestTimeToFirstTokenMs")
    )
  }

  var compactLabel: String {
    let total = AgentLiveActivityEvent.durationLabel(milliseconds: totalDurationMs)
    let first = finalRoundTimeToFirstTokenMs.flatMap(
      AgentLiveActivityEvent.durationLabel(milliseconds:))
    if totalRounds == 1 {
      let round =
        finalRoundDurationMs.flatMap(AgentLiveActivityEvent.durationLabel(milliseconds:)) ?? total
      if let first, let round { return L10n.t("workspace.metrics.firstTokenWithCurrentTurn", "\(first)", "\(round)") }
      if let round { return L10n.t("workspace.metrics.currentTurn", "\(round)") }
      return L10n.t("workspace.metrics.modelSingleTurn")
    }
    if let first, let total { return L10n.t("workspace.metrics.firstTokenWithTurns", "\(first)", "\(totalRounds)", "\(total)") }
    if let total { return L10n.t("workspace.metrics.modelTurnsWithDetail", "\(totalRounds)", "\(total)") }
    return L10n.t("workspace.metrics.modelTurns", "\(totalRounds)")
  }

  var accessibilityLabel: String {
    var parts = [L10n.t("workspace.metrics.providerTotalTurns", "\(totalRounds)")]
    if let first = finalRoundTimeToFirstTokenMs.flatMap(
      AgentLiveActivityEvent.durationLabel(milliseconds:))
    {
      parts.append(L10n.t("workspace.metrics.finalReplyFirstToken", "\(first)"))
    }
    if let duration = AgentLiveActivityEvent.durationLabel(milliseconds: totalDurationMs) {
      parts.append(L10n.t("workspace.metrics.providerCumulativeResponse", "\(duration)"))
    }
    if firstTokenReportedRounds < totalRounds {
      parts.append(L10n.t("workspace.metrics.turnsWithVisibleFirstToken", "\(firstTokenReportedRounds)"))
    }
    return parts.joined(separator: "，")
  }

  static func progressLabel(_ payload: [String: Any]) -> String? {
    guard let round = payload["round"] as? Int, round > 0 else { return nil }
    var parts = [L10n.t("workspace.metrics.modelTurnIndex", "\(round)")]
    if let first = (payload["timeToFirstTokenMs"] as? NSNumber)?.doubleValue,
      let label = AgentLiveActivityEvent.durationLabel(milliseconds: first)
    {
      parts.append(L10n.t("workspace.metrics.firstToken", "\(label)"))
    }
    if let duration = (payload["roundDurationMs"] as? NSNumber)?.doubleValue,
      let label = AgentLiveActivityEvent.durationLabel(milliseconds: duration)
    {
      parts.append(L10n.t("workspace.metrics.currentTurn", "\(label)"))
    }
    return parts.joined(separator: " · ")
  }
}
