import Combine
import Foundation

@MainActor
final class AgentStreamState: ObservableObject {
  @Published var liveActivity: AgentLiveActivity?
  // Transient model deltas. Only a finished turn becomes canonical thread history.
  @Published var streamedAnswer = ""
  @Published var streamedReasoning = ""

  func reset() {
    streamedAnswer = ""
    streamedReasoning = ""
    liveActivity = nil
  }

  func clearTransientText() {
    streamedAnswer = ""
    streamedReasoning = ""
  }
}

struct BotQuotedDecision: Equatable, Sendable {
  let id: String
  let title: String
  let projectName: String?
  let summary: String?
  let requirementId: String?
  let requestId: String?
  var isMessageReply: Bool = false

  var formattedPromptPrefix: String {
    if isMessageReply {
      var lines = [L10n.t("bot.message.quotePrefix", title)]
      if let summary = summary?.trimmingCharacters(in: .whitespacesAndNewlines), !summary.isEmpty {
        lines.append("> \(summary.prefix(180))")
      }
      return lines.joined(separator: "\n") + "\n\n"
    }
    var meta: [String] = []
    if let projectName, !projectName.isEmpty {
      meta.append(projectName)
    }
    if let requirementId, !requirementId.isEmpty {
      meta.append("Requirement: \(requirementId)")
    }
    if let requestId, !requestId.isEmpty {
      meta.append("Request: \(requestId)")
    }
    let metaSuffix = meta.isEmpty ? "" : L10n.t("bot.decision.quoteMetaWrap", meta.joined(separator: " · "))
    var lines = [L10n.t("bot.decision.quotePrefix", title, metaSuffix)]
    if let summary = summary?.trimmingCharacters(in: .whitespacesAndNewlines), !summary.isEmpty {
      lines.append("> \(summary.prefix(180))")
    }
    return lines.joined(separator: "\n") + "\n\n"
  }
}

@MainActor
final class ForgeComposerState: ObservableObject {
  @Published var text = ""
  @Published var quotedDecision: BotQuotedDecision? = nil
  @Published private(set) var focusRequestToken: Int = 0

  func requestFocus() {
    focusRequestToken &+= 1
  }

  func quoteDecision(_ decision: BotQuotedDecision) {
    quotedDecision = decision
    requestFocus()
  }

  func clearQuotedDecision() {
    quotedDecision = nil
  }
}
