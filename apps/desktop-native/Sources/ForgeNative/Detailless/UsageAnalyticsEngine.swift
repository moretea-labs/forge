import Foundation

enum UsageAnalyticsEngine {
  private static let formatterLock = NSLock()
  private static let dayFormatter: DateFormatter = {
    let f = DateFormatter()
    f.locale = Locale(identifier: "en_US_POSIX")
    f.dateFormat = "yyyy-MM-dd"
    return f
  }()
  private static let displayDayFormatter: DateFormatter = {
    let f = DateFormatter()
    f.locale = Locale(identifier: "zh_CN")
    f.dateFormat = "M/d"
    return f
  }()
  private static let hourFormatter: DateFormatter = {
    let f = DateFormatter()
    f.locale = Locale(identifier: "en_US_POSIX")
    f.dateFormat = "yyyy-MM-dd'T'HH"
    return f
  }()
  private static let displayHourFormatter: DateFormatter = {
    let f = DateFormatter()
    f.locale = Locale(identifier: "en_US_POSIX")
    f.dateFormat = "HH:00"
    return f
  }()

  private static func format(_ formatter: DateFormatter, _ date: Date) -> String {
    formatterLock.withLock { formatter.string(from: date) }
  }
  struct NormalizedEvent {
    let threadId: String
    let botId: String
    let botName: String
    let provider: String
    let model: String
    let workMode: UsageWorkMode
    let bucketKey: String
    let bucketLabel: String
    let bucketDate: Date
    let inputTokens: Int
    let outputTokens: Int
    let totalTokens: Int
    let hasReceipt: Bool
  }

  static func displayProviderName(_ raw: String?) -> String {
    let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    guard !trimmed.isEmpty else { return L10n.t("analytics.engine.unknownProvider") }
    switch trimmed.lowercased() {
    case "openai": return "OpenAI"
    case "anthropic": return "Anthropic"
    case "google", "gemini": return "Google Gemini"
    case "codex_chatgpt", "codex-chatgpt": return "ChatGPT · Codex"
    case "openrouter": return "OpenRouter"
    case "deepseek": return "DeepSeek"
    case "ollama": return "Ollama"
    case "auto": return L10n.t("analytics.engine.autoRouting")
    default: return trimmed
    }
  }

  static func build(
    threads: [ChatThread],
    bots: [ForgeBotProfile],
    filter: UsageFilterState,
    seriesDimension: UsageDimension = .workMode,
    now: Date = Date(),
    calendar: Calendar = .current
  ) -> UsageAnalyticsSnapshot {
    var botLookup: [String: String] = [:]
    for bot in bots {
      botLookup[bot.id] = bot.name
    }
    if botLookup[ForgeBotProfile.defaultId] == nil {
      botLookup[ForgeBotProfile.defaultId] = bots.first?.name ?? L10n.t("analytics.engine.defaultBot")
    }

    let bounds = dateBounds(for: filter, now: now, calendar: calendar)
    let isHourly = (filter.dateRange == .today)

    var dateScopedEvents: [NormalizedEvent] = []
    var totalMessagesInRange = 0

    for thread in threads {
      let resolvedBotId = thread.botId?.trimmingCharacters(in: .whitespacesAndNewlines)
      let botId = (resolvedBotId?.isEmpty == false) ? resolvedBotId! : ForgeBotProfile.defaultId
      let botName = botLookup[botId] ?? "Bot"

      let threadProvider = thread.provider?.trimmingCharacters(in: .whitespacesAndNewlines)
      let threadModel = thread.model?.trimmingCharacters(in: .whitespacesAndNewlines)

      for msg in thread.messages {
        if let start = bounds.start, msg.createdAt < start { continue }
        if let end = bounds.end, msg.createdAt > end { continue }
        totalMessagesInRange += 1
        guard msg.role == "assistant" else { continue }

        let provider = displayProviderName(
          (msg.providerUsed?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmptyValue)
            ?? threadProvider?.nonEmptyValue
        )
        let modelName =
          (msg.modelUsed?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmptyValue)
          ?? threadModel?.nonEmptyValue
          ?? L10n.t("analytics.engine.unrecordedModel")
        let workMode = UsageWorkMode.resolve(message: msg, thread: thread)

        let bucketDate: Date
        let bucketKey: String
        let bucketLabel: String
        if isHourly {
          let comps = calendar.dateComponents([.year, .month, .day, .hour], from: msg.createdAt)
          bucketDate = calendar.date(from: comps) ?? msg.createdAt
          bucketKey = format(hourFormatter, bucketDate)
          bucketLabel = format(displayHourFormatter, bucketDate)
        } else {
          bucketDate = calendar.startOfDay(for: msg.createdAt)
          bucketKey = format(dayFormatter, bucketDate)
          bucketLabel = format(displayDayFormatter, bucketDate)
        }

        let inputT = msg.usage?.inputTokens ?? 0
        let outputT = msg.usage?.outputTokens ?? 0
        let totalT = msg.usage?.totalTokens ?? 0
        let hasReceipt = (msg.usage != nil)

        dateScopedEvents.append(
          NormalizedEvent(
            threadId: thread.id,
            botId: botId,
            botName: botName,
            provider: provider,
            model: modelName,
            workMode: workMode,
            bucketKey: bucketKey,
            bucketLabel: bucketLabel,
            bucketDate: bucketDate,
            inputTokens: inputT,
            outputTokens: outputT,
            totalTokens: totalT,
            hasReceipt: hasReceipt
          )
        )
      }
    }

    var botOptionMap: [String: String] = [:]
    var providerSet = Set<String>()
    var modelSet = Set<String>()
    for ev in dateScopedEvents {
      botOptionMap[ev.botId] = ev.botName
      providerSet.insert(ev.provider)
      modelSet.insert(ev.model)
    }

    let availableBots = botOptionMap.map { UsageBotOption(id: $0.key, name: $0.value) }
      .sorted { $0.name < $1.name }
    let availableProviders = providerSet.sorted()
    let availableModels = modelSet.sorted()

    let dimensionFiltered = dateScopedEvents.filter { ev in
      if let botId = filter.botId, ev.botId != botId { return false }
      if let provider = filter.provider, ev.provider != provider { return false }
      if let model = filter.model, ev.model != model { return false }
      if let mode = filter.workMode, ev.workMode != mode { return false }
      return true
    }

    let finalEvents: [NormalizedEvent]
    if let pinned = filter.pinnedDateBucket {
      finalEvents = dimensionFiltered.filter { $0.bucketKey == pinned }
    } else {
      finalEvents = dimensionFiltered
    }

    let threadIds = Set(finalEvents.map(\.threadId))
    let totalInput = finalEvents.reduce(0) { $0 + $1.inputTokens }
    let totalOutput = finalEvents.reduce(0) { $0 + $1.outputTokens }
    let totalTokens = finalEvents.reduce(0) { $0 + $1.totalTokens }
    let receiptMessages = finalEvents.filter(\.hasReceipt).count
    let assistantMessages = finalEvents.count
    let autoRoutedMessages = finalEvents.filter { $0.workMode == .autoRoute }.count
    let autoRoutedShare =
      assistantMessages > 0 ? Double(autoRoutedMessages) / Double(assistantMessages) : 0.0

    let timeSeries = buildTimeSeries(
      events: dimensionFiltered,
      filter: filter,
      seriesDimension: seriesDimension,
      bounds: bounds,
      isHourly: isHourly,
      calendar: calendar
    )

    let workModeRows = buildBreakdowns(
      events: finalEvents,
      totalTokens: totalTokens,
      totalMessages: assistantMessages,
      keySelector: { $0.workMode.rawValue },
      titleSelector: { $0.workMode.title },
      subtitleSelector: { ev in
        ev.workMode == .autoRoute ? L10n.t("analytics.engine.smartRouting") : L10n.t("analytics.engine.explicitMode")
      },
      iconSelector: { $0.workMode.iconSystemName },
      childSelector: { "\($0.provider) · \($0.model)" }
    )

    let botRows = buildBreakdowns(
      events: finalEvents,
      totalTokens: totalTokens,
      totalMessages: assistantMessages,
      keySelector: { $0.botId },
      titleSelector: { $0.botName },
      subtitleSelector: { _ in L10n.t("shell.botInstances") },
      iconSelector: { _ in "sparkles" },
      childSelector: { "\($0.workMode.title) · \($0.model)" }
    )

    let modelRows = buildBreakdowns(
      events: finalEvents,
      totalTokens: totalTokens,
      totalMessages: assistantMessages,
      keySelector: { "\($0.provider)::\($0.model)" },
      titleSelector: { $0.model },
      subtitleSelector: { $0.provider },
      iconSelector: { _ in "cpu" },
      childSelector: { "\($0.botName) · \($0.workMode.title)" }
    )

    let providerRows = buildBreakdowns(
      events: finalEvents,
      totalTokens: totalTokens,
      totalMessages: assistantMessages,
      keySelector: { $0.provider },
      titleSelector: { $0.provider },
      subtitleSelector: { _ in L10n.t("analytics.engine.modelProvider") },
      iconSelector: { _ in "globe" },
      childSelector: { "\($0.model) · \($0.workMode.title)" }
    )

    let dateRows = buildBreakdowns(
      events: finalEvents,
      totalTokens: totalTokens,
      totalMessages: assistantMessages,
      keySelector: { $0.bucketKey },
      titleSelector: { $0.bucketLabel },
      subtitleSelector: { $0.bucketKey },
      iconSelector: { _ in "clock" },
      childSelector: { "\($0.botName) · \($0.model)" },
      sortByIdDescending: true
    )

    return UsageAnalyticsSnapshot(
      threadCount: threadIds.count,
      totalMessages: totalMessagesInRange,
      assistantMessages: assistantMessages,
      receiptMessages: receiptMessages,
      inputTokens: totalInput,
      outputTokens: totalOutput,
      totalTokens: totalTokens,
      autoRoutedMessages: autoRoutedMessages,
      autoRoutedShare: autoRoutedShare,
      availableBots: availableBots,
      availableProviders: availableProviders,
      availableModels: availableModels,
      timeSeries: timeSeries,
      workModeRows: workModeRows,
      botRows: botRows,
      modelRows: modelRows,
      providerRows: providerRows,
      dateRows: dateRows
    )
  }

  private static func dateBounds(
    for filter: UsageFilterState,
    now: Date,
    calendar: Calendar
  ) -> (start: Date?, end: Date?) {
    switch filter.dateRange {
    case .today:
      let start = calendar.startOfDay(for: now)
      return (start, now)
    case .last7Days:
      let todayStart = calendar.startOfDay(for: now)
      let start = calendar.date(byAdding: .day, value: -6, to: todayStart) ?? todayStart
      return (start, now)
    case .last30Days:
      let todayStart = calendar.startOfDay(for: now)
      let start = calendar.date(byAdding: .day, value: -29, to: todayStart) ?? todayStart
      return (start, now)
    case .all:
      return (nil, nil)
    case .custom:
      let s = calendar.startOfDay(for: min(filter.customStartDate, filter.customEndDate))
      let endDay = calendar.startOfDay(for: max(filter.customStartDate, filter.customEndDate))
      let e = calendar.date(byAdding: DateComponents(day: 1, second: -1), to: endDay) ?? endDay
      return (s, e)
    }
  }

  private static func buildTimeSeries(
    events: [NormalizedEvent],
    filter: UsageFilterState,
    seriesDimension: UsageDimension,
    bounds: (start: Date?, end: Date?),
    isHourly: Bool,
    calendar: Calendar
  ) -> [UsageTimeSeriesPoint] {
    var bucketMeta: [String: (label: String, date: Date)] = [:]

    if let start = bounds.start, let end = bounds.end, filter.dateRange != .all {
      if isHourly {
        var cursor = start
        var safety = 0
        while cursor <= end && safety < 168 {
          let key = format(hourFormatter, cursor)
          bucketMeta[key] = (format(displayHourFormatter, cursor), cursor)
          guard let next = calendar.date(byAdding: .hour, value: 1, to: cursor) else { break }
          cursor = next
          safety += 1
        }
      } else {
        var cursor = calendar.startOfDay(for: start)
        let endDay = calendar.startOfDay(for: end)
        var safety = 0
        while cursor <= endDay && safety < 90 {
          let key = format(dayFormatter, cursor)
          bucketMeta[key] = (format(displayDayFormatter, cursor), cursor)
          guard let next = calendar.date(byAdding: .day, value: 1, to: cursor) else { break }
          cursor = next
          safety += 1
        }
      }
    }

    for ev in events {
      bucketMeta[ev.bucketKey] = (ev.bucketLabel, ev.bucketDate)
    }

    struct SeriesAcc {
      var label: String
      var tokens = 0
      var input = 0
      var output = 0
      var messages = 0
    }

    var matrix: [String: [String: SeriesAcc]] = [:]
    var discoveredSeries: [String: String] = [:]

    for ev in events {
      let sKey: String
      let sLabel: String
      switch seriesDimension {
      case .workMode, .date:
        sKey = ev.workMode.rawValue
        sLabel = ev.workMode.title
      case .bot:
        sKey = ev.botId
        sLabel = ev.botName
      case .provider:
        sKey = ev.provider
        sLabel = ev.provider
      case .model:
        sKey = ev.model
        sLabel = ev.model
      }
      discoveredSeries[sKey] = sLabel
      var row = matrix[ev.bucketKey] ?? [:]
      var acc = row[sKey] ?? SeriesAcc(label: sLabel)
      acc.tokens += ev.totalTokens
      acc.input += ev.inputTokens
      acc.output += ev.outputTokens
      acc.messages += 1
      row[sKey] = acc
      matrix[ev.bucketKey] = row
    }

    let sortedBuckets = bucketMeta.sorted { $0.value.date < $1.value.date }
    var points: [UsageTimeSeriesPoint] = []

    if discoveredSeries.isEmpty {
      for (bKey, meta) in sortedBuckets {
        points.append(
          UsageTimeSeriesPoint(
            id: "\(bKey)::empty",
            bucketKey: bKey,
            label: meta.label,
            bucketDate: meta.date,
            seriesKey: "empty",
            seriesLabel: L10n.t("extension.sdui.noData"),
            tokens: 0,
            inputTokens: 0,
            outputTokens: 0,
            messages: 0
          )
        )
      }
      return points
    }

    let orderedSeries = discoveredSeries.sorted { $0.value < $1.value }
    for (bKey, meta) in sortedBuckets {
      let row = matrix[bKey] ?? [:]
      for (sKey, sLabel) in orderedSeries {
        let acc = row[sKey]
        points.append(
          UsageTimeSeriesPoint(
            id: "\(bKey)::\(sKey)",
            bucketKey: bKey,
            label: meta.label,
            bucketDate: meta.date,
            seriesKey: sKey,
            seriesLabel: sLabel,
            tokens: acc?.tokens ?? 0,
            inputTokens: acc?.input ?? 0,
            outputTokens: acc?.output ?? 0,
            messages: acc?.messages ?? 0
          )
        )
      }
    }
    return points
  }
}

extension String {
  var nonEmptyValue: String? {
    isEmpty ? nil : self
  }
}
