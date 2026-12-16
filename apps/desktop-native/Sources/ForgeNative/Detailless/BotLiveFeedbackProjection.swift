import Foundation

/// Pure projection for Bot default live work feedback (#649 C03/C04 P0).
/// Keeps Bot default free of raw tool names, tool counts, arguments, logs, or fake percentages,
/// while preserving honest stage/admission/waiting states and strict message-level attribution.
enum BotLiveFeedbackProjection {
  private static let capabilityStageTitles: [String: String] = [
    "requirement_get": "读取任务要求",
    "read_requirement_detail": "读取任务要求",
    "create_requirement": "登记任务要求",
    "revise_requirement": "更新任务要求",
    "ios.xcode_test": "运行 iOS 测试",
    "ios.xcode_build": "构建 iOS 应用",
    "forge_ext_save_component": "保存私有组件",
    "forge_ext_catalog": "读取组件目录",
    "forge_task_list": "读取任务清单",
    "forge_task_admit": "登记任务要求",
    "forge_task_revise": "更新任务要求",
    "read_repository_file": "读取项目文件",
    "repository_git_status": "检查代码状态",
    "repository_git_diff": "查看代码改动",
    "git_diff_paths": "查看代码改动",
    "execute_command": "执行项目命令",
    "run_command": "执行项目命令",
    "repository_safe_patch_apply": "更新项目文件",
    "apply_patch": "更新项目文件",
    "repository_git_commit": "提交代码改动",
    "git_commit_paths": "提交代码改动",
    "rh_status": "核对运行状态",
    "rh_context": "读取项目上下文",
    "rh_project": "更新任务记录",
    "forge_project": "读取项目上下文",
    "forge_context": "发现可用能力",
    "forge_status": "核对运行状态",
    "forge_capability_execute": "执行托管能力",
    "mcp_doctor": "核对服务连接",
    "process_get": "核对执行回执",
    "process_wait": "等待执行结果",
    "plugin_action_execute": "调用外部插件",
    "computer": "操作桌面应用",
  ]

  /// Returns a user-facing Chinese stage title for a capability/tool label,
  /// never exposing raw identifiers like `snake_case` or `dot.names` in Bot default view.
  static func userFacingStageTitle(for rawLabel: String) -> String {
    let trimmed = rawLabel.trimmingCharacters(in: .whitespacesAndNewlines)
    if let mapped = capabilityStageTitles[trimmed] {
      return mapped
    }
    let mappedFromModel = AgentLiveActivityEvent.displayTitle(for: trimmed)
    if mappedFromModel != trimmed {
      return mappedFromModel
    }
    // Honest generic fallback when capability is unknown or raw identifier.
    if trimmed.isEmpty
      || trimmed.contains("_")
      || trimmed.contains(".")
      || trimmed.contains(":")
      || trimmed.allSatisfy({ $0.isASCII })
    {
      return "执行外部操作"
    }
    return trimmed
  }

  /// Strict attribution: historical messages without their own `requirementId`
  /// must never borrow the thread-level `requirementId`.
  static func attributedActivityId(for message: ChatMessage) -> String? {
    guard let reqId = message.requirementId?.trimmingCharacters(in: .whitespacesAndNewlines),
      !reqId.isEmpty
    else {
      return nil
    }
    return reqId
  }

  /// Live single-line feedback for Bot default during an active turn (`busy == true`).
  /// Distinguishes admission receipts from unconfirmed model connection/waiting states.
  static func liveStatusLine(
    busy: Bool,
    liveActivity: AgentLiveActivity?,
    admissionReceipt: BotRequirementAdmissionReceipt?,
    hasPendingDecision: Bool,
    hasStreamedAnswer: Bool
  ) -> String? {
    guard busy else { return nil }
    if hasPendingDecision {
      return "需要你确认"
    }
    if let latestTool = liveActivity?.events?.last(where: { $0.phase == "tool" }) {
      let stage = userFacingStageTitle(for: latestTool.label)
      if latestTool.status == "running" || latestTool.status == "output" {
        return "正在\(stage)"
      }
      if latestTool.status == "failed" {
        return "\(stage)未完成，正在处理"
      }
      return "已完成\(stage)"
    }
    if let receipt = admissionReceipt {
      switch receipt.outcome {
      case .created: return "已接单，准备执行"
      case .reused: return "已关联原任务，继续推进"
      case .revised: return "已更新任务要求"
      }
    }
    if hasStreamedAnswer || liveActivity?.phase == "responding" {
      return "正在生成回复"
    }
    switch liveActivity?.phase {
    case "starting":
      return "正在连接模型"
    case "waiting":
      return "等待模型响应"
    case "thinking", "model":
      return "正在整理方案"
    case "tool":
      return "正在执行操作"
    default:
      return "正在等待模型"
    }
  }

  /// Concise non-tool-log completion summary for Bot default when no matched Activity item exists.
  static func completedSummaryLine(for message: ChatMessage) -> String? {
    guard let events = message.activityEvents, !events.isEmpty else { return nil }
    if message.incomplete == true {
      if let last = events.last(where: { $0.phase == "tool" }) {
        return "已中断（最近阶段：\(userFacingStageTitle(for: last.label))）"
      }
      return "已中断，未完成"
    }
    if let lastTool = events.last(where: { $0.phase == "tool" }) {
      let stage = userFacingStageTitle(for: lastTool.label)
      return lastTool.status == "failed" ? "\(stage)未成功" : "已完成\(stage)"
    }
    return nil
  }

  /// Calm, non-anxious route disclosure shown in Bot message footer only when automatic failover fired.
  static func failoverBadgeLine(for message: ChatMessage) -> String? {
    if let note = message.failoverNote?.trimmingCharacters(in: .whitespacesAndNewlines),
      !note.isEmpty
    {
      return note
    }
    guard message.failoverFromProvider != nil else { return nil }
    let actual = message.modelUsed ?? message.providerUsed ?? "备用线路"
    return "已自动切至 \(actual)"
  }

  private static let inlineCodeRegex = try? NSRegularExpression(
    pattern: #"`([a-zA-Z0-9._-]{2,64})`"#
  )

  /// Extracts component IDs that were saved/updated during this assistant turn so Bot chat
  /// can surface an inline preview/verification bar without exposing raw tool logs.
  static func updatedComponentIds(for message: ChatMessage) -> [String] {
    let events = message.activityEvents ?? []
    let savedByTool = events.contains {
      $0.phase == "tool" && $0.label.contains("ext_save_component") && $0.status == "completed"
    }
    guard savedByTool, let regex = inlineCodeRegex else { return [] }
    let ns = message.text as NSString
    let matches = regex.matches(in: message.text, range: NSRange(location: 0, length: ns.length))
    var seen = Set<String>()
    var ids: [String] = []
    for match in matches {
      let token = ns.substring(with: match.range(at: 1))
      if !seen.contains(token) {
        seen.insert(token)
        ids.append(token)
      }
    }
    return ids
  }
}
