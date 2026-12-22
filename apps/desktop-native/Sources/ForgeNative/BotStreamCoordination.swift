import Foundation

/// Return anchor captured when transitioning from Bot conversation mode into Agent workbench
/// so the user can always jump back to the exact Bot, thread, and message in one click.
struct BotReturnAnchor: Equatable, Sendable {
  let botId: String
  let botName: String
  let threadId: String?
  let messageId: String?
  let sourceLabel: String?
}

/// Origin surface of a resolved human-in-the-loop decision, enabling bidirectional
/// state sync receipts inside the owning Bot conversation stream.
enum BotDecisionSyncSource: String, Codable, Equatable, Sendable {
  case botStream
  case taskDetail
  case activityPanel
  /// Legacy raw values preserved for decoding older persisted receipts.
  case inbox
  case activity

  var badgePrefix: String? {
    switch self {
    case .botStream: return nil
    case .taskDetail, .inbox: return L10n.t("bot.stream.handledInTaskDetail")
    case .activityPanel, .activity: return L10n.t("bot.stream.handledInActivityPanel")
    }
  }
}

struct BotDecisionSyncReceipt: Identifiable, Codable, Equatable, Sendable {
  let id: String
  let requestId: String
  let botId: String
  let title: String
  let outcomeLabel: String
  let source: BotDecisionSyncSource
  let resolvedAt: Date

  var displayText: String {
    if let prefix = source.badgePrefix {
      return "\(prefix) · \(outcomeLabel) · \(title)"
    }
    return "\(outcomeLabel) · \(title)"
  }
}

/// Adaptive habit store for zero-latency local NL intent recognition.
/// When a user clicks "再想想" to bypass a local card and forward to the LLM,
/// this store remembers the bypassed phrase immediately and demotes repeatedly
/// bypassed natural-language rules (while explicit `/` commands always remain active).
final class BotLocalIntentHabitStore: @unchecked Sendable {
  static let shared = BotLocalIntentHabitStore()

  private let lock = NSLock()
  private let defaults: UserDefaults
  private let phrasesKey: String
  private let ruleCountsKey: String
  private let ruleSuppressionThreshold: Int

  init(
    defaults: UserDefaults = .standard,
    keyPrefix: String = "forge.bot.localIntent.habits",
    ruleSuppressionThreshold: Int = 2
  ) {
    self.defaults = defaults
    self.phrasesKey = "\(keyPrefix).bypassedPhrases"
    self.ruleCountsKey = "\(keyPrefix).ruleBypassCounts"
    self.ruleSuppressionThreshold = max(1, ruleSuppressionThreshold)
  }

  private func normalizedPrompt(_ prompt: String) -> String {
    prompt
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .lowercased()
      .split(whereSeparator: { $0.isWhitespace })
      .joined(separator: " ")
  }

  func recordBypass(prompt: String, matchedRule: String, isExplicitSlashCommand: Bool) {
    guard !isExplicitSlashCommand else { return }
    let norm = normalizedPrompt(prompt)
    lock.lock()
    defer { lock.unlock() }

    if !norm.isEmpty {
      var phrases = defaults.stringArray(forKey: phrasesKey) ?? []
      if !phrases.contains(norm) {
        phrases.append(norm)
        if phrases.count > 80 {
          phrases.removeFirst(phrases.count - 80)
        }
        defaults.set(phrases, forKey: phrasesKey)
      }
    }

    if matchedRule.hasPrefix("nl:") {
      var counts = (defaults.dictionary(forKey: ruleCountsKey) as? [String: Int]) ?? [:]
      counts[matchedRule, default: 0] += 1
      defaults.set(counts, forKey: ruleCountsKey)
    }
  }

  func isSuppressed(prompt: String, matchedRule: String) -> Bool {
    guard matchedRule.hasPrefix("nl:") else { return false }
    let norm = normalizedPrompt(prompt)
    lock.lock()
    defer { lock.unlock() }

    let phrases = defaults.stringArray(forKey: phrasesKey) ?? []
    if !norm.isEmpty && phrases.contains(norm) {
      return true
    }
    let counts = (defaults.dictionary(forKey: ruleCountsKey) as? [String: Int]) ?? [:]
    return (counts[matchedRule] ?? 0) >= ruleSuppressionThreshold
  }

  func bypassCount(forRule rule: String) -> Int {
    lock.lock()
    defer { lock.unlock() }
    let counts = (defaults.dictionary(forKey: ruleCountsKey) as? [String: Int]) ?? [:]
    return counts[rule] ?? 0
  }

  func reset() {
    lock.lock()
    defer { lock.unlock() }
    defaults.removeObject(forKey: phrasesKey)
    defaults.removeObject(forKey: ruleCountsKey)
  }
}
