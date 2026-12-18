import Foundation

enum UsageDateRange: String, CaseIterable, Identifiable, Sendable {
  case today
  case last7Days
  case last30Days
  case all
  case custom

  var id: String { rawValue }

  var title: String {
    switch self {
    case .today: return L10n.t("analytics.range.today")
    case .last7Days: return L10n.t("analytics.range.days7")
    case .last30Days: return L10n.t("analytics.range.days30")
    case .all: return L10n.t("common.all")
    case .custom: return L10n.t("appearance.preset.custom")
    }
  }
}

enum UsageDimension: String, CaseIterable, Identifiable, Sendable {
  case workMode
  case bot
  case model
  case provider
  case date

  var id: String { rawValue }

  var title: String {
    switch self {
    case .workMode: return L10n.t("analytics.dimension.workMode")
    case .bot: return "Bot"
    case .model: return L10n.t("analytics.dimension.model")
    case .provider: return L10n.t("analytics.dimension.provider")
    case .date: return L10n.t("analytics.dimension.date")
    }
  }

  var breakdownLabel: String {
    L10n.t("analytics.dimension.groupBy", "\(title)")
  }
}

enum UsageChartMetric: String, CaseIterable, Identifiable, Sendable {
  case tokens
  case messages

  var id: String { rawValue }

  var title: String {
    switch self {
    case .tokens: return "Token"
    case .messages: return L10n.t("analytics.metric.requests")
    }
  }
}

enum UsageWorkMode: String, CaseIterable, Identifiable, Hashable, Sendable {
  case autoRoute
  case botMode
  case agentMode
  case preferencePin

  var id: String { rawValue }

  var title: String {
    switch self {
    case .autoRoute: return L10n.t("analytics.engine.autoRouting")
    case .botMode: return L10n.t("analytics.mode.botChat")
    case .agentMode: return L10n.t("analytics.mode.agentRun")
    case .preferencePin: return L10n.t("analytics.routing.preferredOrLocked")
    }
  }

  var iconSystemName: String {
    switch self {
    case .autoRoute: return "sparkles"
    case .botMode: return "bubble.left"
    case .agentMode: return "bolt"
    case .preferencePin: return "lock"
    }
  }

  static func resolve(message: ChatMessage, thread: ChatThread) -> UsageWorkMode {
    if let routing = message.routingModeUsed?.trimmingCharacters(in: .whitespacesAndNewlines),
      !routing.isEmpty
    {
      if routing == "auto" {
        return .autoRoute
      }
      if routing == "preference" || routing == "strict_pin" || routing == "strictPin"
        || routing == "one_off"
      {
        return .preferencePin
      }
    }
    if let client = message.clientModeUsed?.trimmingCharacters(in: .whitespacesAndNewlines),
      !client.isEmpty
    {
      return client == "agent" ? .agentMode : .botMode
    }
    let hasToolActivity =
      (message.toolActivityCount ?? 0) > 0 || !(message.activityEvents ?? []).isEmpty
    let hasRepoBinding =
      !(thread.repoId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
    return (hasToolActivity || hasRepoBinding) ? .agentMode : .botMode
  }
}

struct UsageFilterState: Equatable, Sendable {
  var dateRange: UsageDateRange = .last7Days
  var customStartDate: Date =
    Calendar.current.date(byAdding: .day, value: -6, to: Date()) ?? Date()
  var customEndDate: Date = Date()
  var botId: String? = nil
  var provider: String? = nil
  var model: String? = nil
  var workMode: UsageWorkMode? = nil
  var pinnedDateBucket: String? = nil

  var hasActiveFilters: Bool {
    botId != nil || provider != nil || model != nil || workMode != nil || pinnedDateBucket != nil
  }

  mutating func clearDimensionFilters() {
    botId = nil
    provider = nil
    model = nil
    workMode = nil
    pinnedDateBucket = nil
  }
}

struct UsageTimeSeriesPoint: Identifiable, Equatable, Sendable {
  let id: String
  let bucketKey: String
  let label: String
  let bucketDate: Date
  let seriesKey: String
  let seriesLabel: String
  let tokens: Int
  let inputTokens: Int
  let outputTokens: Int
  let messages: Int

  func value(for metric: UsageChartMetric) -> Int {
    switch metric {
    case .tokens: return tokens
    case .messages: return messages
    }
  }
}

struct UsageBreakdownSubRow: Identifiable, Equatable, Sendable {
  let id: String
  let label: String
  let detail: String
  let tokens: Int
  let inputTokens: Int
  let outputTokens: Int
  let messages: Int
  let share: Double
}

struct UsageBreakdownRow: Identifiable, Equatable, Sendable {
  let id: String
  let title: String
  let subtitle: String
  let iconSystemName: String
  let tokens: Int
  let inputTokens: Int
  let outputTokens: Int
  let messages: Int
  let receiptMessages: Int
  let missingReceipts: Int
  let share: Double
  let children: [UsageBreakdownSubRow]
}

struct UsageBotOption: Identifiable, Equatable, Sendable {
  let id: String
  let name: String
}

struct UsageAnalyticsSnapshot: Equatable, Sendable {
  let threadCount: Int
  let totalMessages: Int
  let assistantMessages: Int
  let receiptMessages: Int
  let inputTokens: Int
  let outputTokens: Int
  let totalTokens: Int
  let autoRoutedMessages: Int
  let autoRoutedShare: Double

  let availableBots: [UsageBotOption]
  let availableProviders: [String]
  let availableModels: [String]

  let timeSeries: [UsageTimeSeriesPoint]
  let workModeRows: [UsageBreakdownRow]
  let botRows: [UsageBreakdownRow]
  let modelRows: [UsageBreakdownRow]
  let providerRows: [UsageBreakdownRow]
  let dateRows: [UsageBreakdownRow]

  var missingReceiptMessages: Int {
    max(0, assistantMessages - receiptMessages)
  }

  func rows(for dimension: UsageDimension) -> [UsageBreakdownRow] {
    switch dimension {
    case .workMode: return workModeRows
    case .bot: return botRows
    case .model: return modelRows
    case .provider: return providerRows
    case .date: return dateRows
    }
  }
}
