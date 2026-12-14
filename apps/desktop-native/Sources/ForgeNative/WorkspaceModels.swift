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
  var canonicalTaskBinding: Bool? = nil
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
