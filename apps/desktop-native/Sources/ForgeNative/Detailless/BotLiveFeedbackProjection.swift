import Foundation

/// Pure projection for Bot default live work feedback (#649 C03/C04 P0).
/// Keeps Bot default free of raw tool names, tool counts, arguments, logs, or fake percentages,
/// while preserving honest stage/admission/waiting states and strict message-level attribution.
enum BotLiveFeedbackProjection {
  private static let capabilityStageTitles: [String: String] = [
    "requirement_get": L10n.t("feedback.live.readTaskRequirements"),
    "read_requirement_detail": L10n.t("feedback.live.readTaskRequirements"),
    "create_requirement": L10n.t("feedback.live.registerTaskRequirements"),
    "revise_requirement": L10n.t("feedback.live.updateTaskRequirements"),
    "ios.xcode_test": L10n.t("feedback.live.runIosTests"),
    "ios.xcode_build": L10n.t("feedback.live.buildIosApp"),
    "forge_ext_save_component": L10n.t("feedback.live.savePrivateComponent"),
    "forge_ext_catalog": L10n.t("feedback.live.readComponentCatalog"),
    "forge_task_list": L10n.t("feedback.live.readTaskList"),
    "forge_task_admit": L10n.t("feedback.live.registerTaskRequirements"),
    "forge_task_revise": L10n.t("feedback.live.updateTaskRequirements"),
    "read_repository_file": L10n.t("feedback.live.readProjectFiles"),
    "repository_git_status": L10n.t("feedback.live.checkCodeStatus"),
    "repository_git_diff": L10n.t("feedback.live.inspectCodeChanges"),
    "git_diff_paths": L10n.t("feedback.live.inspectCodeChanges"),
    "execute_command": L10n.t("feedback.live.runProjectCommand"),
    "run_command": L10n.t("feedback.live.runProjectCommand"),
    "repository_safe_patch_apply": L10n.t("feedback.live.updateProjectFiles"),
    "apply_patch": L10n.t("feedback.live.updateProjectFiles"),
    "repository_git_commit": L10n.t("feedback.live.commitCodeChanges"),
    "git_commit_paths": L10n.t("feedback.live.commitCodeChanges"),
    "rh_status": L10n.t("feedback.live.verifyRuntimeStatus"),
    "rh_context": L10n.t("feedback.live.readProjectContext"),
    "rh_project": L10n.t("feedback.live.updateTaskRecord"),
    "forge_project": L10n.t("feedback.live.readProjectContext"),
    "forge_context": L10n.t("feedback.live.discoverCapabilities"),
    "forge_status": L10n.t("feedback.live.verifyRuntimeStatus"),
    "forge_capability_execute": L10n.t("feedback.live.runManagedCapability"),
    "mcp_doctor": L10n.t("feedback.live.verifyServiceConnection"),
    "process_get": L10n.t("feedback.live.verifyExecutionReceipt"),
    "process_wait": L10n.t("feedback.live.awaitingExecutionResult"),
    "plugin_action_execute": L10n.t("feedback.live.invokeExternalPlugin"),
    "computer": L10n.t("feedback.live.operateDesktopApp"),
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
      return L10n.t("feedback.live.runExternalAction")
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
      return L10n.t("task.decision.bannerTitle")
    }
    if let latestTool = liveActivity?.events?.last(where: { $0.phase == "tool" }) {
      let stage = userFacingStageTitle(for: latestTool.label)
      if latestTool.status == "running" || latestTool.status == "output" {
        return L10n.t("feedback.live.inProgressAction", "\(stage)")
      }
      if latestTool.status == "failed" {
        return L10n.t("feedback.live.incompleteProcessing", "\(stage)")
      }
      return L10n.t("feedback.live.completedAction", "\(stage)")
    }
    if let receipt = admissionReceipt {
      switch receipt.outcome {
      case .created: return L10n.t("feedback.live.acceptedPreparing")
      case .reused: return L10n.t("feedback.live.linkedOriginalTask")
      case .revised: return L10n.t("feedback.live.updatedRequirements")
      }
    }
    if hasStreamedAnswer || liveActivity?.phase == "responding" {
      return L10n.t("feedback.live.generatingReply")
    }
    switch liveActivity?.phase {
    case "starting":
      return L10n.t("feedback.live.connectingToModel")
    case "waiting":
      return L10n.t("feedback.live.awaitingModelResponse")
    case "thinking", "model":
      return L10n.t("feedback.live.organizingPlan")
    case "tool":
      return L10n.t("feedback.live.runningAction")
    default:
      return L10n.t("feedback.live.waitingForModel")
    }
  }

  /// Concise non-tool-log completion summary for Bot default when no matched Activity item exists.
  static func completedSummaryLine(for message: ChatMessage) -> String? {
    guard let events = message.activityEvents, !events.isEmpty else { return nil }
    if message.incomplete == true {
      if let last = events.last(where: { $0.phase == "tool" }) {
        return L10n.t("feedback.live.interruptedLastStage", "\(userFacingStageTitle(for: last.label))")
      }
      return L10n.t("feedback.live.interruptedIncomplete")
    }
    if let lastTool = events.last(where: { $0.phase == "tool" }) {
      let stage = userFacingStageTitle(for: lastTool.label)
      return lastTool.status == "failed" ? L10n.t("feedback.live.failed", "\(stage)") : L10n.t("feedback.live.completedAction", "\(stage)")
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
    let actual = message.modelUsed ?? message.providerUsed ?? L10n.t("feedback.live.fallbackRoute")
    return L10n.t("feedback.live.autoSwitchedTo", "\(actual)")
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

  // MARK: - Natural-Language Activity Projection (Closed-Loop Activity Panel)

  enum ConversationActivityState: Equatable {
    case running
    case completed
    case needsReview
  }

  struct ConversationActivityEntry: Identifiable, Equatable {
    let id: String
    let messageId: String?
    let title: String
    let summary: String
    let state: ConversationActivityState
    let followUpPrompt: String
  }

  /// Deduplicates raw tool events into at most 3 concise human-readable activity titles.
  /// Never returns raw tool identifiers, CLI command strings, or repetitive step sequences.
  static func naturalLanguageHighlights(
    from events: [AgentLiveActivityEvent]?,
    limit: Int = 3
  ) -> [String] {
    guard let events, !events.isEmpty else { return [] }
    var seen = Set<String>()
    var highlights: [String] = []
    for event in events where event.phase == "tool" {
      let stage = userFacingStageTitle(for: event.label)
      guard !stage.isEmpty, !seen.contains(stage) else { continue }
      seen.insert(stage)
      highlights.append(stage)
      if highlights.count >= limit { break }
    }
    return highlights
  }

  /// Single natural-language sentence summarizing recent tool work without exposing command logs.
  static func naturalLanguageSummaryLine(
    from events: [AgentLiveActivityEvent]?,
    isRunning: Bool
  ) -> String? {
    let highlights = naturalLanguageHighlights(from: events)
    guard !highlights.isEmpty else { return nil }
    let joined = highlights.joined(separator: L10n.t("activityCorner.listSeparator"))
    return isRunning
      ? L10n.t("activityCorner.runningStepsSummary", joined)
      : L10n.t("activityCorner.completedStepsSummary", joined)
  }

  /// Builds closed-loop natural-language activity entries for the active conversation:
  /// live running turn (if any) plus the most recent completed/interrupted turns paired
  /// with their originating user request and target assistant message ID.
  static func conversationActivities(
    thread: ChatThread?,
    liveActivity: AgentLiveActivity?,
    isBusy: Bool,
    maxCompleted: Int = 4
  ) -> [ConversationActivityEntry] {
    var entries: [ConversationActivityEntry] = []
    let messages = thread?.messages ?? []

    if isBusy {
      let latestUserText = messages.last(where: { $0.role == "user" })?.text ?? ""
      let title = condensedTopic(from: latestUserText) ?? L10n.t("activityCorner.currentChatExecution")
      let statusSummary =
        naturalLanguageSummaryLine(from: liveActivity?.events, isRunning: true)
        ?? liveStatusLine(
          busy: true,
          liveActivity: liveActivity,
          admissionReceipt: nil,
          hasPendingDecision: false,
          hasStreamedAnswer: false
        )
        ?? L10n.t("activity.currentChatRunning")
      entries.append(
        ConversationActivityEntry(
          id: "live-\(thread?.id ?? "active")",
          messageId: messages.last?.id,
          title: title,
          summary: statusSummary,
          state: .running,
          followUpPrompt: L10n.t("activityCorner.followUpPrompt", title)
        )
      )
    }

    var completed: [ConversationActivityEntry] = []
    for index in stride(from: messages.count - 1, through: 0, by: -1) {
      let message = messages[index]
      guard message.role == "assistant" else { continue }
      let pairedUserText =
        messages[..<index].last(where: { $0.role == "user" })?.text ?? ""
      let title =
        condensedTopic(from: pairedUserText)
        ?? condensedTopic(from: message.text)
        ?? L10n.t("activityCorner.currentChatExecution")
      let state: ConversationActivityState =
        message.incomplete == true ? .needsReview : .completed
      let summary: String = {
        if message.incomplete == true {
          return completedSummaryLine(for: message) ?? L10n.t("feedback.live.interruptedIncomplete")
        }
        if let toolSummary = naturalLanguageSummaryLine(from: message.activityEvents, isRunning: false) {
          return toolSummary
        }
        if let excerpt = condensedReplyExcerpt(from: message.text) {
          return excerpt
        }
        return L10n.t("activityCorner.repliedSummary")
      }()
      completed.append(
        ConversationActivityEntry(
          id: "msg-\(message.id)",
          messageId: message.id,
          title: title,
          summary: summary,
          state: state,
          followUpPrompt: L10n.t("activityCorner.followUpPrompt", title)
        )
      )
      if completed.count >= maxCompleted { break }
    }
    entries.append(contentsOf: completed)
    return entries
  }

  private static func condensedTopic(from rawText: String, maxLength: Int = 44) -> String? {
    let firstLine = rawText
      .split(whereSeparator: \.isNewline)
      .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
      .first { !$0.isEmpty }
    guard let firstLine, !firstLine.isEmpty else { return nil }
    if firstLine.count <= maxLength { return firstLine }
    return String(firstLine.prefix(maxLength - 1)) + "…"
  }

  private static func condensedReplyExcerpt(from rawText: String, maxLength: Int = 72) -> String? {
    let cleaned = rawText
      .split(whereSeparator: \.isNewline)
      .map { line in
        line.trimmingCharacters(in: .whitespacesAndNewlines)
          .replacingOccurrences(of: "**", with: "")
          .replacingOccurrences(of: "`", with: "")
      }
      .first { !$0.isEmpty && !$0.hasPrefix("```") && !$0.hasPrefix("#") }
    guard let cleaned, !cleaned.isEmpty else { return nil }
    if cleaned.count <= maxLength { return cleaned }
    return String(cleaned.prefix(maxLength - 1)) + "…"
  }
}
