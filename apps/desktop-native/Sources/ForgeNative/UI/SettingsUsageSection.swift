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
    return !trimmed.isEmpty && !trimmed.hasPrefix("未知")
  }

  var hasObservedQuota: Bool {
    let trimmed = observedQuotaLabel.trimmingCharacters(in: .whitespacesAndNewlines)
    return !trimmed.isEmpty && !trimmed.hasPrefix("未知")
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
          ?? "未知服务商"
        let modelName =
          (msg.modelUsed?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmptyValue)
          ?? (threadModel?.nonEmptyValue)
          ?? "未上报模型"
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
            ?? "未上报模型",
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
      observedCostLabel: "未知（服务商未上报）",
      observedQuotaLabel: "未知（服务商未上报）",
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
        "真实可观测用量与费用",
        subtitle: data.hasObservedCost || data.hasObservedQuota
          ? "仅统计服务商明确上报的 Token 回执、费用与 Autopilot 预算上限。"
          : "仅统计服务商明确上报的 Token 回执与 Autopilot 预算上限；当前服务商暂未上报费用与剩余额度。"
      ) {
        ForgeListContainer {
          ForgeListRow(verticalPadding: 9) {
            HStack {
              Text("已观测总 Token（对话回执）")
                .font(.system(size: 12))
                .foregroundStyle(theme.ink.secondary.color)
              Spacer()
              Text(
                data.totalTokens > 0
                  ? "\(formattedCount(data.totalTokens))（输入 \(formattedCount(data.inputTokens)) / 输出 \(formattedCount(data.outputTokens))）"
                  : "暂无回执记录"
              )
              .font(.system(size: 12, weight: .medium, design: .monospaced))
              .foregroundStyle(theme.ink.primary.color)
            }
          }
          ForgeListRow(
            showDivider: data.hasObservedCost || data.hasObservedQuota, verticalPadding: 9
          ) {
            HStack {
              Text("回执覆盖率")
                .font(.system(size: 12))
                .foregroundStyle(theme.ink.secondary.color)
              Spacer()
              ForgeMetaBadge(
                text: data.assistantMessages > 0
                  ? "\(data.receiptMessages) / \(data.assistantMessages) 条助手回复"
                  : "暂无助手回复",
                tone: data.missingReceiptMessages > 0 ? .caution : .neutral
              )
            }
          }
          if data.hasObservedCost {
            ForgeListRow(showDivider: data.hasObservedQuota, verticalPadding: 9) {
              HStack {
                Text("累计费用（Cost）")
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
                Text("服务商剩余额度（Quota）")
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
        "Autopilot 预算与消耗",
        subtitle: "展示当前活跃自主推进任务的真实 Token 预算上限与已消耗轮次。",
        showTopDivider: true
      ) {
        if data.autopilotRows.isEmpty {
          ForgeInlineEmptyNotice("当前没有加载中的 Autopilot 预算记录。")
        } else {
          ForgeListContainer {
            ForEach(Array(data.autopilotRows.enumerated()), id: \.element.id) { idx, row in
              ForgeListRow(showDivider: idx < data.autopilotRows.count - 1, verticalPadding: 9) {
                HStack(spacing: 10) {
                  VStack(alignment: .leading, spacing: 2) {
                    Text(row.id)
                      .font(.system(size: 12, weight: .medium, design: .monospaced))
                      .foregroundStyle(theme.ink.primary.color)
                    Text("\(row.model) · \(row.turns) 轮 · \(row.toolCalls) 次工具调用")
                      .font(.system(size: 11))
                      .foregroundStyle(theme.ink.secondary.color)
                  }
                  Spacer()
                  if row.needsBudgetRenewal {
                    ForgeMetaBadge(text: "需续批预算", tone: .caution, showDot: true)
                  }
                  let budgetText =
                    row.maxTotalTokens.map {
                      "\(formattedCount(row.totalTokens)) / \(formattedCount($0))"
                    } ?? "\(formattedCount(row.totalTokens)) / 未知上限"
                  ForgeMetaBadge(text: budgetText, tone: .neutral)
                }
              }
            }
          }
        }
      }

      ForgeOpenSection(
        "按服务商与模型分布",
        subtitle: "仅累加有真实回执的回复，未上报回执的轮次单独计数，不做估算。",
        showTopDivider: true
      ) {
        if data.modelRows.isEmpty {
          ForgeInlineEmptyNotice("暂无模型回执记录。")
        } else {
          ForgeListContainer {
            ForEach(Array(data.modelRows.enumerated()), id: \.element.id) { idx, row in
              ForgeListRow(showDivider: idx < data.modelRows.count - 1, verticalPadding: 9) {
                HStack(spacing: 8) {
                  VStack(alignment: .leading, spacing: 2) {
                    Text(row.model)
                      .font(.system(size: 12, weight: .medium, design: .monospaced))
                      .foregroundStyle(theme.ink.primary.color)
                    Text(row.provider)
                      .font(.system(size: 11))
                      .foregroundStyle(theme.ink.tertiary.color)
                  }
                  Spacer()
                  if row.missingReceiptMessages > 0 {
                    ForgeMetaBadge(text: "\(row.missingReceiptMessages) 条无回执", tone: .caution)
                  }
                  ForgeMetaBadge(
                    text: row.totalTokens > 0
                      ? "\(formattedCount(row.totalTokens)) tokens"
                      : "未上报",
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
