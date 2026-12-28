import Foundation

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
  var requirementId: String? = nil
  var clientTurnId: String? = nil
  var effectOutcomeUnknown: Bool? = nil
  var clientModeUsed: String? = nil
  var routingModeUsed: String? = nil
  var failoverFromProvider: String? = nil
  var failoverNote: String? = nil
  var checkpoint: TurnCheckpointSnapshot? = nil
  var createdAt = Date()
}

struct ChatThread: Codable, Identifiable {
  var id = UUID().uuidString
  var title = L10n.t("chat.model.newSession")
  var botId: String? = nil
  var repoId: String?
  var checkoutId: String?
  var projectId: String? = nil
  // Optional durable planning context. Project/checkout remains sufficient for ordinary Agent use.
  var requirementId: String? = nil
  var planId: String? = nil
  // Set only after the exact canonical task scope has been resolved.
  var canonicalTaskBinding: Bool? = nil
  // Local recovery evidence, never a controller Run or permission grant.
  var pendingClientTurn: PendingClientTurn? = nil
  // Process IDs explicitly acknowledged by the user as detached/lost after restart.
  var dismissedProcessIds: [String]? = nil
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
        message.role == "user" ? L10n.t("chat.model.user") : message.role == "assistant" ? "Agent" : message.role
      var section = "## \(speaker)\n\n\(message.text)"
      let files = (message.contextPaths ?? []) + (message.attachmentPaths ?? [])
      let names =
        (message.attachmentNames ?? []) + files.map { URL(fileURLWithPath: $0).lastPathComponent }
      if !names.isEmpty {
        section += L10n.t("chat.model.attachmentsPrefix") + names.joined(separator: "、")
      }
      if let events = message.activityEvents, !events.isEmpty {
        section += L10n.t("chat.model.executionLogHeader")
        for event in events {
          section += "\n- [\(event.status)] \(event.label)"
          if let detail = event.detail, !detail.isEmpty { section += " — \(detail)" }
        }
      }
      if message.incomplete == true { section += L10n.t("chat.model.incompleteReplySuffix") }
      sections.append(section)
    }
    return sections.joined(separator: "\n\n") + "\n"
  }
  var updatedAt = Date()
  var isPinned: Bool? = nil
  var isArchived: Bool? = nil
  var cachedMessageCount: Int? = nil
  var cachedLastMessagePreview: String? = nil
  var displayMessageCount: Int {
    messages.isEmpty ? (cachedMessageCount ?? 0) : messages.count
  }
  var hasMessages: Bool {
    displayMessageCount > 0
  }

  /// Derives a clean sidebar display title so legacy or slash-only threads with messages
  /// do not render as duplicate generic New Chat / New Session rows.
  var sidebarDisplayTitle: String {
    let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
    let defaultLocalized = L10n.t("nav.newChat")
    let genericDefaults: Set<String> = [
      "", "new chat", "new thread", "new session", "untitled",
      defaultLocalized.lowercased(),
      L10n.t("chat.model.newSession").lowercased(),
      L10n.t("nav.newChat", language: .zhHans).lowercased(),
      L10n.t("chat.model.newSession", language: .zhHans).lowercased(),
      L10n.t("nav.newChat", language: .en).lowercased(),
      L10n.t("chat.model.newSession", language: .en).lowercased(),
    ]
    if !genericDefaults.contains(trimmed.lowercased()) {
      return trimmed
    }
    let fallbackRaw =
      messages.first(where: { $0.role == "user" && !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty })?.text
      ?? cachedLastMessagePreview
      ?? messages.first(where: { !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty })?.text
      ?? ""
    let cleaned = fallbackRaw
      .replacingOccurrences(of: "**", with: "")
      .replacingOccurrences(of: "__", with: "")
      .replacingOccurrences(of: "`", with: "")
      .replacingOccurrences(of: "\n", with: " ")
      .replacingOccurrences(of: "\r", with: " ")
      .split(whereSeparator: { $0.isWhitespace })
      .joined(separator: " ")
      .trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "#")))
    let collapsed = cleaned.trimmingCharacters(in: .whitespacesAndNewlines)
    if collapsed.isEmpty {
      return defaultLocalized
    }
    if collapsed.count <= 36 {
      return collapsed
    }
    return String(collapsed.prefix(35)) + "…"
  }
}
