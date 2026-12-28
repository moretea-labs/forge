import SwiftUI

enum RequirementViewMode: String, CaseIterable, Identifiable {
  case tree, board, canvas
  var id: String { rawValue }
  var title: String { L10n.t("enum.requirementViewMode.\(rawValue)") }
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

  static func localizedPriorityLabel(_ raw: String) -> String {
    switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
    case "urgent":
      return L10n.t("createRequirement.priorityUrgent")
    case "high":
      return L10n.t("createRequirement.priorityHigh")
    case "normal", "medium":
      return L10n.t("createRequirement.priorityMedium")
    case "low":
      return L10n.t("createRequirement.priorityLow")
    default:
      return raw.uppercased()
    }
  }
}

private enum RequirementBoardColumn: String, CaseIterable, Identifiable {
  case backlog, running, attention, delivered

  var id: String { rawValue }
  var title: String { L10n.t("enum.requirementBoardColumn.\(rawValue)") }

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
  var availableWidth: CGFloat = 0
  let onInspect: (RequirementDisplayItem) -> Void
  let onOpenActivity: (String) -> Void
  let onContinueInBot: (RequirementDisplayItem) -> Void

  @Environment(\.forgeTheme) private var theme

  private var grouped: [RequirementBoardColumn: [RequirementDisplayItem]] {
    Dictionary(grouping: items) { RequirementBoardColumn.column(for: $0.status) }
  }

  private var columnWidth: CGFloat {
    let count = CGFloat(RequirementBoardColumn.allCases.count)
    let spacing: CGFloat = 14
    let totalSpacing = spacing * max(count - 1, 0)
    guard availableWidth > 0 else { return 268 }
    return max(268, floor((availableWidth - totalSpacing) / count))
  }

  var body: some View {
    ForgeScrollView(.horizontal, showsIndicators: false) {
      HStack(alignment: .top, spacing: 14) {
        ForEach(RequirementBoardColumn.allCases) { column in
          let colItems = grouped[column] ?? []
          boardColumnView(column: column, items: colItems, width: columnWidth)
        }
      }
      .padding(.vertical, 4)
    }
  }

  private func boardColumnView(
    column: RequirementBoardColumn,
    items: [RequirementDisplayItem],
    width: CGFloat
  ) -> some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 7) {
        ForgeStatusDot(status: column.statusTone, size: 7)
        Text(column.title)
          .font(.system(size: 12.5, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        Text("\(items.count)")
          .font(.system(size: 11, design: .monospaced))
          .foregroundStyle(theme.ink.tertiary.color)
        Spacer()
      }
      .padding(.horizontal, 4)

      if items.isEmpty {
        Text(L10n.t("requirementBoard.none"))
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
    .padding(10)
    .frame(width: width, alignment: .topLeading)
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
        if item.record.reconcileRequired {
          ForgeMetaBadge(text: L10n.t("requirementDetail.reconcileBadge"), tone: .caution)
        } else if let priority = item.record.priority, !priority.isEmpty {
          ForgeMetaBadge(
            text: RequirementDisplayItem.localizedPriorityLabel(priority), tone: .neutral)
        }
      }

      if item.record.triageStage == "inbox"
        || item.record.origin == "bot_discovery"
        || item.record.origin == "acceptance_blocker"
        || (item.record.journeyTag?.isEmpty == false)
        || item.record.verificationState == "awaiting_verification"
        || item.record.verificationState == "verified"
        || RequirementFunnelFilter.isDeferred(item.record.deferredUntil)
      {
        RequirementFunnelBadges(
          origin: item.record.origin,
          triageStage: item.record.triageStage,
          journeyTag: item.record.journeyTag,
          verificationState: item.record.verificationState,
          deferredUntil: item.record.deferredUntil,
          deferReason: item.record.deferReason
        )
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
          Text(L10n.t("requirementBoard.subtasksCount", "\(item.childCount)"))
            .font(.system(size: 10.5))
            .foregroundStyle(theme.ink.tertiary.color)
        }
        if item.planCount > 0 {
          Text(L10n.t("requirementBoard.plansCount", "\(item.planCount)"))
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
        ForgeFlatIconButton(
          systemName: "waveform.path.ecg", helpText: L10n.t("agentActivityStrip.viewActivity")
        ) {
          onOpenActivity(item.activity?.id ?? item.record.recordId)
        }
        ForgeFlatIconButton(
          systemName: "arrow.up.right", helpText: L10n.t("requirementBoard.advanceWithBot")
        ) {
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
