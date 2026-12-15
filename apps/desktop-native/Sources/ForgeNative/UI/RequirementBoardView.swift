import SwiftUI

enum RequirementViewMode: String, CaseIterable, Identifiable {
  case tree = "列表"
  case board = "看板"
  case canvas = "画布"
  var id: String { rawValue }
}

struct RequirementDisplayItem: Identifiable {
  let id: String
  let record: ForgeRecord
  let activity: DetaillessActivityItem?
  let status: ForgeTaskStatus
  let childCount: Int
  let planCount: Int

  var summaryText: String {
    activity?.blocker ?? activity?.stageSummary ?? record.progressSummary ?? ""
  }
}

private enum RequirementBoardColumn: String, CaseIterable, Identifiable {
  case backlog = "待规划"
  case running = "推进中"
  case attention = "待确认"
  case delivered = "已交付"

  var id: String { rawValue }

  var statusTone: ForgeTaskStatus {
    switch self {
    case .backlog: return .idleRequirement
    case .running: return .running
    case .attention: return .waitingDecision
    case .delivered: return .delivered
    }
  }

  static func column(for status: ForgeTaskStatus) -> RequirementBoardColumn {
    switch status {
    case .running, .queued: return .running
    case .waitingDecision, .blocked, .failed, .paused: return .attention
    case .delivered: return .delivered
    case .idleRequirement, .cancelled, .unknown: return .backlog
    }
  }
}

struct RequirementKanbanBoardView: View {
  let items: [RequirementDisplayItem]
  let onInspect: (RequirementDisplayItem) -> Void
  let onOpenActivity: (String) -> Void
  let onContinueInBot: (RequirementDisplayItem) -> Void

  @Environment(\.forgeTheme) private var theme

  private var grouped: [RequirementBoardColumn: [RequirementDisplayItem]] {
    Dictionary(grouping: items) { RequirementBoardColumn.column(for: $0.status) }
  }

  var body: some View {
    ScrollView(.horizontal, showsIndicators: false) {
      HStack(alignment: .top, spacing: 14) {
        ForEach(RequirementBoardColumn.allCases) { column in
          let colItems = grouped[column] ?? []
          boardColumnView(column: column, items: colItems)
        }
      }
      .padding(.vertical, 4)
    }
  }

  private func boardColumnView(
    column: RequirementBoardColumn,
    items: [RequirementDisplayItem]
  ) -> some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 7) {
        ForgeStatusDot(status: column.statusTone, size: 7)
        Text(column.rawValue)
          .font(.system(size: 12.5, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        Text("\(items.count)")
          .font(.system(size: 11, design: .monospaced))
          .foregroundStyle(theme.ink.tertiary.color)
        Spacer()
      }
      .padding(.horizontal, 4)

      if items.isEmpty {
        Text("暂无")
          .font(.system(size: 12))
          .foregroundStyle(theme.ink.tertiary.color)
          .frame(maxWidth: .infinity, minHeight: 72, alignment: .center)
          .background(
            theme.surfaces.canvasRecessed.color.opacity(0.45),
            in: RoundedRectangle(cornerRadius: 12, style: .continuous)
          )
      } else {
        LazyVStack(spacing: 8) {
          ForEach(items) { item in
            boardCard(item)
          }
        }
      }
    }
    .frame(width: 248, alignment: .topLeading)
    .padding(10)
    .background(
      theme.surfaces.canvasRecessed.color.opacity(0.42),
      in: RoundedRectangle(cornerRadius: 14, style: .continuous)
    )
  }

  private func boardCard(_ item: RequirementDisplayItem) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(alignment: .top, spacing: 6) {
        Text(item.record.title)
          .font(.system(size: 13, weight: .medium))
          .foregroundStyle(theme.ink.primary.color)
          .lineLimit(2)
          .fixedSize(horizontal: false, vertical: true)
        Spacer(minLength: 4)
        if let priority = item.record.priority, !priority.isEmpty {
          ForgeMetaBadge(text: priority.uppercased(), tone: .neutral)
        }
      }

      if !item.summaryText.isEmpty {
        Text(item.summaryText)
          .font(.system(size: 11.5))
          .foregroundStyle(
            item.activity?.blocker != nil
              ? theme.semantic.decision.color : theme.ink.secondary.color
          )
          .lineLimit(2)
      }

      HStack(spacing: 8) {
        if item.childCount > 0 {
          Text("\(item.childCount) 子需求")
            .font(.system(size: 10.5))
            .foregroundStyle(theme.ink.tertiary.color)
        }
        if item.planCount > 0 {
          Text("\(item.planCount) 计划")
            .font(.system(size: 10.5))
            .foregroundStyle(theme.ink.tertiary.color)
        }
        if let assignee = item.record.assignee, !assignee.isEmpty {
          Text(assignee)
            .font(.system(size: 10.5))
            .foregroundStyle(theme.ink.tertiary.color)
            .lineLimit(1)
        }
        Spacer()
        ForgeFlatIconButton(systemName: "waveform.path.ecg", helpText: "查看活动") {
          onOpenActivity(item.activity?.id ?? item.record.recordId)
        }
        ForgeFlatIconButton(systemName: "arrow.up.right", helpText: "让 Bot 推进") {
          onContinueInBot(item)
        }
      }
    }
    .padding(11)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(
      theme.surfaces.card.color, in: RoundedRectangle(cornerRadius: 11, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: 11, style: .continuous)
        .strokeBorder(theme.strokes.hairline.color.opacity(0.65), lineWidth: 0.5)
    )
    .contentShape(RoundedRectangle(cornerRadius: 11, style: .continuous))
    .onTapGesture {
      onInspect(item)
    }
  }
}

struct RequirementDetailSheet: View {
  let item: RequirementDisplayItem
  let onOpenActivity: (String) -> Void
  let onContinueInBot: (RequirementDisplayItem) -> Void

  @Environment(\.dismiss) private var dismiss
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      HStack(alignment: .top, spacing: 10) {
        VStack(alignment: .leading, spacing: 4) {
          HStack(spacing: 8) {
            ForgeStatusPill(status: item.status)
            if let priority = item.record.priority, !priority.isEmpty {
              ForgeMetaBadge(text: priority.uppercased(), tone: .neutral)
            }
            if let assignee = item.record.assignee, !assignee.isEmpty {
              ForgeMetaBadge(text: assignee, tone: .neutral)
            }
          }
          Text(item.record.title)
            .font(.system(size: 16, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
        }
        Spacer()
        Button("关闭") { dismiss() }
          .buttonStyle(.forgeGhost)
      }

      if !item.summaryText.isEmpty {
        Text(item.summaryText)
          .font(.system(size: 12.5))
          .foregroundStyle(theme.ink.secondary.color)
          .fixedSize(horizontal: false, vertical: true)
      }

      HStack(spacing: 12) {
        Text("子需求：\(item.childCount)")
          .font(.system(size: 11.5))
          .foregroundStyle(theme.ink.tertiary.color)
        Text("关联计划：\(item.planCount)")
          .font(.system(size: 11.5))
          .foregroundStyle(theme.ink.tertiary.color)
        Spacer()
      }

      HStack {
        Button("查看活动") {
          dismiss()
          onOpenActivity(item.activity?.id ?? item.record.recordId)
        }
        .buttonStyle(.forgeSecondary)
        Spacer()
        Button("让 Bot 推进") {
          dismiss()
          onContinueInBot(item)
        }
        .buttonStyle(.forgePrimary)
      }
    }
    .padding(20)
    .frame(width: 460)
  }
}
