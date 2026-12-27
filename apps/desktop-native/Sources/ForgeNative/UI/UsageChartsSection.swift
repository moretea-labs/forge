import Charts
import SwiftUI

// MARK: - Interactive Trend Chart (Swift Charts)

struct UsageChartsSection: View {
  let data: UsageAnalyticsSnapshot
  @Binding var chartMetric: UsageChartMetric
  @Binding var seriesDimension: UsageDimension
  @Binding var filter: UsageFilterState
  @State private var hoveredBucketKey: String? = nil
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    let hasPositiveValues = data.timeSeries.contains { $0.value(for: chartMetric) > 0 }
    let seriesLabels = orderedSeriesLabels(from: data.timeSeries)
    let colorMap = seriesColorMap(labels: seriesLabels)
    var labelByBucketKey: [String: String] = [:]
    var bucketKeyByLabel: [String: String] = [:]
    for pt in data.timeSeries {
      if labelByBucketKey[pt.bucketKey] == nil { labelByBucketKey[pt.bucketKey] = pt.label }
      if bucketKeyByLabel[pt.label] == nil { bucketKeyByLabel[pt.label] = pt.bucketKey }
    }

    return VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 10) {
        Text(filter.dateRange == .today ? L10n.t("usage.charts.todayHourlyTrend") : L10n.t("usage.charts.dailyTrend"))
          .font(.system(size: 13.5, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)

        Spacer()

        HStack(spacing: 2) {
          ForEach(UsageChartMetric.allCases) { metric in
            let active = chartMetric == metric
            Button {
              chartMetric = metric
            } label: {
              Text(metric.title)
                .font(.system(size: 11, weight: active ? .medium : .regular))
                .foregroundStyle(active ? theme.ink.primary.color : theme.ink.secondary.color)
                .padding(.horizontal, 8)
                .frame(height: 22)
                .background(
                  active ? theme.surfaces.controlSecondary.color : .clear,
                  in: Capsule()
                )
            }
            .buttonStyle(.plain)
          }
        }
        .padding(2)
        .background(theme.surfaces.canvasRecessed.color.opacity(0.65), in: Capsule())

        ForgeFlatMenuTrigger(
          systemName: "slider.horizontal.3",
          helpText: L10n.t("usage.charts.switchGroupColors"),
          title: seriesDimension.breakdownLabel
        ) {
          ForEach([UsageDimension.workMode, .bot, .provider, .model]) { dim in
            Button(dim.breakdownLabel) { seriesDimension = dim }
          }
        }
      }

      if !hasPositiveValues {
        ForgeInlineEmptyNotice(L10n.t("usage.charts.noPlottableRecords", "\(chartMetric.title)"))
      } else {
        ZStack(alignment: .topLeading) {
          Chart {
            ForEach(data.timeSeries) { point in
              let val = point.value(for: chartMetric)
              BarMark(
                x: .value(L10n.t("analytics.dimension.date"), point.label),
                y: .value(chartMetric.title, val)
              )
              .foregroundStyle(colorMap[point.seriesLabel] ?? theme.semantic.accent.color)
              .opacity(barOpacity(for: point.bucketKey))
              .cornerRadius(3)
            }

            if let hoveredBucketKey, let hoveredLabel = labelByBucketKey[hoveredBucketKey] {
              RuleMark(x: .value(L10n.t("usage.charts.hover"), hoveredLabel))
                .foregroundStyle(theme.ink.tertiary.color.opacity(0.35))
                .lineStyle(StrokeStyle(lineWidth: 1, dash: [3, 3]))
            }
          }
          .chartXAxis {
            AxisMarks(values: .automatic(desiredCount: 8)) { _ in
              AxisValueLabel()
                .font(.system(size: 10.5))
                .foregroundStyle(theme.ink.tertiary.color)
            }
          }
          .chartYAxis {
            AxisMarks(position: .leading, values: .automatic(desiredCount: 4)) { value in
              AxisGridLine(stroke: StrokeStyle(lineWidth: 0.5))
                .foregroundStyle(theme.strokes.hairline.color.opacity(0.5))
              AxisValueLabel {
                if let intVal = value.as(Int.self) {
                  Text(UsageAnalyticsEngine.formatCompact(intVal))
                    .font(.system(size: 10, design: .monospaced))
                    .foregroundStyle(theme.ink.tertiary.color)
                }
              }
            }
          }
          .chartLegend(.hidden)
          .chartOverlay { proxy in
            GeometryReader { geo in
              Rectangle()
                .fill(.clear)
                .contentShape(Rectangle())
                .onContinuousHover { phase in
                  switch phase {
                  case .active(let location):
                    if let plotFrame = proxy.plotAreaFrame as Anchor<CGRect>? {
                      let origin = geo[plotFrame].origin
                      let xPos = location.x - origin.x
                      if let label: String = proxy.value(atX: xPos),
                        let matchKey = bucketKeyByLabel[label],
                        hoveredBucketKey != matchKey
                      {
                        hoveredBucketKey = matchKey
                      }
                    }
                  case .ended:
                    if hoveredBucketKey != nil { hoveredBucketKey = nil }
                  }
                }
                .onTapGesture {
                  if let hoveredBucketKey {
                    if filter.pinnedDateBucket == hoveredBucketKey {
                      filter.pinnedDateBucket = nil
                    } else {
                      filter.pinnedDateBucket = hoveredBucketKey
                    }
                  }
                }
            }
          }
          .frame(height: 196)

          if let hoveredBucketKey {
            hoveredTooltip(
              bucketKey: hoveredBucketKey,
              title: labelByBucketKey[hoveredBucketKey] ?? hoveredBucketKey,
              points: data.timeSeries,
              colorMap: colorMap
            )
            .padding(8)
            .allowsHitTesting(false)
          }
        }
        .padding(.vertical, 6)

        // Compact legend
        ForgeScrollView(.horizontal, showsIndicators: false) {
          HStack(spacing: 14) {
            ForEach(seriesLabels, id: \.self) { label in
              HStack(spacing: 5) {
                Circle()
                  .fill(colorMap[label] ?? theme.semantic.accent.color)
                  .frame(width: 7, height: 7)
                Text(label)
                  .font(.system(size: 11))
                  .foregroundStyle(theme.ink.secondary.color)
              }
            }
          }
        }
      }
    }
  }

  private func barOpacity(for bucketKey: String) -> Double {
    if let pinned = filter.pinnedDateBucket {
      return bucketKey == pinned ? 1.0 : 0.28
    }
    if let hovered = hoveredBucketKey {
      return bucketKey == hovered ? 1.0 : 0.65
    }
    return 0.9
  }

  private func hoveredTooltip(
    bucketKey: String,
    title: String,
    points: [UsageTimeSeriesPoint],
    colorMap: [String: Color]
  ) -> some View {
    let bucketPoints = points
      .filter { $0.bucketKey == bucketKey && $0.value(for: chartMetric) > 0 }
      .sorted { lhs, rhs in
        let lVal = lhs.value(for: chartMetric)
        let rVal = rhs.value(for: chartMetric)
        if lVal != rVal { return lVal > rVal }
        return lhs.seriesLabel.localizedCaseInsensitiveCompare(rhs.seriesLabel) == .orderedAscending
      }
    let total = bucketPoints.reduce(0) { $0 + $1.value(for: chartMetric) }
    let topPoints = Array(bucketPoints.prefix(5))
    let remainingPoints = bucketPoints.dropFirst(5)
    let remainingTotal = remainingPoints.reduce(0) { $0 + $1.value(for: chartMetric) }

    return VStack(alignment: .leading, spacing: 5) {
      HStack(spacing: 8) {
        Text(title)
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        Text(UsageAnalyticsEngine.formatCompact(total))
          .font(.system(size: 11, weight: .medium, design: .monospaced))
          .foregroundStyle(theme.ink.secondary.color)
      }
      ForEach(topPoints) { pt in
        HStack(spacing: 6) {
          Circle()
            .fill(colorMap[pt.seriesLabel] ?? theme.semantic.accent.color)
            .frame(width: 6, height: 6)
          Text(pt.seriesLabel)
            .font(.system(size: 10.5))
            .foregroundStyle(theme.ink.secondary.color)
          Spacer(minLength: 8)
          Text(UsageAnalyticsEngine.formatCompact(pt.value(for: chartMetric)))
            .font(.system(size: 10.5, design: .monospaced))
            .foregroundStyle(theme.ink.primary.color)
        }
      }
      if !remainingPoints.isEmpty {
        HStack(spacing: 6) {
          Circle()
            .fill(theme.ink.tertiary.color)
            .frame(width: 6, height: 6)
          Text(L10n.t("usage.charts.otherSeriesCount", "\(remainingPoints.count)"))
            .font(.system(size: 10.5))
            .foregroundStyle(theme.ink.tertiary.color)
          Spacer(minLength: 8)
          Text(UsageAnalyticsEngine.formatCompact(remainingTotal))
            .font(.system(size: 10.5, design: .monospaced))
            .foregroundStyle(theme.ink.secondary.color)
        }
      }
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 8)
    .frame(minWidth: 150, maxWidth: 220)
    .forgeElevatedSurface(cornerRadius: 10)
  }

  private func orderedSeriesLabels(from points: [UsageTimeSeriesPoint]) -> [String] {
    var totals: [String: Int] = [:]
    for pt in points where pt.seriesKey != "empty" {
      totals[pt.seriesLabel, default: 0] += pt.value(for: chartMetric)
    }
    return totals.sorted { $0.value > $1.value }.map(\.key)
  }

  private func seriesColorMap(labels: [String]) -> [String: Color] {
    let palette: [Color] = [
      theme.semantic.accent.color,
      theme.semantic.running.color,
      theme.semantic.decision.color,
      theme.semantic.delivered.color,
      theme.semantic.failed.color,
      theme.ink.secondary.color,
    ]
    var map: [String: Color] = [:]
    for (idx, label) in labels.enumerated() {
      map[label] = palette[idx % palette.count]
    }
    return map
  }

}
