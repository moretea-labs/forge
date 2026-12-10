import Combine
import Foundation

import Combine
import Foundation

struct ZenGitHubBoardItem: Decodable, Identifiable {
  let id: String
  let title: String
  let status: String
  let number: Int?
  let url: String?
  let isDraft: Bool
}

struct ForgeProject: Identifiable, Decodable {
  let repoId: String
  let displayName: String
  let localRoot: String?
  let checkoutId: String?
  let remoteUrl: String?
  let defaultBranch: String?
  var id: String { repoId }
  var label: String {
    guard let remoteUrl, remoteUrl.contains("github.com") else { return displayName }
    return remoteUrl.replacingOccurrences(of: ".git", with: "").split(separator: "/").suffix(2)
      .joined(separator: "/")
  }
}

struct ForgeSemanticProjectPlacement: Decodable, Equatable {
  let repositoryId: String
}

struct ForgeSemanticProject: Identifiable, Decodable, Equatable {
  let projectId: String
  let workspaceId: String?
  let displayName: String
  let status: String
  let revision: Int
  let placements: [ForgeSemanticProjectPlacement]?
  let requirementCount: Int?
  var rootRequirementId: String? = nil
  var id: String { projectId }
  var repositoryIds: [String] { placements?.map(\.repositoryId) ?? [] }
}

struct ForgeProjectRequirementSummary: Decodable, Identifiable, Equatable {
  let requirementId: String
  let revision: Int
  let projectId: String
  let repoId: String?
  let parentRequirementId: String?
  let rootRequirementId: String?
  let title: String
  let status: String
  let priority: String?
  let assignee: String?
  let progressSummary: String
  let remainingWorkCount: Int
  let acceptedEvidenceCount: Int
  let dependencyCount: Int
  let linkedPlanCount: Int
  let blockingDependencyIds: [String]
  let updatedAt: String
  var id: String { requirementId }
}

struct ForgeProjectRevisionRecord: Decodable, Identifiable, Equatable {
  let revision: Int
  let recordedAt: String
  let action: String
  var id: Int { revision }
}

struct ForgeProjectTaskTreeRow: Identifiable, Equatable {
  let task: ForgeProjectRequirementSummary
  let depth: Int
  let parentUnavailable: Bool
  var id: String { task.id }
}

struct ForgeSemanticProjectDetail: Decodable, Equatable {
  let project: ForgeSemanticProject
  let requirementCount: Int
  let taskStatusCounts: [String: Int]
  let taskPriorityCounts: [String: Int]
  let blockedTaskCount: Int
  let requirements: [ForgeProjectRequirementSummary]
  let limit: Int
  let offset: Int
  let hasMore: Bool
  let requirementsTruncated: Bool
  let revisionHistory: [ForgeProjectRevisionRecord]

  var nextRequirementOffset: Int { max(0, offset) + max(0, limit) }

  /// Rebuild from all loaded pages of the canonical task projection. A parent
  /// arriving on a later page automatically reparents its already loaded child.
  var taskTreeRows: [ForgeProjectTaskTreeRow] {
    let ids = Set(requirements.map(\.id))
    var children: [String: [ForgeProjectRequirementSummary]] = [:]
    var roots: [ForgeProjectRequirementSummary] = []
    for task in requirements {
      if let parent = task.parentRequirementId, ids.contains(parent) {
        children[parent, default: []].append(task)
      } else {
        roots.append(task)
      }
    }
    var rows: [ForgeProjectTaskTreeRow] = []
    var visited = Set<String>()
    func appendTree(_ root: ForgeProjectRequirementSummary, parentUnavailable: Bool) {
      var stack: [(ForgeProjectRequirementSummary, Int)] = [(root, 0)]
      while let (task, depth) = stack.popLast() {
        guard visited.insert(task.id).inserted else { continue }
        rows.append(
          ForgeProjectTaskTreeRow(
            task: task, depth: depth, parentUnavailable: depth == 0 && parentUnavailable
          ))
        for child in (children[task.id] ?? []).reversed() {
          stack.append((child, depth + 1))
        }
      }
    }
    for root in roots {
      appendTree(root, parentUnavailable: root.parentRequirementId != nil)
    }
    // A corrupt cycle must not hide tasks or cause infinite recursion.
    for task in requirements where !visited.contains(task.id) {
      appendTree(task, parentUnavailable: true)
    }
    return rows
  }

  func appending(_ page: ForgeSemanticProjectDetail) -> ForgeSemanticProjectDetail {
    var seen = Set(requirements.map(\.requirementId))
    let newRows = page.requirements.filter { seen.insert($0.requirementId).inserted }
    return ForgeSemanticProjectDetail(
      project: page.project,
      requirementCount: page.requirementCount,
      taskStatusCounts: page.taskStatusCounts,
      taskPriorityCounts: page.taskPriorityCounts,
      blockedTaskCount: page.blockedTaskCount,
      requirements: requirements + newRows,
      limit: page.limit,
      offset: page.offset,
      hasMore: page.hasMore,
      requirementsTruncated: page.requirementsTruncated,
      revisionHistory: page.revisionHistory
    )
  }
}

struct NativeWorkspaceStore: Codable {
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
    if let snapshot = try? JSONDecoder().decode(Self.self, from: data) {
      guard snapshot.schemaVersion == currentSchemaVersion else {
        throw ForgeBridgeError.invalidResponse
      }
      return snapshot
    }
    let legacyThreads = try JSONDecoder().decode([ChatThread].self, from: data)
    let first = legacyThreads.first
    return NativeWorkspaceStore(
      threads: legacyThreads, selectedThreadId: first?.id, selectedProjectId: first?.projectId,
      repoId: first?.repoId, checkoutId: first?.checkoutId
    )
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
  var correlationLabel: String? {
    guard let detail, !detail.isEmpty else { return nil }
    if detail.hasPrefix("proc_") { return "Process · \(detail)" }
    if detail.hasPrefix("mcp-call:") || detail.hasPrefix("forge-desktop-api-") {
      return "Request · \(detail)"
    }
    return detail
  }
  var statusLabel: String {
    switch status {
    case "running": return "执行中"
    case "output": return "输出中"
    case "completed": return "已完成"
    case "failed": return "失败"
    case "unknown": return "结果未知"
    case "cancelled": return "已取消"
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
        return "内核 \(canonical) · 转发 \(forwarding)"
      }
      return "内核 \(canonical)"
    }
    return server.map { "内核 \($0)" }
  }

  static func displayTitle(for label: String) -> String {
    toolDisplayTitles[label] ?? label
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
    let fractional = ISO8601DateFormatter()
    fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let date = fractional.date(from: value) { return date }
    let standard = ISO8601DateFormatter()
    standard.formatOptions = [.withInternetDateTime]
    return standard.date(from: value)
  }

  private static let toolDisplayTitles: [String: String] = [
    "read_repository_file": "读取文件",
    "repository_git_status": "检查 Git 状态",
    "repository_git_diff": "查看代码差异",
    "git_diff_paths": "查看代码差异",
    "execute_command": "执行命令",
    "run_command": "运行命令",
    "repository_safe_patch_apply": "修改源码",
    "apply_patch": "修改源码",
    "repository_git_commit": "提交代码",
    "git_commit_paths": "提交代码",
    "rh_status": "读取运行状态",
    "rh_context": "读取项目上下文",
    "rh_project": "更新任务记录",
    "forge_project": "读取 Forge 项目上下文",
    "forge_context": "发现 Forge 能力",
    "forge_status": "读取 Forge 运行状态",
    "forge_capability_execute": "执行 Forge 能力",
    "mcp_doctor": "检查 MCP 连接",
    "process_get": "查询执行状态",
    "process_wait": "等待执行结果",
    "plugin_action_execute": "调用插件",
    "computer": "桌面操作",
  ]
}

struct AgentActivitySummary: Equatable {
  let totalCount: Int
  let retainedCount: Int
  let runningCount: Int
  let issueCount: Int
  let slowestDurationMs: Double?

  var compactLabel: String {
    if totalCount == 0 { return "执行过程" }
    if runningCount > 0 { return "调用 \(totalCount) · \(runningCount) 运行中" }
    if issueCount > 0 { return "调用 \(totalCount) · \(issueCount) 异常" }
    if let slowestDurationMs,
      let duration = AgentLiveActivityEvent.durationLabel(milliseconds: slowestDurationMs)
    {
      return "调用 \(totalCount) · 最慢 \(duration)"
    }
    return "调用 \(totalCount)"
  }

  var accessibilityLabel: String {
    if totalCount == 0 { return "有执行记录" }
    var parts = ["共 \(totalCount) 次工具调用"]
    if runningCount > 0 { parts.append("\(runningCount) 次正在运行") }
    if issueCount > 0 { parts.append("\(issueCount) 次失败或结果未知") }
    if let slowestDurationMs,
      let duration = AgentLiveActivityEvent.durationLabel(milliseconds: slowestDurationMs)
    {
      parts.append("最慢已知调用 \(duration)")
    }
    if retainedCount < totalCount { parts.append("保留最近 \(retainedCount) 条调用记录") }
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
      if let first, let round { return "首 token \(first) · 本轮 \(round)" }
      if let round { return "本轮 \(round)" }
      return "模型 1 轮"
    }
    if let first, let total { return "首 token \(first) · \(totalRounds) 轮 \(total)" }
    if let total { return "模型 \(totalRounds) 轮 · \(total)" }
    return "模型 \(totalRounds) 轮"
  }

  var accessibilityLabel: String {
    var parts = ["Provider 共 \(totalRounds) 轮"]
    if let first = finalRoundTimeToFirstTokenMs.flatMap(
      AgentLiveActivityEvent.durationLabel(milliseconds:))
    {
      parts.append("最终回复首 token \(first)")
    }
    if let duration = AgentLiveActivityEvent.durationLabel(milliseconds: totalDurationMs) {
      parts.append("Provider 累计响应 \(duration)")
    }
    if firstTokenReportedRounds < totalRounds {
      parts.append("\(firstTokenReportedRounds) 轮报告了可见首 token")
    }
    return parts.joined(separator: "，")
  }

  static func progressLabel(_ payload: [String: Any]) -> String? {
    guard let round = payload["round"] as? Int, round > 0 else { return nil }
    var parts = ["模型第 \(round) 轮"]
    if let first = (payload["timeToFirstTokenMs"] as? NSNumber)?.doubleValue,
      let label = AgentLiveActivityEvent.durationLabel(milliseconds: first)
    {
      parts.append("首 token \(label)")
    }
    if let duration = (payload["roundDurationMs"] as? NSNumber)?.doubleValue,
      let label = AgentLiveActivityEvent.durationLabel(milliseconds: duration)
    {
      parts.append("本轮 \(label)")
    }
    return parts.joined(separator: " · ")
  }
}

struct ChatMessage: Codable, Identifiable {
  var id = UUID().uuidString
  let role: String
  let text: String
  var attachmentNames: [String]?
  // Only explicit user-selected image paths, never model-authored filesystem paths.
  var attachmentPaths: [String]? = nil
  var contextPaths: [String]?
  var toolActivityCount: Int?
  var activityEvents: [AgentLiveActivityEvent]?
  var incomplete: Bool? = nil
  var usage: AgentTokenUsage? = nil
  var providerTiming: AgentProviderTiming? = nil
  var providerUsed: String? = nil
  var modelUsed: String? = nil
  var createdAt = Date()
}
struct ChatThread: Codable, Identifiable {
  var id = UUID().uuidString
  var title = "新会话"
  var repoId: String?
  var checkoutId: String?
  var projectId: String? = nil
  // Optional durable planning context. Project/checkout remains sufficient for ordinary Agent use.
  var requirementId: String? = nil
  var planId: String? = nil
  var readOnly: Bool? = nil
  var readOnlyRepoId: String? = nil
  var readOnlyCheckoutId: String? = nil
  var provider: String?
  var model: String?
  var messages: [ChatMessage] = []
  // The complete unfinished composer belongs to this conversation.
  var pendingDraft: String? = nil
  var pendingImagePaths: [String]? = nil
  var pendingContextPaths: [String]? = nil
  var selectedSkillIds: [String]? = nil
  var hasUnsentContent: Bool {
    !(pendingDraft ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      || !(pendingImagePaths ?? []).isEmpty
      || !(pendingContextPaths ?? []).isEmpty
  }
  var markdownTranscript: String {
    var sections = ["# \(title)"]
    for message in messages {
      let speaker =
        message.role == "user" ? "用户" : message.role == "assistant" ? "Agent" : message.role
      var section = "## \(speaker)\n\n\(message.text)"
      let files = (message.contextPaths ?? []) + (message.attachmentPaths ?? [])
      let names =
        (message.attachmentNames ?? []) + files.map { URL(fileURLWithPath: $0).lastPathComponent }
      if !names.isEmpty {
        section += "\n\n附件：" + names.joined(separator: "、")
      }
      if let events = message.activityEvents, !events.isEmpty {
        section += "\n\n### 执行记录"
        for event in events {
          section += "\n- [\(event.status)] \(event.label)"
          if let detail = event.detail, !detail.isEmpty { section += " — \(detail)" }
        }
      }
      if message.incomplete == true { section += "\n\n（回复未完成）" }
      sections.append(section)
    }
    return sections.joined(separator: "\n\n") + "\n"
  }
  var updatedAt = Date()
}
enum SemanticRecordKind: String {
  case requirement
  case plan
}
struct ForgeRecord: Identifiable {
  let recordId: String
  let title: String
  let state: String
  let kind: SemanticRecordKind
  let depth: Int
  let requirementId: String?
  let parentPlanId: String?
  var taskStatus: String? = nil
  var priority: String? = nil
  var assignee: String? = nil
  var id: String { "\(kind.rawValue):\(recordId)" }
}
struct RequirementDependencyDetail: Identifiable {
  let requirementId: String
  let title: String
  let status: String?
  let revision: Int?
  let repoId: String?
  let missing: Bool
  var id: String { requirementId }
}
struct DependentRequirementDetail: Identifiable {
  let requirementId: String
  let title: String
  let status: String?
  let revision: Int?
  let repoId: String?
  let projectId: String?
  let priority: String?
  let assignee: String?
  let blocksDependent: Bool?
  var id: String { requirementId }
}
struct RequirementRecordDetail {
  let requirementId: String
  let revision: Int
  let title: String
  let outcomeStatement: String
  let state: String
  let acceptanceCriteria: [String]
  let progressSummary: String
  let remainingWork: [String]
  let acceptedEvidenceRefs: [String]
  let taskStatus: String?
  let priority: String?
  let assignee: String?
  let dependencyRequirementIds: [String]
  let dependencyRequirements: [RequirementDependencyDetail]
  let blockingDependencyIds: [String]
  let dependentRequirements: [DependentRequirementDetail]?
  let dependentRequirementsTruncated: Bool?
  let dependentRequirementCount: Int?
}

struct PlanRecordItem: Identifiable {
  let id: String
  let objective: String
}

enum NativeWorkspaceReadbackError: LocalizedError {
  case invalidAutopilotStatusScope

  var errorDescription: String? {
    switch self {
    case .invalidAutopilotStatusScope:
      return "Autopilot 执行状态与当前 Repository、Checkout 或 Requirement 不匹配，已拒绝显示。"
    }
  }
}

struct AutopilotStatusDetail {
  let authorized: Bool
  let providerReady: Bool
  let runtimeActive: Bool
  let requiresReapproval: Bool
  let requirementRevision: Int?
  let approvedRevision: Int?
  let runStatus: String?
  let runId: String?
  let pendingProcessId: String?
  let pendingCommandRequestId: String?
  let stopReason: String?
  let currentPlanId: String?
  let lastSummary: String?
  let evidenceRefs: [String]
  let updatedAt: String?
  let model: String?
  let promptTokens: Int
  let completionTokens: Int
  let totalTokens: Int
  let maxTotalTokens: Int?
  let turns: Int
  let maxTurns: Int?
  let toolCalls: Int
  let maxToolCalls: Int?
  let checkpointPlanIds: [String]

  var needsBudgetRenewal: Bool {
    runStatus == "paused"
      && ["max_total_tokens_reached", "max_turns_reached", "max_tool_calls_reached"].contains(
        stopReason ?? "")
  }

  var checkpointPlanId: String? {
    guard !requiresReapproval, runStatus == "paused", let stopReason,
      stopReason.hasPrefix("human_checkpoint:")
    else { return nil }
    let planId = String(stopReason.dropFirst("human_checkpoint:".count))
    return planId.isEmpty ? nil : planId
  }

  var hasPendingProcessRecovery: Bool {
    pendingProcessId != nil || pendingCommandRequestId != nil
  }

  var pendingProcessRecoverySummary: String? {
    guard hasPendingProcessRecovery else { return nil }
    if checkpointPlanId != nil {
      return "原命令结果尚未确认，当前检查点暂不可验收。"
    }
    if !authorized || requiresReapproval || needsBudgetRenewal {
      return "原命令结果尚未确认，暂不可重新批准或启动新的执行。"
    }
    if !providerReady {
      return "原命令结果尚未确认，模型服务恢复后才能继续核对；不会重放命令。"
    }
    if pendingProcessId != nil {
      return "恢复会先核对原 Process 并读取终态回执，不会重放命令。"
    }
    return "恢复会先按原始请求 ID 找回 Process 并核对结果，不会重放命令。"
  }

  // One status-derived decision shared by Zen and the traditional Planning view.
  // An unconsumed Process correlation must be reconciled under the original authorization;
  // never reauthorize or accept a checkpoint while its terminal receipt is still unknown.
  func nextExecutionOperation(outcomeUnknown: Bool = false) -> String? {
    guard !outcomeUnknown else { return nil }
    if hasPendingProcessRecovery {
      if runtimeActive { return "pause" }
      guard checkpointPlanId == nil,
        authorized, !requiresReapproval, !needsBudgetRenewal,
        providerReady
      else { return nil }
      return ["running", "paused", "blocked", "failed"].contains(runStatus ?? "") ? "resume" : nil
    }
    if !providerReady && (!authorized || requiresReapproval || needsBudgetRenewal) { return nil }
    if !authorized || requiresReapproval || needsBudgetRenewal { return "authorize" }
    if runtimeActive { return "pause" }
    if checkpointPlanId != nil { return "accept_checkpoint" }
    guard providerReady else { return nil }
    return ["running", "paused", "blocked", "failed"].contains(runStatus ?? "") ? "resume" : "start"
  }
}

struct PlanRecordDetail {
  let planId: String
  let revision: Int
  let requirementId: String?
  let parentPlanId: String?
  let requirementBasisRevision: Int?
  let sourceBasisRevision: String?
  let goal: String
  let items: [PlanRecordItem]
  let resolvedDecisions: [String]
  let nonGoals: [String]
}

enum SemanticRecordDetail {
  case requirement(RequirementRecordDetail)
  case plan(PlanRecordDetail)
}
enum ProjectScheduleAction: String {
  case pause, resume, trigger
}

struct ProjectScheduleDetail: Identifiable {
  let scheduleId: String
  let name: String
  let enabled: Bool
  let trigger: String
  let operation: String
  let updatedAt: String?
  let lastTriggeredAt: String?
  let nextEligibleAt: String?
  let pausedReason: String?
  var id: String { scheduleId }
}

struct ProjectPluginDetail: Identifiable {
  let pluginId: String
  let displayName: String
  let pluginVersion: String?
  let provider: String?
  let enabled: Bool
  let lifecycle: String
  let health: String
  let ready: Bool
  let capabilities: [String]
  let actionCount: Int
  var id: String { pluginId }
}

struct RuntimeStatusDetail {
  let running: Bool
  let ready: Bool
  let stale: Bool
  let label: String
  let detail: String
  let pid: Int?
  let releaseId: String?
  let endpoint: String?
  let observedAt: String?
  let reasonCount: Int
}

struct RuntimeProbeDetail: Identifiable {
  let id: String
  let label: String
  let ok: Bool
}

struct RuntimeDiagnosticsDetail {
  let ok: Bool
  let checkedAt: String?
  let passed: Int
  let failed: Int
  let probes: [RuntimeProbeDetail]
}

struct ConnectionComponentDetail {
  let ready: Bool
  let title: String
  let detail: String
}

struct PluginManagementItem: Identifiable {
  let pluginId: String
  let name: String
  let version: String
  let description: String
  let compatible: Bool
  let compatibilityReason: String?
  let installedVersion: String?
  let enabled: Bool?
  let authorizationCount: Int
  let authorizationExpiresAt: String?
  var id: String { pluginId }
}

struct AgentSkillExtensionItem: Identifiable, Equatable {
  let id: String
  let name: String
  let scope: String
  let source: String
  let filePath: String
  let description: String?
}

struct AgentCommandExtensionItem: Identifiable, Equatable {
  let id: String
  let name: String
  let scope: String
  let source: String
  let filePath: String
  let description: String?
  let argumentHint: String?
}

struct AgentProfileExtensionItem: Identifiable, Equatable {
  let id: String
  let name: String
  let description: String
  let scope: String
  let source: String
  let filePath: String
  let model: String?
}

struct AgentProfileConsultationContext: Equatable {
  let id: String
  let name: String
  let description: String
  let scope: String
  let source: String
  let instructions: String
  let model: String?
  let contentSha256: String
}

struct AgentInvokedCommandContext: Equatable {
  let id: String
  let name: String
  let scope: String
  let source: String
  let prompt: String
  let description: String?
  let argumentHint: String?
  let contentSha256: String
}

struct AgentHookExtensionItem: Identifiable, Equatable {
  let id: String
  let event: String
  let routeId: String
  let matcher: String?
  let scripts: [String]
  let presentScriptCount: Int
  let configured: Bool
  let source: String
}

struct AgentSelectedSkillContext: Equatable {
  let id: String
  let name: String
  let scope: String
  let source: String
  let instructions: String
  let contentSha256: String
}

struct AgentExecutorExtensionItem: Identifiable, Equatable {
  let id: String
  let name: String
  let found: Bool
  let ready: Bool
  let authenticationReadiness: String
  let version: String?
  let lastProbeAt: String?
}

struct AgentExtensionInventory: Equatable {
  let repoId: String
  let checkoutId: String?
  let skills: [AgentSkillExtensionItem]
  let projectSkillCount: Int
  let personalSkillCount: Int
  let agents: [AgentExecutorExtensionItem]
  let readyAgentCount: Int
  let agentStatus: String
  let snapshotUpdatedAt: String?
  let agentProfiles: [AgentProfileExtensionItem]
  let projectAgentProfileCount: Int
  let personalAgentProfileCount: Int
  let commands: [AgentCommandExtensionItem]
  let projectCommandCount: Int
  let personalCommandCount: Int
  let hooks: [AgentHookExtensionItem]
  let configuredHookRouteCount: Int
  let hookEventCount: Int
}

struct ToolSurfaceDetail: Equatable {
  let toolSurface: String
  let version: String
  let fingerprint: String?
  let capabilityCount: Int
  let exposedToolCount: Int
  let staleConnector: Bool
}

struct PluginAuthorizationItem: Identifiable, Equatable {
  let grantId: String
  let pluginId: String
  let capabilityId: String
  let targetKind: String
  let targetId: String
  let scopes: [String]
  let riskCeiling: String
  let expiresAt: String
  var id: String { grantId }
}

struct PluginAuthorizationSnapshot: Equatable {
  let pluginId: String
  let items: [PluginAuthorizationItem]
  let totalCount: Int
  let truncated: Bool
}

struct ConnectionSetupNextDetail {
  let status: String
  let id: String?
  let summary: String?
  let risk: String?
  let requiresUser: Bool
}

struct ControllerConnectionDetail {
  let configured: Bool
  let ready: Bool
  let controller: ConnectionComponentDetail
  let tunnel: ConnectionComponentDetail
  let repairAvailable: Bool
  let repairLabel: String
  let setup: ConnectionSetupNextDetail?
}
struct KnowledgeScopeDetail: Codable {
  let kind: String
  let id: String
}

struct KnowledgeProvenanceDetail: Codable {
  let sourceKind: String?
  let recordedAt: String?
}

struct KnowledgeMemoryDetail: Codable, Identifiable {
  let id: String
  let revision: Int
  let canonicalText: String
  let concepts: [String]
  let facets: [String]
  let confidence: Double
  let scope: KnowledgeScopeDetail
  let provenance: KnowledgeProvenanceDetail?
}

struct KnowledgeItemDetail: Codable {
  let memory: KnowledgeMemoryDetail
  let recentUsage: KnowledgeRecallUsageDetail?
}

struct KnowledgeAuditDetail: Codable {
  let readonly: Bool
  let advisoryOnly: Bool
  let scopes: [KnowledgeScopeDetail]
  let items: [KnowledgeItemDetail]
  let inspected: Int
  let truncated: Bool
  let gaps: [String]
}

struct KnowledgeRecallItemDetail: Codable {
  let memoryId: String
  let layer: String?
  let text: String
  let provenance: KnowledgeProvenanceDetail?
  let recentUsage: KnowledgeRecallUsageDetail?

  init(
    memoryId: String,
    layer: String? = nil,
    text: String,
    provenance: KnowledgeProvenanceDetail?,
    recentUsage: KnowledgeRecallUsageDetail?
  ) {
    self.memoryId = memoryId
    self.layer = layer
    self.text = text
    self.provenance = provenance
    self.recentUsage = recentUsage
  }
}

struct KnowledgeResolvedEntityDetail: Codable {
  let projectId: String
  let displayName: String?
  let repositoryId: String?
}

struct KnowledgeEntityResolutionDetail: Codable {
  let mode: String
  let ambiguous: Bool
  let resolved: KnowledgeResolvedEntityDetail?
}

struct KnowledgeRecallUsageDetail: Codable {
  let rejectedCount: Int
  let staleCount: Int
}

struct KnowledgeRepositoryGuidanceDetail: Codable {
  let path: String
  let content: String
  let truncated: Bool
}

struct KnowledgeRecallDetail: Codable {
  let advisoryOnly: Bool
  let scopePolicy: String?
  let entityResolution: KnowledgeEntityResolutionDetail?
  let items: [KnowledgeRecallItemDetail]
  let gaps: [String]
  let repositoryGuidance: [KnowledgeRepositoryGuidanceDetail]?

  init(
    advisoryOnly: Bool,
    items: [KnowledgeRecallItemDetail],
    gaps: [String],
    repositoryGuidance: [KnowledgeRepositoryGuidanceDetail]? = nil,
    scopePolicy: String? = nil,
    entityResolution: KnowledgeEntityResolutionDetail? = nil
  ) {
    self.advisoryOnly = advisoryOnly
    self.scopePolicy = scopePolicy
    self.entityResolution = entityResolution
    self.items = items
    self.gaps = gaps
    self.repositoryGuidance = repositoryGuidance
  }
}

struct ManagedApiCredentialDetail: Identifiable, Equatable {
  let credentialRef: String
  let label: String
  let endpoint: String
  let hasSecret: Bool
  let authorized: Bool
  let expiresAt: String?
  var id: String { credentialRef }
}

struct ApiProviderProfileDetail: Identifiable, Equatable {
  let id: String
  let providerId: String
  let label: String
  let endpoint: String
  let model: String
  let apiProtocol: String
  let credentialRef: String?
  let hasKey: Bool
  let endpointReady: Bool
}

struct LocalApiSettingsDetail {
  let schemaVersion: Int
  let defaultProvider: String
  let profiles: [ApiProviderProfileDetail]

  init(
    schemaVersion: Int = 2,
    defaultProvider: String,
    profiles: [ApiProviderProfileDetail]
  ) {
    self.schemaVersion = schemaVersion
    self.defaultProvider = defaultProvider
    self.profiles = profiles
  }

  // Test/backward-construction compatibility only. Persisted settings use
  // schema v2 profiles and never write the historical single-slot shape.
  init(
    provider: String,
    endpoint: String,
    model: String,
    apiProtocol: String,
    credentialRef: String? = nil,
    hasKey: Bool,
    endpointReady: Bool
  ) {
    let profile = ApiProviderProfileDetail(
      id: "legacy-api", providerId: "api:legacy-api", label: "Compatible API",
      endpoint: endpoint, model: model, apiProtocol: apiProtocol, credentialRef: credentialRef,
      hasKey: hasKey, endpointReady: endpointReady
    )
    self.init(
      defaultProvider: provider == "api" || provider == "codex" ? profile.providerId : provider,
      profiles: [profile]
    )
  }

  func profile(providerId: String) -> ApiProviderProfileDetail? {
    if providerId == "api" {
      if let selectedId = defaultProvider.split(separator: ":", maxSplits: 1).dropFirst().first {
        return profiles.first { $0.id == String(selectedId) }
      }
      return profiles.first
    }
    guard providerId.hasPrefix("api:") else { return nil }
    return profiles.first { $0.providerId == providerId }
  }
  var defaultApiProfile: ApiProviderProfileDetail? {
    profile(providerId: defaultProvider) ?? profiles.first
  }
  // Compatibility projections are read-only; no writer persists the old shape.
  var provider: String { defaultProvider.hasPrefix("api:") ? "api" : defaultProvider }
  var endpoint: String { defaultApiProfile?.endpoint ?? "https://api.openai.com/v1" }
  var model: String { defaultApiProfile?.model ?? "" }
  var apiProtocol: String { defaultApiProfile?.apiProtocol ?? "openai" }
  var credentialRef: String? { defaultApiProfile?.credentialRef }
  var hasKey: Bool { defaultApiProfile?.hasKey ?? false }
  var endpointReady: Bool { defaultApiProfile?.endpointReady ?? false }
}
struct RepositoryCheckoutContext {
  let checkoutId: String?
  let checkoutRoot: URL?
  let checkoutBranch: String?
}
enum ZenScreen: Equatable {
  case board, canvas
}

enum NativePage: String, CaseIterable, Identifiable {
  case agent = "会话"
  case requirement = "规划"
  case plan = "Plan"
  case
    schedule = "计划任务"
  case plugins = "项目插件"
  case knowledge = "记忆"
  case
    assets = "资源"
  case usage = "消耗统计"
  case settings = "设置"
  var id: String { rawValue }
  var accessibilityId: String {
    switch self {
    case .agent: return "nav.agent"
    case .usage: return "nav.usage"
    case .assets: return "nav.assets"
    case .requirement: return "nav.requirement"
    case .plan: return "nav.plan"
    case .schedule: return "nav.schedule"
    case .plugins: return "nav.plugins"
    case .knowledge: return "nav.knowledge"
    case .settings: return "nav.settings"
    }
  }
  var symbol: String {
    switch self {
    case .agent: return "bubble.left.and.bubble.right"
    case .usage: return "chart.bar.xaxis"
    case .assets: return "photo.on.rectangle.angled"
    case .requirement: return "point.3.connected.trianglepath.dotted"
    case .plan: return "list.bullet.rectangle"
    case .schedule: return "calendar.badge.clock"
    case .plugins: return "puzzlepiece.extension"
    case .knowledge: return "books.vertical"
    case .settings: return "gearshape"
    }
  }
  var recordIdKey: String {
    switch self {
    case .requirement: return "requirementId"
    case .plan: return "planId"
    default: return "id"
    }
  }
}

struct UserRequestDetail: Identifiable, Equatable {
  let requestId: String
  let kind: String
  let title: String
  let summary: String
  let actionRequired: String
  let status: String
  let targetRepoId: String?
  let targetScopeKind: String?
  let updatedAt: String?
  var id: String { requestId }
}

struct NativeNavigationEntry: Equatable {
  let page: NativePage
  let threadId: String?
  let recordId: String?
  let projectId: String?
  let repoId: String?
  let checkoutId: String?
  let zenMode: Bool
  let zenScreen: ZenScreen
  let focusedRequirementId: String?

  init(
    page: NativePage, threadId: String?, recordId: String?, projectId: String? = nil,
    repoId: String? = nil, checkoutId: String? = nil, zenMode: Bool = false,
    zenScreen: ZenScreen = .board, focusedRequirementId: String? = nil
  ) {
    self.page = page
    self.threadId = threadId
    self.recordId = recordId
    self.projectId = projectId
    self.repoId = repoId
    self.checkoutId = checkoutId
    self.zenMode = zenMode
    self.zenScreen = zenScreen
    self.focusedRequirementId = focusedRequirementId
  }
}

struct NativeProjectDetailReturnContext: Equatable {
  let projectId: String
  let repositoryId: String?
  let requirementId: String
  let sourceEntry: NativeNavigationEntry
}

struct ConversationScrollRequest: Equatable {
  let revision: Int
  let threadId: String
  let messageId: String?
}

struct AutopilotOutcomeContext: Hashable {
  let projectId: String?
  let repoId: String
  let checkoutId: String
  let requirementId: String
}

func resolveLocalContextFileURL(rootPath: String?, relativePath: String) -> URL? {
  guard let rootPath, !rootPath.isEmpty,
    !relativePath.isEmpty, !relativePath.hasPrefix("/")
  else { return nil }
  let root = URL(fileURLWithPath: rootPath, isDirectory: true)
    .resolvingSymlinksInPath().standardizedFileURL
  var rootIsDirectory: ObjCBool = false
  guard FileManager.default.fileExists(atPath: root.path, isDirectory: &rootIsDirectory),
    rootIsDirectory.boolValue
  else { return nil }
  let candidate = root.appendingPathComponent(relativePath)
    .resolvingSymlinksInPath().standardizedFileURL
  let rootPrefix = root.path.hasSuffix("/") ? root.path : root.path + "/"
  guard candidate.path.hasPrefix(rootPrefix) else { return nil }
  var isDirectory: ObjCBool = false
  guard FileManager.default.fileExists(atPath: candidate.path, isDirectory: &isDirectory),
    !isDirectory.boolValue
  else { return nil }
  return candidate
}

struct CodexChatgptStatus: Equatable {
  let installed: Bool
  let signedIn: Bool
  let accountType: String?
  let email: String?
  let planType: String?
  let executable: String?
}
