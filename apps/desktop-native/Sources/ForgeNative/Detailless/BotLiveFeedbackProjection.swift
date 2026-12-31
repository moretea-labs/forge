import Foundation

/// Pure projection for Bot default live work feedback (#649 C03/C04 P0).
/// Keeps Bot default free of raw tool names, tool counts, arguments, logs, or fake percentages,
/// while preserving honest stage/admission/waiting states and strict message-level attribution.
enum BotLiveFeedbackProjection {
  private static let nonBlockingAdvisoryTools: Set<String> = [
    "record_learning",
    "recall_knowledge",
    "memory_feedback",
    "record_user_knowledge",
    "record_knowledge_feedback",
  ]

  /// Dynamically resolves a localized user-facing stage title for a capability/tool label,
  /// never freezing launch-time language or exposing raw identifiers in Bot default view.
  static func userFacingStageTitle(for rawLabel: String) -> String {
    let trimmed = rawLabel.trimmingCharacters(in: .whitespacesAndNewlines)
    if let localized = localizedStageTitle(for: trimmed) {
      return localized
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

  private static func localizedStageTitle(for label: String) -> String? {
    switch label {
    case "requirement_get", "read_requirement_detail":
      return L10n.t("feedback.live.readTaskRequirements")
    case "create_requirement", "forge_task_admit":
      return L10n.t("feedback.live.registerTaskRequirements")
    case "revise_requirement", "forge_task_revise":
      return L10n.t("feedback.live.updateTaskRequirements")
    case "ios.xcode_test":
      return L10n.t("feedback.live.runIosTests")
    case "ios.xcode_build":
      return L10n.t("feedback.live.buildIosApp")
    case "forge_ext_save_component":
      return L10n.t("feedback.live.savePrivateComponent")
    case "forge_ext_catalog":
      return L10n.t("feedback.live.readComponentCatalog")
    case "forge_extensions":
      return L10n.t("feedback.live.manageExtensions")
    case "forge_task_list":
      return L10n.t("feedback.live.readTaskList")
    case "read_repository_file", "read_file":
      return L10n.t("feedback.live.readProjectFiles")
    case "search_code":
      return L10n.t("feedback.live.searchCode")
    case "repository_git_status", "git_status":
      return L10n.t("feedback.live.checkCodeStatus")
    case "repository_git_diff", "git_diff_paths":
      return L10n.t("feedback.live.inspectCodeChanges")
    case "execute_command", "run_command":
      return L10n.t("feedback.live.runProjectCommand")
    case "repository_safe_patch_apply", "apply_patch":
      return L10n.t("feedback.live.updateProjectFiles")
    case "repository_git_commit", "git_commit_paths":
      return L10n.t("feedback.live.commitCodeChanges")
    case "rh_status", "forge_status":
      return L10n.t("feedback.live.verifyRuntimeStatus")
    case "rh_context", "forge_project":
      return L10n.t("feedback.live.readProjectContext")
    case "rh_project":
      return L10n.t("feedback.live.updateTaskRecord")
    case "forge_context":
      return L10n.t("feedback.live.discoverCapabilities")
    case "forge_capability_execute":
      return L10n.t("feedback.live.runManagedCapability")
    case "mcp_doctor":
      return L10n.t("feedback.live.verifyServiceConnection")
    case "process_get":
      return L10n.t("feedback.live.verifyExecutionReceipt")
    case "process_wait":
      return L10n.t("feedback.live.awaitingExecutionResult")
    case "plugin_action_execute":
      return L10n.t("feedback.live.invokeExternalPlugin")
    case "computer":
      return L10n.t("feedback.live.operateDesktopApp")
    case "record_learning", "record_user_knowledge":
      return L10n.t("feedback.live.recordLearning")
    case "recall_knowledge":
      return L10n.t("feedback.live.recallKnowledge")
    case "memory_feedback", "record_knowledge_feedback":
      return L10n.t("feedback.live.updateMemoryFeedback")
    case "autopilot_status":
      return L10n.t("feedback.live.checkAutopilotStatus")
    case "autopilot_control":
      return L10n.t("feedback.live.controlAutopilot")
    default:
      return nil
    }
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
  /// Ignores non-blocking advisory tool failures (e.g. background memory recording) when the reply completed normally.
  static func completedSummaryLine(for message: ChatMessage) -> String? {
    guard let events = message.activityEvents, !events.isEmpty else { return nil }
    if message.incomplete == true {
      if let last = events.last(where: { $0.phase == "tool" }) {
        return L10n.t("feedback.live.interruptedLastStage", "\(userFacingStageTitle(for: last.label))")
      }
      return L10n.t("feedback.live.interruptedIncomplete")
    }
    let toolEvents = events.filter { $0.phase == "tool" }
    guard !toolEvents.isEmpty else { return nil }
    let primaryTool = toolEvents.last { event in
      !(event.status == "failed" && nonBlockingAdvisoryTools.contains(event.label))
    } ?? toolEvents.last
    guard let lastTool = primaryTool else { return nil }
    let stage = userFacingStageTitle(for: lastTool.label)
    if lastTool.status == "failed" && !nonBlockingAdvisoryTools.contains(lastTool.label) {
      return L10n.t("feedback.live.failed", "\(stage)")
    }
    return L10n.t("feedback.live.completedAction", "\(stage)")
  }

  static func completedSummaryIsWarning(for message: ChatMessage) -> Bool {
    if message.incomplete == true { return true }
    guard let events = message.activityEvents else { return false }
    let toolEvents = events.filter { $0.phase == "tool" }
    guard let lastPrimary = toolEvents.last(where: { event in
      !(event.status == "failed" && nonBlockingAdvisoryTools.contains(event.label))
    }) else {
      return false
    }
    return lastPrimary.status == "failed" && !nonBlockingAdvisoryTools.contains(lastPrimary.label)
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

  enum LiveExecutionStepStatus: Equatable, Sendable {
    case running
    case completed
    case failed
  }

  struct LiveExecutionStep: Identifiable, Equatable, Sendable {
    let id: String
    let title: String
    let status: LiveExecutionStepStatus
  }

  /// Projects raw live tool events into a compact, deduplicated human-readable step trail
  /// for progressive feedback in `BotStreamingRowView` (zero raw tool IDs or log spam).
  static func liveExecutionSteps(
    from events: [AgentLiveActivityEvent]?,
    limit: Int = 5
  ) -> [LiveExecutionStep] {
    guard let events, !events.isEmpty, limit > 0 else { return [] }
    var orderedTitles: [String] = []
    var statusByTitle: [String: LiveExecutionStepStatus] = [:]
    for event in events where event.phase == "tool" {
      if event.status == "failed" && nonBlockingAdvisoryTools.contains(event.label) {
        continue
      }
      let title = userFacingStageTitle(for: event.label)
      guard !title.isEmpty else { continue }
      let mappedStatus: LiveExecutionStepStatus = {
        switch event.status {
        case "running", "output": return .running
        case "failed": return .failed
        default: return .completed
        }
      }()
      if statusByTitle[title] == nil {
        orderedTitles.append(title)
      }
      statusByTitle[title] = mappedStatus
    }
    let tailTitles = orderedTitles.suffix(limit)
    return tailTitles.map { title in
      LiveExecutionStep(
        id: title,
        title: title,
        status: statusByTitle[title] ?? .completed
      )
    }
  }

  /// Returns a compact single-line preview of live reasoning text for collapsed thinking disclosure.
  static func condensedReasoningPreview(from rawReasoning: String, maxChars: Int = 140) -> String? {
    let lines = rawReasoning
      .split(whereSeparator: \.isNewline)
      .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { !$0.isEmpty }
    guard let latest = lines.last, !latest.isEmpty else { return nil }
    let flattened = latest
      .replacingOccurrences(of: "**", with: "")
      .replacingOccurrences(of: "`", with: "")
    guard !flattened.isEmpty else { return nil }
    if flattened.count <= maxChars { return flattened }
    return String(flattened.prefix(max(1, maxChars - 1))) + "…"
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
