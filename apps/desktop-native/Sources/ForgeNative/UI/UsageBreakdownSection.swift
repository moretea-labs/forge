import SwiftUI

// MARK: - Two-Column Distribution Charts

struct UsageBreakdownSection: View {
  let data: UsageAnalyticsSnapshot
  let threads: [ChatThread]
  let projects: [ForgeProject]
  @Binding var distributionMode: UsageDimension
  @Binding var breakdownDimension: UsageDimension
  @Binding var filter: UsageFilterState
  @Binding var expandedRowIds: Set<String>
  @State private var showAllDistributionRows = false
  @State private var showAllProjectRows = false
  @State private var expandedChildrenRowIds: Set<String> = []
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private static let collapsedDistributionLimit = 5
  private static let collapsedProjectLimit = 6
  private static let collapsedChildLimit = 8

  var body: some View {
    VStack(alignment: .leading, spacing: 28) {
      distributionBody
      projectDistributionBody
      breakdownBody
    }
    .onChange(of: distributionMode) { _ in
      showAllDistributionRows = false
    }
    .onChange(of: breakdownDimension) { _ in
      expandedChildrenRowIds.removeAll()
    }
  }

  private var distributionBody: some View {
    HStack(alignment: .top, spacing: 32) {
      // Left: Work Mode & Auto Routing Distribution
      VStack(alignment: .leading, spacing: 12) {
        HStack {
          Text(L10n.t("usage.breakdown.workModeDistribution"))
            .font(.system(size: 13.5, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          Spacer()
          if data.autoRoutedMessages > 0 {
            ForgeMetaBadge(
              text: String(format: "Auto %.0f%%", data.autoRoutedShare * 100.0),
              tone: .positive,
              showDot: true
            )
          }
        }

        if data.workModeRows.isEmpty {
          ForgeInlineEmptyNotice(L10n.t("usage.breakdown.noWorkModeRecords"))
        } else {
          // Segmented proportion bar
          GeometryReader { geo in
            HStack(spacing: 2) {
              ForEach(Array(data.workModeRows.enumerated()), id: \.element.id) { idx, row in
                let width = max(6, geo.size.width * CGFloat(row.share))
                RoundedRectangle(cornerRadius: 3, style: .continuous)
                  .fill(modeColor(for: row.id, index: idx))
                  .frame(width: width)
              }
            }
          }
          .frame(height: 8)
          .clipShape(Capsule())

          VStack(spacing: 8) {
            ForEach(Array(data.workModeRows.enumerated()), id: \.element.id) { idx, row in
              Button {
                if let mode = UsageWorkMode(rawValue: row.id) {
                  filter.workMode = (filter.workMode == mode) ? nil : mode
                }
              } label: {
                HStack(spacing: 8) {
                  Circle()
                    .fill(modeColor(for: row.id, index: idx))
                    .frame(width: 7, height: 7)
                  Text(row.title)
                    .font(.system(size: 12))
                    .foregroundStyle(theme.ink.primary.color)
                  Spacer()
                  Text(L10n.t("usage.breakdown.callsCount", "\(row.messages)"))
                    .font(.system(size: 11))
                    .foregroundStyle(theme.ink.secondary.color)
                  Text(
                    row.tokens > 0
                      ? UsageAnalyticsEngine.formatCompact(row.tokens)
                      : String(format: "%.0f%%", row.share * 100.0)
                  )
                  .font(.system(size: 11, design: .monospaced))
                  .foregroundStyle(theme.ink.tertiary.color)
                  .frame(minWidth: 46, alignment: .trailing)
                }
                .contentShape(Rectangle())
              }
              .buttonStyle(.plain)
            }
          }
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)

      // Right: Provider / Model / Bot Distribution Bar Chart
      VStack(alignment: .leading, spacing: 12) {
        HStack {
          Text(L10n.t("usage.breakdown.rankingTitle", "\(distributionMode.title)"))
            .font(.system(size: 13.5, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          Spacer()
          HStack(spacing: 2) {
            ForEach([UsageDimension.provider, .model, .bot]) { dim in
              let active = distributionMode == dim
              Button {
                distributionMode = dim
              } label: {
                Text(dim.title)
                  .font(.system(size: 11, weight: active ? .medium : .regular))
                  .foregroundStyle(active ? theme.ink.primary.color : theme.ink.secondary.color)
                  .padding(.horizontal, 7)
                  .frame(height: 21)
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
        }

        let rows = data.rows(for: distributionMode)
        if rows.isEmpty {
          ForgeInlineEmptyNotice(L10n.t("usage.breakdown.noCategoryDistributionData", "\(distributionMode.title)"))
        } else {
          let visibleRows =
            showAllDistributionRows
            ? rows
            : Array(rows.prefix(Self.collapsedDistributionLimit))
          VStack(alignment: .leading, spacing: 9) {
            ForEach(Array(visibleRows.enumerated()), id: \.element.id) { _, row in
              Button {
                applyDistributionTap(row: row, dimension: distributionMode)
              } label: {
                VStack(alignment: .leading, spacing: 4) {
                  HStack {
                    Text(row.title)
                      .font(
                        .system(
                          size: 12, design: distributionMode == .model ? .monospaced : .default)
                      )
                      .foregroundStyle(theme.ink.primary.color)
                      .lineLimit(1)
                    Spacer()
                    Text(L10n.t("usage.breakdown.callsCount", "\(row.messages)"))
                      .font(.system(size: 11))
                      .foregroundStyle(theme.ink.secondary.color)
                    if row.tokens > 0 {
                      Text(UsageAnalyticsEngine.formatCompact(row.tokens))
                        .font(.system(size: 11, design: .monospaced))
                        .foregroundStyle(theme.ink.tertiary.color)
                    }
                  }
                  GeometryReader { barGeo in
                    ZStack(alignment: .leading) {
                      Capsule().fill(theme.surfaces.canvasRecessed.color)
                      Capsule()
                        .fill(theme.semantic.accent.color.opacity(0.78))
                        .frame(width: max(6, barGeo.size.width * CGFloat(row.share)))
                    }
                  }
                  .frame(height: 4)
                }
                .contentShape(Rectangle())
              }
              .buttonStyle(.plain)
            }
            if rows.count > Self.collapsedDistributionLimit {
              expandToggleButton(
                isExpanded: showAllDistributionRows,
                totalCount: rows.count
              ) {
                withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
                  showAllDistributionRows.toggle()
                }
              }
            }
          }
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading)
    }
  }

  private func modeColor(for modeId: String, index: Int) -> Color {
    switch UsageWorkMode(rawValue: modeId) {
    case .autoRoute: return theme.semantic.running.color
    case .botMode: return theme.semantic.accent.color
    case .agentMode: return theme.semantic.decision.color
    case .preferencePin: return theme.semantic.delivered.color
    case .none:
      return index == 0 ? theme.semantic.accent.color : theme.ink.secondary.color
    }
  }

  private func applyDistributionTap(row: UsageBreakdownRow, dimension: UsageDimension) {
    switch dimension {
    case .provider:
      filter.provider = (filter.provider == row.title) ? nil : row.title
    case .model:
      filter.model = (filter.model == row.title) ? nil : row.title
    case .bot:
      filter.botId = (filter.botId == row.id) ? nil : row.id
    case .workMode:
      if let mode = UsageWorkMode(rawValue: row.id) {
        filter.workMode = (filter.workMode == mode) ? nil : mode
      }
    case .date:
      filter.pinnedDateBucket = (filter.pinnedDateBucket == row.id) ? nil : row.id
    }
  }

  // MARK: - Multi-Dimensional Breakdown Table

  private struct ProjectUsageRow: Identifiable {
    let id: String
    let name: String
    let count: Int
    let tokens: Int
    let missing: Int
  }

  private func computeProjectRows() -> [ProjectUsageRow] {
    let projectNameByRepoId = Dictionary(
      projects.map { ($0.repoId, $0.displayName) },
      uniquingKeysWith: { first, _ in first }
    )
    var accByRepo: [String: (count: Int, tokens: Int, missing: Int)] = [:]
    for thread in threads {
      let key = thread.repoId ?? ""
      var acc = accByRepo[key] ?? (0, 0, 0)
      acc.count += 1
      for msg in thread.messages where msg.role == "assistant" {
        if let usage = msg.usage {
          acc.tokens += usage.totalTokens
        } else {
          acc.missing += 1
        }
      }
      accByRepo[key] = acc
    }
    return accByRepo.map { repoId, acc in
      let name = repoId.isEmpty ? L10n.t("workspace.readiness.noProjectBound") : (projectNameByRepoId[repoId] ?? repoId)
      return ProjectUsageRow(
        id: repoId, name: name, count: acc.count, tokens: acc.tokens, missing: acc.missing)
    }.sorted { $0.tokens > $1.tokens }
  }

  private var projectDistributionBody: some View {
    let projectRows = computeProjectRows()
    let totalReceipts = data.receiptMessages
    let missingReceipts = max(0, data.assistantMessages - totalReceipts)

    return VStack(alignment: .leading, spacing: 10) {
      HStack {
        Text(L10n.t("usage.breakdown.projectUsageDistribution"))
          .font(.system(size: 13.5, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        Spacer()
        Text(L10n.t("usage.breakdown.receiptCoverageSummary", "\(totalReceipts)", "\(data.assistantMessages)", "\(missingReceipts)"))
          .font(.system(size: 11))
          .foregroundStyle(theme.ink.tertiary.color)
      }
      if projectRows.isEmpty {
        ForgeInlineEmptyNotice(L10n.t("usage.breakdown.noProjectUsageData"))
      } else {
        let visibleProjectRows =
          showAllProjectRows
          ? projectRows
          : Array(projectRows.prefix(Self.collapsedProjectLimit))
        ForgeListContainer {
          ForEach(Array(visibleProjectRows.enumerated()), id: \.element.id) { idx, row in
            HStack(spacing: 10) {
              Text(row.name)
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(theme.ink.primary.color)
                .lineLimit(1)
              Spacer()
              if row.missing > 0 {
                ForgeMetaBadge(text: L10n.t("usage.breakdown.withoutUsageReceiptCount", "\(row.missing)"), tone: .caution)
              }
              Text(L10n.t("usage.breakdown.sessionsCount", "\(row.count)"))
                .font(.system(size: 11))
                .foregroundStyle(theme.ink.tertiary.color)
              Text(row.tokens > 0 ? UsageAnalyticsEngine.formatCompact(row.tokens) : "—")
                .font(.system(size: 11.5, weight: .medium, design: .monospaced))
                .foregroundStyle(theme.ink.secondary.color)
                .frame(minWidth: 56, alignment: .trailing)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            if idx < visibleProjectRows.count - 1 {
              Divider().opacity(0.35)
            }
          }
        }
        if projectRows.count > Self.collapsedProjectLimit {
          expandToggleButton(
            isExpanded: showAllProjectRows,
            totalCount: projectRows.count
          ) {
            withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
              showAllProjectRows.toggle()
            }
          }
        }
      }
    }
  }

  private var breakdownBody: some View {
    let rows = data.rows(for: breakdownDimension)
    return VStack(alignment: .leading, spacing: 12) {
      HStack {
        Text(L10n.t("usage.breakdown.multiDimensionalDetails"))
          .font(.system(size: 13.5, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        Spacer()
        HStack(spacing: 2) {
          ForEach(UsageDimension.allCases) { dim in
            let active = breakdownDimension == dim
            Button {
              breakdownDimension = dim
            } label: {
              Text(dim.breakdownLabel)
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
      }

      if rows.isEmpty {
        ForgeInlineEmptyNotice(L10n.t("usage.breakdown.noMatchingDetails"))
      } else {
        ForgeListContainer {
          ForEach(Array(rows.enumerated()), id: \.element.id) { idx, row in
            breakdownRowView(row: row, showDivider: idx < rows.count - 1)
          }
        }
      }
    }
  }

  private func breakdownRowView(row: UsageBreakdownRow, showDivider: Bool) -> some View {
    let isExpanded = Binding<Bool>(
      get: { expandedRowIds.contains(row.id) },
      set: { next in
        if next {
          expandedRowIds.insert(row.id)
        } else {
          expandedRowIds.remove(row.id)
        }
      }
    )
    return ForgeDisclosureRow(
      isExpanded: isExpanded,
      showDivider: showDivider,
      summary: {
        breakdownRowSummary(row: row)
      },
      detail: {
        breakdownRowDetail(row: row)
      }
    )
  }

  private func breakdownRowSummary(row: UsageBreakdownRow) -> some View {
    let tokenText =
      row.tokens > 0 ? "\(UsageAnalyticsEngine.formatCompact(row.tokens)) tok" : L10n.t("settings.usage.notReported")
    return HStack(spacing: 10) {
      ForgeIcon(systemName: row.iconSystemName, size: ForgeRhythm.compactIconSize)
        .foregroundStyle(theme.ink.secondary.color)
        .frame(width: 16, height: 16)
      VStack(alignment: .leading, spacing: 2) {
        Text(row.title)
          .font(
            .system(
              size: 12.5,
              weight: .medium,
              design: breakdownDimension == .model ? .monospaced : .default
            )
          )
          .foregroundStyle(theme.ink.primary.color)
          .lineLimit(1)
        Text(row.subtitle)
          .font(.system(size: 11))
          .foregroundStyle(theme.ink.tertiary.color)
          .lineLimit(1)
      }
      Spacer()
      if row.missingReceipts > 0 {
        ForgeMetaBadge(text: L10n.t("usage.breakdown.noReceiptCount", "\(row.missingReceipts)"), tone: .caution)
      }
      Text(L10n.t("usage.breakdown.callsCount", "\(row.messages)"))
        .font(.system(size: 11.5))
        .foregroundStyle(theme.ink.secondary.color)
        .frame(minWidth: 44, alignment: .trailing)
      Text(tokenText)
        .font(.system(size: 11.5, weight: .medium, design: .monospaced))
        .foregroundStyle(row.tokens > 0 ? theme.ink.primary.color : theme.ink.tertiary.color)
        .frame(minWidth: 72, alignment: .trailing)
    }
  }

  private func breakdownRowDetail(row: UsageBreakdownRow) -> some View {
    let inputStr = UsageAnalyticsEngine.formatCompact(row.inputTokens)
    let outputStr = UsageAnalyticsEngine.formatCompact(row.outputTokens)
    let shareStr = String(format: "%.1f%%", row.share * 100.0)
    return VStack(alignment: .leading, spacing: 6) {
      if row.tokens > 0 {
        Text(L10n.t("usage.breakdown.inOutShareSummary", "\(inputStr)", "\(outputStr)", "\(shareStr)"))
          .font(.system(size: 11))
          .foregroundStyle(theme.ink.tertiary.color)
      }
      let showAllChildren = expandedChildrenRowIds.contains(row.id)
      let visibleChildren =
        showAllChildren
        ? row.children
        : Array(row.children.prefix(Self.collapsedChildLimit))
      ForEach(visibleChildren) { sub in
        HStack(spacing: 8) {
          Text(sub.label)
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.secondary.color)
            .lineLimit(1)
          Spacer()
          Text(sub.detail)
            .font(.system(size: 11, design: .monospaced))
            .foregroundStyle(theme.ink.tertiary.color)
          if sub.tokens > 0 {
            Text(UsageAnalyticsEngine.formatCompact(sub.tokens))
              .font(.system(size: 11, weight: .medium, design: .monospaced))
              .foregroundStyle(theme.ink.primary.color)
              .frame(minWidth: 52, alignment: .trailing)
          }
        }
      }
      if row.children.count > Self.collapsedChildLimit {
        expandToggleButton(
          isExpanded: showAllChildren,
          totalCount: row.children.count
        ) {
          withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
            if expandedChildrenRowIds.contains(row.id) {
              expandedChildrenRowIds.remove(row.id)
            } else {
              expandedChildrenRowIds.insert(row.id)
            }
          }
        }
      }
    }
    .padding(.leading, 26)
  }

  private func expandToggleButton(
    isExpanded: Bool,
    totalCount: Int,
    action: @escaping () -> Void
  ) -> some View {
    Button(action: action) {
      HStack(spacing: 4) {
        Text(
          isExpanded
            ? L10n.t("botInspectorCapabilities.showLess")
            : L10n.t("botInspectorCapabilities.showAll", "\(totalCount)")
        )
        .font(.system(size: 11, weight: .medium))
        ForgeIcon(systemName: isExpanded ? "chevron.up" : "chevron.down", size: 9.5)
      }
      .foregroundStyle(theme.semantic.accent.color)
      .padding(.vertical, 2)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
  }
}
