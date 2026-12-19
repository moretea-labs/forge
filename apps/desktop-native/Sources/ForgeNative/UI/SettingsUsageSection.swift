import SwiftUI

/// Pure, deterministic aggregation of real observable usage across threads and Autopilot runs (#649 C06).
/// Unobserved cost or provider quota is always represented truthfully as unknown (never fabricated).
struct ObservableUsageSummary: Equatable {
  struct ModelRow: Identifiable, Equatable {
    let id: String
    let provider: String
    let model: String
    let inputTokens: Int
    let outputTokens: Int
    let totalTokens: Int
    let receiptMessages: Int
    let missingReceiptMessages: Int
  }

  struct AutopilotBudgetRow: Identifiable, Equatable {
    let id: String
    let model: String
    let totalTokens: Int
    let maxTotalTokens: Int?
    let turns: Int
    let toolCalls: Int
    let needsBudgetRenewal: Bool
  }

  let inputTokens: Int
  let outputTokens: Int
  let totalTokens: Int
  let assistantMessages: Int
  let receiptMessages: Int
  let observedCostLabel: String
  let observedQuotaLabel: String
  let modelRows: [ModelRow]
  let autopilotRows: [AutopilotBudgetRow]

  var missingReceiptMessages: Int {
    max(0, assistantMessages - receiptMessages)
  }

  var hasObservedCost: Bool {
    let trimmed = observedCostLabel.trimmingCharacters(in: .whitespacesAndNewlines)
    return !trimmed.isEmpty && !trimmed.hasPrefix(L10n.t("settings.usage.unknown"))
  }

  var hasObservedQuota: Bool {
    let trimmed = observedQuotaLabel.trimmingCharacters(in: .whitespacesAndNewlines)
    return !trimmed.isEmpty && !trimmed.hasPrefix(L10n.t("settings.usage.unknown"))
  }

  static func build(
    threads: [ChatThread],
    autopilotStatuses: [String: AutopilotStatusDetail]
  ) -> ObservableUsageSummary {
    var totalInput = 0
    var totalOutput = 0
    var totalAll = 0
    var assistantCount = 0
    var receiptCount = 0

    struct Bucket {
      var provider: String
      var model: String
      var input = 0
      var output = 0
      var total = 0
      var receipts = 0
      var missing = 0
    }
    var buckets: [String: Bucket] = [:]

    for thread in threads {
      let threadProvider = thread.provider?.trimmingCharacters(in: .whitespacesAndNewlines)
      let threadModel = thread.model?.trimmingCharacters(in: .whitespacesAndNewlines)
      for msg in thread.messages where msg.role == "assistant" {
        assistantCount += 1
        let provider =
          (msg.providerUsed?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmptyValue)
          ?? (threadProvider?.nonEmptyValue)
          ?? L10n.t("settings.usage.unknownProvider")
        let modelName =
          (msg.modelUsed?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmptyValue)
          ?? (threadModel?.nonEmptyValue)
          ?? L10n.t("settings.usage.unreportedModel")
        let key = "\(provider)::\(modelName)"
        var bucket = buckets[key] ?? Bucket(provider: provider, model: modelName)
        if let usage = msg.usage {
          receiptCount += 1
          totalInput += usage.inputTokens
          totalOutput += usage.outputTokens
          totalAll += usage.totalTokens
          bucket.input += usage.inputTokens
          bucket.output += usage.outputTokens
          bucket.total += usage.totalTokens
          bucket.receipts += 1
        } else {
          bucket.missing += 1
        }
        buckets[key] = bucket
      }
    }

    let modelRows = buckets.values
      .map {
        ModelRow(
          id: "\($0.provider)::\($0.model)",
          provider: $0.provider,
          model: $0.model,
          inputTokens: $0.input,
          outputTokens: $0.output,
          totalTokens: $0.total,
          receiptMessages: $0.receipts,
          missingReceiptMessages: $0.missing
        )
      }
      .sorted {
        if $0.totalTokens != $1.totalTokens { return $0.totalTokens > $1.totalTokens }
        return $0.id < $1.id
      }

    let autopilotRows =
      autopilotStatuses
      .map { key, status in
        AutopilotBudgetRow(
          id: key,
          model: status.model?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmptyValue
            ?? L10n.t("settings.usage.unreportedModel"),
          totalTokens: status.totalTokens,
          maxTotalTokens: status.maxTotalTokens,
          turns: status.turns,
          toolCalls: status.toolCalls,
          needsBudgetRenewal: status.needsBudgetRenewal
        )
      }
      .sorted { $0.id < $1.id }

    return ObservableUsageSummary(
      inputTokens: totalInput,
      outputTokens: totalOutput,
      totalTokens: totalAll,
      assistantMessages: assistantCount,
      receiptMessages: receiptCount,
      observedCostLabel: L10n.t("settings.usage.unknownNotReportedByProvider"),
      observedQuotaLabel: L10n.t("settings.usage.unknownNotReportedByProvider"),
      modelRows: modelRows,
      autopilotRows: autopilotRows
    )
  }
}

/// Real observable usage, provider-reported token receipts, and Autopilot budgets (#649 C06).
struct SettingsUsageSection: View {
  let threads: [ChatThread]
  let autopilotStatuses: [String: AutopilotStatusDetail]
  @Environment(\.forgeTheme) private var theme

  private var summary: ObservableUsageSummary {
    ObservableUsageSummary.build(
      threads: threads,
      autopilotStatuses: autopilotStatuses
    )
  }

  var body: some View {
    let data = summary
    VStack(alignment: .leading, spacing: 24) {
      ForgeOpenSection(
        L10n.t("settings.usage.observedUsageAndCostTitle"),
        subtitle: data.hasObservedCost || data.hasObservedQuota
          ? L10n.t("settings.usage.providerReportedFullNote")
          : L10n.t("settings.usage.providerReportedPartialNote")
      ) {
        ForgeListContainer {
          ForgeListRow(verticalPadding: 9) {
            HStack {
              Text(L10n.t("settings.usage.observedTotalTokens"))
                .font(.system(size: 12))
                .foregroundStyle(theme.ink.secondary.color)
              Spacer()
              Text(
                data.totalTokens > 0
                  ? L10n.t("settings.usage.tokensInOutSummary", "\(formattedCount(data.totalTokens))", "\(formattedCount(data.inputTokens))", "\(formattedCount(data.outputTokens))")
                  : L10n.t("settings.usage.noReceiptRecords")
              )
              .font(.system(size: 12, weight: .medium, design: .monospaced))
              .foregroundStyle(theme.ink.primary.color)
            }
          }
          ForgeListRow(
            showDivider: data.hasObservedCost || data.hasObservedQuota, verticalPadding: 9
          ) {
            HStack {
              Text(L10n.t("settings.usage.receiptCoverage"))
                .font(.system(size: 12))
                .foregroundStyle(theme.ink.secondary.color)
              Spacer()
              ForgeMetaBadge(
                text: data.assistantMessages > 0
                  ? L10n.t("settings.usage.assistantRepliesRatio", "\(data.receiptMessages)", "\(data.assistantMessages)")
                  : L10n.t("settings.usage.noAssistantReplies"),
                tone: data.missingReceiptMessages > 0 ? .caution : .neutral
              )
            }
          }
          if data.hasObservedCost {
            ForgeListRow(showDivider: data.hasObservedQuota, verticalPadding: 9) {
              HStack {
                Text(L10n.t("settings.usage.cumulativeCost"))
                  .font(.system(size: 12))
                  .foregroundStyle(theme.ink.secondary.color)
                Spacer()
                ForgeMetaBadge(text: data.observedCostLabel, tone: .neutral)
              }
            }
          }
          if data.hasObservedQuota {
            ForgeListRow(showDivider: false, verticalPadding: 9) {
              HStack {
                Text(L10n.t("settings.usage.providerRemainingQuota"))
                  .font(.system(size: 12))
                  .foregroundStyle(theme.ink.secondary.color)
                Spacer()
                ForgeMetaBadge(text: data.observedQuotaLabel, tone: .neutral)
              }
            }
          }
        }
      }

      ForgeOpenSection(
        L10n.t("settings.usage.autopilotBudgetTitle"),
        subtitle: L10n.t("settings.usage.autopilotBudgetDescription"),
        showTopDivider: true
      ) {
        if data.autopilotRows.isEmpty {
          ForgeInlineEmptyNotice(L10n.t("settings.usage.noAutopilotBudgetRecords"))
        } else {
          ForgeListContainer {
            ForEach(Array(data.autopilotRows.enumerated()), id: \.element.id) { idx, row in
              ForgeListRow(showDivider: idx < data.autopilotRows.count - 1, verticalPadding: 9) {
                HStack(spacing: 10) {
                  VStack(alignment: .leading, spacing: 2) {
                    Text(row.id)
                      .font(.system(size: 12, weight: .medium, design: .monospaced))
                      .foregroundStyle(theme.ink.primary.color)
                    Text(L10n.t("settings.usage.turnsAndToolCallsSummary", "\(row.model)", "\(row.turns)", "\(row.toolCalls)"))
                      .font(.system(size: 11))
                      .foregroundStyle(theme.ink.secondary.color)
                  }
                  Spacer()
                  if row.needsBudgetRenewal {
                    ForgeMetaBadge(text: L10n.t("settings.usage.budgetRenewalRequired"), tone: .caution, showDot: true)
                  }
                  let budgetText =
                    row.maxTotalTokens.map {
                      "\(formattedCount(row.totalTokens)) / \(formattedCount($0))"
                    } ?? L10n.t("settings.usage.unknownLimitRatio", "\(formattedCount(row.totalTokens))")
                  ForgeMetaBadge(text: budgetText, tone: .neutral)
                }
              }
            }
          }
        }
      }

      ForgeOpenSection(
        L10n.t("settings.usage.providerModelBreakdown"),
        subtitle: L10n.t("settings.usage.realReceiptsOnlyNote"),
        showTopDivider: true
      ) {
        if data.modelRows.isEmpty {
          ForgeInlineEmptyNotice(L10n.t("settings.usage.noModelReceiptRecords"))
        } else {
          ForgeListContainer {
            ForEach(Array(data.modelRows.enumerated()), id: \.element.id) { idx, row in
              let displayModel = UsageAnalyticsEngine.displayProviderName(row.model)
              let displayProvider = UsageAnalyticsEngine.displayProviderName(row.provider)
              ForgeListRow(showDivider: idx < data.modelRows.count - 1, verticalPadding: 9) {
                HStack(spacing: 8) {
                  VStack(alignment: .leading, spacing: 2) {
                    Text(displayModel)
                      .font(.system(size: 12.5, weight: .medium))
                      .foregroundStyle(theme.ink.primary.color)
                    if displayProvider.lowercased() != displayModel.lowercased() {
                      Text(displayProvider)
                        .font(.system(size: 11))
                        .foregroundStyle(theme.ink.tertiary.color)
                    }
                  }
                  Spacer()
                  if row.missingReceiptMessages > 0 {
                    ForgeMetaBadge(text: L10n.t("settings.usage.withoutReceiptsCount", "\(row.missingReceiptMessages)"), tone: .caution)
                  }
                  ForgeMetaBadge(
                    text: row.totalTokens > 0
                      ? "\(formattedCount(row.totalTokens)) tokens"
                      : L10n.t("settings.usage.notReported"),
                    tone: row.totalTokens > 0 ? .positive : .neutral
                  )
                }
              }
            }
          }
        }
      }
    }
  }

  private func formattedCount(_ value: Int) -> String {
    if value >= 1_000_000 {
      return String(format: "%.1fM", Double(value) / 1_000_000.0)
    }
    if value >= 1_000 {
      return String(format: "%.1fK", Double(value) / 1_000.0)
    }
    return "\(value)"
  }
}
