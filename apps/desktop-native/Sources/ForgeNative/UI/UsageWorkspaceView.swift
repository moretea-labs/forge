import SwiftUI

/// Multi-dimensional Editorial + Swift Charts Usage View:
/// breaks down observable usage by Bot, Model, Provider, Date, and Work Mode (including Auto routing).
struct UsageWorkspaceView: View {
  let threads: [ChatThread]
  let bots: [ForgeBotProfile]
  let projects: [ForgeProject]
  @Binding var sidebarCollapsed: Bool
  @Environment(\.forgeTheme) private var theme

  @State private var filter = UsageFilterState()
  @State private var chartMetric: UsageChartMetric = .tokens
  @State private var seriesDimension: UsageDimension = .workMode
  @State private var breakdownDimension: UsageDimension = .model
  @State private var distributionMode: UsageDimension = .provider
  @State private var showCustomDatePopover = false
  @State private var expandedRowIds: Set<String> = []
  @State private var cachedSnapshot: UsageAnalyticsSnapshot?

  private struct SnapshotCacheKey: Equatable {
    let filter: UsageFilterState
    let seriesDimension: UsageDimension
    let threadCount: Int
    let totalMessages: Int
    let totalTokens: Int
    let botSignature: [String]
  }

  private var snapshotCacheKey: SnapshotCacheKey {
    var msgCount = 0
    var tokenSum = 0
    for thread in threads {
      msgCount += thread.messages.count
      for msg in thread.messages {
        tokenSum &+= msg.usage?.totalTokens ?? 0
      }
    }
    return SnapshotCacheKey(
      filter: filter,
      seriesDimension: seriesDimension,
      threadCount: threads.count,
      totalMessages: msgCount,
      totalTokens: tokenSum,
      botSignature: bots.map { "\($0.id):\($0.name)" }
    )
  }

  private func computeSnapshot() -> UsageAnalyticsSnapshot {
    UsageAnalyticsEngine.build(
      threads: threads,
      bots: bots,
      filter: filter,
      seriesDimension: seriesDimension
    )
  }

  var body: some View {
    let data = cachedSnapshot ?? computeSnapshot()
    ForgePageShell(
      title: "",
      showHeaderDivider: false,
      leadingExtra: {
      },
      trailing: {
        HStack(spacing: 6) {
          dateRangeBar
          if filter.dateRange == .custom {
            Button {
              showCustomDatePopover.toggle()
            } label: {
              HStack(spacing: 4) {
                ForgeIcon(.clock, size: 11.5)
                Text(customDateRangeLabel)
                  .font(.system(size: 11.5, weight: .medium))
              }
              .foregroundStyle(theme.ink.secondary.color)
              .padding(.horizontal, 8)
              .frame(height: 26)
              .background(theme.surfaces.controlSecondary.color, in: Capsule())
            }
            .buttonStyle(.plain)
            .popover(isPresented: $showCustomDatePopover, arrowEdge: .bottom) {
              customDatePopoverContent
            }
          }
        }
      },
      content: {
        ForgeScrollView {
          VStack(alignment: .leading, spacing: 24) {
            headerAndFilterSection(data: data)
            metricsRow(data: data)

            Rectangle()
              .fill(theme.strokes.hairline.color.opacity(0.65))
              .frame(height: 0.5)

            UsageChartsSection(
              data: data,
              chartMetric: $chartMetric,
              seriesDimension: $seriesDimension,
              filter: $filter
            )

            UsageBreakdownSection(
              data: data,
              threads: threads,
              projects: projects,
              distributionMode: $distributionMode,
              breakdownDimension: $breakdownDimension,
              filter: $filter,
              expandedRowIds: $expandedRowIds
            )
          }
          .frame(maxWidth: 980, alignment: .leading)
          .padding(.horizontal, 36)
          .padding(.vertical, 18)
          .frame(maxWidth: .infinity, alignment: .center)
        }
      }
    )
    .onAppear {
      if cachedSnapshot == nil { cachedSnapshot = computeSnapshot() }
    }
    .onChange(of: snapshotCacheKey) { _ in
      cachedSnapshot = computeSnapshot()
    }
  }

  // MARK: - Top Bar & Multi-Dimensional Filters

  private var dateRangeBar: some View {
    HStack(spacing: 2) {
      ForEach(UsageDateRange.allCases) { range in
        let active = filter.dateRange == range
        Button {
          filter.dateRange = range
          filter.pinnedDateBucket = nil
          if range == .custom {
            showCustomDatePopover = true
          }
        } label: {
          Text(range.title)
            .font(.system(size: 11.5, weight: active ? .medium : .regular))
            .foregroundStyle(active ? theme.ink.primary.color : theme.ink.secondary.color)
            .padding(.horizontal, 9)
            .frame(height: 24)
            .background(
              active ? theme.surfaces.controlSecondary.color : .clear,
              in: Capsule()
            )
        }
        .buttonStyle(.plain)
      }
    }
    .padding(2)
    .background(theme.surfaces.canvasRecessed.color.opacity(0.7), in: Capsule())
  }

  private static let shortMonthDayFormatter: DateFormatter = {
    let f = DateFormatter()
    f.dateFormat = "M/d"
    return f
  }()

  private var customDateRangeLabel: String {
    "\(Self.shortMonthDayFormatter.string(from: filter.customStartDate)) - \(Self.shortMonthDayFormatter.string(from: filter.customEndDate))"
  }

  private var customDatePopoverContent: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text("选择日期范围")
        .font(.system(size: 12.5, weight: .semibold))
        .foregroundStyle(theme.ink.primary.color)
      DatePicker(
        "开始",
        selection: $filter.customStartDate,
        in: ...Date(),
        displayedComponents: .date
      )
      .font(.system(size: 12))
      DatePicker(
        "结束",
        selection: $filter.customEndDate,
        in: filter.customStartDate...Date(),
        displayedComponents: .date
      )
      .font(.system(size: 12))
    }
    .padding(14)
    .frame(width: 240)
  }

  private func headerAndFilterSection(data: UsageAnalyticsSnapshot) -> some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(alignment: .firstTextBaseline) {
        Text("用量")
          .font(.system(size: 22, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        Spacer()
        if filter.hasActiveFilters {
          Button {
            filter.clearDimensionFilters()
          } label: {
            HStack(spacing: 4) {
              ForgeIcon(.x, size: 11)
              Text("重置筛选")
                .font(.system(size: 11.5, weight: .medium))
            }
            .foregroundStyle(theme.ink.secondary.color)
            .padding(.horizontal, 9)
            .frame(height: 24)
            .background(theme.surfaces.controlSecondary.color, in: Capsule())
          }
          .buttonStyle(.plain)
        }
      }

      ForgeScrollView(.horizontal, showsIndicators: false) {
        HStack(spacing: 6) {
          ForgeFlatMenuTrigger(
            systemName: "sparkles",
            helpText: "按 Bot 筛选",
            title: selectedBotLabel(data: data)
          ) {
            Button("全部 Bot") { filter.botId = nil }
            Divider()
            ForEach(data.availableBots) { bot in
              Button(bot.name) { filter.botId = bot.id }
            }
          }

          ForgeFlatMenuTrigger(
            systemName: "bolt",
            helpText: "按工作模式筛选",
            title: filter.workMode?.title ?? "全部模式"
          ) {
            Button("全部模式") { filter.workMode = nil }
            Divider()
            ForEach(UsageWorkMode.allCases) { mode in
              Button(mode.title) { filter.workMode = mode }
            }
          }

          ForgeFlatMenuTrigger(
            systemName: "globe",
            helpText: "按厂商筛选",
            title: filter.provider ?? "全部厂商"
          ) {
            Button("全部厂商") { filter.provider = nil }
            Divider()
            ForEach(data.availableProviders, id: \.self) { provider in
              Button(provider) { filter.provider = provider }
            }
          }

          ForgeFlatMenuTrigger(
            systemName: "cpu",
            helpText: "按模型筛选",
            title: filter.model ?? "全部模型"
          ) {
            Button("全部模型") { filter.model = nil }
            Divider()
            ForEach(data.availableModels, id: \.self) { m in
              Button(m) { filter.model = m }
            }
          }

          if let pinned = filter.pinnedDateBucket {
            Button {
              filter.pinnedDateBucket = nil
            } label: {
              HStack(spacing: 4) {
                ForgeIcon(.clock, size: 11)
                Text(pinned)
                  .font(.system(size: 11.5, weight: .medium))
                ForgeIcon(.x, size: 10)
              }
              .foregroundStyle(theme.semantic.accent.color)
              .padding(.horizontal, 9)
              .frame(height: 26)
              .background(theme.semantic.accent.color.opacity(0.12), in: Capsule())
            }
            .buttonStyle(.plain)
            .help("点击清除日期下钻")
          }
        }
      }
    }
  }

  private func selectedBotLabel(data: UsageAnalyticsSnapshot) -> String {
    guard let id = filter.botId else { return "全部 Bot" }
    return data.availableBots.first(where: { $0.id == id })?.name ?? "Bot"
  }

  // MARK: - Editorial Metrics Strip

  private func metricsRow(data: UsageAnalyticsSnapshot) -> some View {
    HStack(spacing: 32) {
      editorialMetric("会话", "\(data.threadCount)")
      editorialMetric("助手请求", "\(data.assistantMessages)")
      editorialMetric(
        "已观测 Token",
        data.totalTokens > 0 ? UsageAnalyticsEngine.formatCompact(data.totalTokens) : "—",
        footnote: data.totalTokens > 0
          ? "输入 \(UsageAnalyticsEngine.formatCompact(data.inputTokens)) · 输出 \(UsageAnalyticsEngine.formatCompact(data.outputTokens))"
          : nil
      )
      editorialMetric(
        "Auto 路由占比",
        data.assistantMessages > 0
          ? String(format: "%.0f%%", data.autoRoutedShare * 100.0)
          : "—",
        footnote: data.autoRoutedMessages > 0 ? "\(data.autoRoutedMessages) 次自动分流" : nil
      )
      editorialMetric(
        "回执覆盖",
        data.assistantMessages > 0
          ? "\(data.receiptMessages)/\(data.assistantMessages)"
          : "—"
      )
      Spacer()
    }
  }

  private func editorialMetric(_ label: String, _ value: String, footnote: String? = nil)
    -> some View
  {
    VStack(alignment: .leading, spacing: 3) {
      Text(label)
        .font(.system(size: 11.5))
        .foregroundStyle(theme.ink.tertiary.color)
      Text(value)
        .font(.system(size: 22, weight: .semibold, design: .rounded))
        .monospacedDigit()
        .foregroundStyle(theme.ink.primary.color)
      if let footnote {
        Text(footnote)
          .font(.system(size: 10.5))
          .foregroundStyle(theme.ink.tertiary.color)
          .lineLimit(1)
      }
    }
  }

}
