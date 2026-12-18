import Foundation

extension UsageAnalyticsEngine {
  static func buildBreakdowns(
    events: [NormalizedEvent],
    totalTokens: Int,
    totalMessages: Int,
    keySelector: (NormalizedEvent) -> String,
    titleSelector: (NormalizedEvent) -> String,
    subtitleSelector: (NormalizedEvent) -> String,
    iconSelector: (NormalizedEvent) -> String,
    childSelector: (NormalizedEvent) -> String,
    sortByIdDescending: Bool = false
  ) -> [UsageBreakdownRow] {
    struct ChildAcc {
      var input = 0
      var output = 0
      var tokens = 0
      var messages = 0
    }
    struct Acc {
      var title: String
      var subtitle: String
      var icon: String
      var input = 0
      var output = 0
      var tokens = 0
      var messages = 0
      var receipts = 0
      var missing = 0
      var children: [String: ChildAcc] = [:]
    }

    var map: [String: Acc] = [:]
    for ev in events {
      let key = keySelector(ev)
      var acc =
        map[key]
        ?? Acc(
          title: titleSelector(ev),
          subtitle: subtitleSelector(ev),
          icon: iconSelector(ev)
        )
      acc.input += ev.inputTokens
      acc.output += ev.outputTokens
      acc.tokens += ev.totalTokens
      acc.messages += 1
      if ev.hasReceipt {
        acc.receipts += 1
      } else {
        acc.missing += 1
      }

      let cKey = childSelector(ev)
      var cAcc = acc.children[cKey] ?? ChildAcc()
      cAcc.input += ev.inputTokens
      cAcc.output += ev.outputTokens
      cAcc.tokens += ev.totalTokens
      cAcc.messages += 1
      acc.children[cKey] = cAcc

      map[key] = acc
    }

    let useTokenShare = totalTokens > 0
    let rows = map.map { key, acc -> UsageBreakdownRow in
      let share: Double
      if useTokenShare {
        share = Double(acc.tokens) / Double(max(1, totalTokens))
      } else {
        share = Double(acc.messages) / Double(max(1, totalMessages))
      }

      let subRows = acc.children.map { cKey, cAcc -> UsageBreakdownSubRow in
        let cShare: Double
        if acc.tokens > 0 {
          cShare = Double(cAcc.tokens) / Double(acc.tokens)
        } else {
          cShare = Double(cAcc.messages) / Double(max(1, acc.messages))
        }
        return UsageBreakdownSubRow(
          id: "\(key)::\(cKey)",
          label: cKey,
          detail: cAcc.tokens > 0
            ? L10n.t("analytics.breakdown.inputOutput", "\(formatCompact(cAcc.input))", "\(formatCompact(cAcc.output))")
            : L10n.t("analytics.breakdown.requestCount", "\(cAcc.messages)"),
          tokens: cAcc.tokens,
          inputTokens: cAcc.input,
          outputTokens: cAcc.output,
          messages: cAcc.messages,
          share: cShare
        )
      }.sorted {
        if $0.tokens != $1.tokens { return $0.tokens > $1.tokens }
        return $0.messages > $1.messages
      }

      return UsageBreakdownRow(
        id: key,
        title: acc.title,
        subtitle: acc.subtitle,
        iconSystemName: acc.icon,
        tokens: acc.tokens,
        inputTokens: acc.input,
        outputTokens: acc.output,
        messages: acc.messages,
        receiptMessages: acc.receipts,
        missingReceipts: acc.missing,
        share: share,
        children: subRows
      )
    }

    if sortByIdDescending {
      return rows.sorted { $0.id > $1.id }
    }
    return rows.sorted {
      if $0.tokens != $1.tokens { return $0.tokens > $1.tokens }
      if $0.messages != $1.messages { return $0.messages > $1.messages }
      return $0.title < $1.title
    }
  }

  static func formatCompact(_ value: Int) -> String {
    if value >= 1_000_000 {
      return String(format: "%.1fM", Double(value) / 1_000_000.0)
    }
    if value >= 1_000 {
      return String(format: "%.1fK", Double(value) / 1_000.0)
    }
    return "\(value)"
  }
}
