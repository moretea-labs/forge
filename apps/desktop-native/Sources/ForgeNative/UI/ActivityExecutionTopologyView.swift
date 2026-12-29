import SwiftUI

/// One execution branch inside an Activity topology (#649 C04/C08).
struct ActivityExecutionBranch: Identifiable, Equatable, Sendable {
  let id: String
  let taskRef: String
  let title: String
  let status: ForgeTaskStatus
  let dimensions: TaskSemanticDimensions
  let actuallyRunning: Bool
  let stageSummary: String
  let blocker: String?
  let updatedAt: String?

  init(from item: DetaillessActivityItem) {
    self.id = item.id
    self.taskRef = item.taskRef
    self.title = item.title
    self.status = item.status
    self.dimensions = item.dimensions
    self.actuallyRunning = item.actuallyRunning
    self.stageSummary = item.stageSummary
    self.blocker = item.blocker
    self.updatedAt = item.updatedAt
  }

  init(
    id: String,
    taskRef: String,
    title: String,
    status: ForgeTaskStatus,
    actuallyRunning: Bool,
    stageSummary: String,
    blocker: String? = nil,
    updatedAt: String? = nil
  ) {
    self.id = id
    self.taskRef = taskRef
    self.title = title
    self.status = status
    self.dimensions = TaskSemanticDimensions.derive(status: status, stopReason: blocker)
    self.actuallyRunning = actuallyRunning
    self.stageSummary = stageSummary
    self.blocker = blocker
    self.updatedAt = updatedAt
  }
}

/// Pure projection separating sequential runs from genuine multi-branch parallel runs.
/// Invariant (#649 C04/C08):
/// - Sequential runs (`branches.count <= 1`) NEVER draw as parallel.
/// - Single branch completion NEVER implies overall completion while other branches remain active or failed.
struct ActivityTopologySnapshot: Equatable, Sendable {
  let goalTitle: String
  let goalRef: String
  let overallStatus: ForgeTaskStatus
  let branches: [ActivityExecutionBranch]

  var isParallel: Bool {
    branches.count >= 2
  }

  var completedCount: Int {
    branches.filter { $0.status == .delivered }.count
  }

  var runningCount: Int {
    branches.filter { $0.actuallyRunning || $0.status == .running }.count
  }

  var attentionCount: Int {
    branches.filter {
      $0.blocker != nil || $0.status == .waitingDecision || $0.status == .blocked
        || $0.status == .failed
    }.count
  }

  /// Concise single-line Bot / Activity summary (e.g. "3 项并行 · 1 项完成").
  var summaryLine: String {
    guard isParallel else {
      if let single = branches.first {
        return single.blocker ?? single.stageSummary
      }
      return TaskSemanticDimensions.derive(status: overallStatus).primaryStatusLabel
    }
    var parts = [L10n.t("activityTopology.parallelCount", "\(branches.count)")]
    if completedCount > 0 {
      parts.append(L10n.t("activityTopology.completedCount", "\(completedCount)"))
    } else if runningCount > 0 {
      parts.append(L10n.t("activityTopology.inProgressCount", "\(runningCount)"))
    }
    if attentionCount > 0 {
      parts.append(L10n.t("activityTopology.needsAttentionCount", "\(attentionCount)"))
    }
    return parts.joined(separator: " · ")
  }

  static func build(
    primary: DetaillessActivityItem,
    allItems: [DetaillessActivityItem]
  ) -> ActivityTopologySnapshot {
    let siblings = parallelGroup(for: primary, in: allItems)
    let branches = siblings.map(ActivityExecutionBranch.init(from:))
    let overall = deriveOverallStatus(primary: primary.status, branches: branches)
    return ActivityTopologySnapshot(
      goalTitle: primary.title,
      goalRef: primary.taskRef,
      overallStatus: overall,
      branches: branches
    )
  }

  /// Build directly from explicit branches (used by unit tests & Bot summary bar).
  static func build(
    goalTitle: String,
    goalRef: String,
    primaryStatus: ForgeTaskStatus,
    branches: [ActivityExecutionBranch]
  ) -> ActivityTopologySnapshot {
    let overall = deriveOverallStatus(primary: primaryStatus, branches: branches)
    return ActivityTopologySnapshot(
      goalTitle: goalTitle,
      goalRef: goalRef,
      overallStatus: overall,
      branches: branches
    )
  }

  private static func parallelGroup(
    for primary: DetaillessActivityItem,
    in allItems: [DetaillessActivityItem]
  ) -> [DetaillessActivityItem] {
    if let planId = primary.currentPlanId, !planId.isEmpty {
      let samePlan = allItems.filter { $0.currentPlanId == planId }
      if samePlan.count >= 2 { return samePlan }
    }
    if primary.actuallyRunning {
      let concurrentRunning = allItems.filter { item in
        item.id == primary.id || item.actuallyRunning
          || (item.projectName != nil && item.projectName == primary.projectName
            && (item.status == .waitingDecision || item.status == .blocked))
      }
      if concurrentRunning.count >= 2 { return concurrentRunning }
    }
    return [primary]
  }

  private static func deriveOverallStatus(
    primary: ForgeTaskStatus,
    branches: [ActivityExecutionBranch]
  ) -> ForgeTaskStatus {
    guard branches.count >= 2 else { return primary }
    if branches.contains(where: { $0.status == .failed }) { return .failed }
    if branches.contains(where: { $0.status == .waitingDecision }) { return .waitingDecision }
    if branches.contains(where: { $0.status == .blocked }) { return .blocked }
    if branches.contains(where: { $0.actuallyRunning || $0.status == .running }) { return .running }
    if branches.contains(where: { $0.status == .queued }) { return .queued }
    if branches.contains(where: { $0.status == .paused }) { return .paused }
    if branches.allSatisfy({ $0.status == .delivered }) { return .delivered }
    return primary
  }
}

/// Requirement-driven spatial execution flow for Activity (#649 C04/C08):
/// - Sequential: clean vertical connected rail (never drawn as parallel).
/// - Parallel: top goal -> orthogonal fork -> side-by-side swimlanes (>= 480pt)
///   or shared left fork-bracket stacked lanes (< 480pt / 390pt narrow window).
struct ActivityExecutionTopologyView: View {
  let snapshot: ActivityTopologySnapshot
  let selectedBranchId: String
  let availableWidth: CGFloat
  let onSelectBranch: (String) -> Void

  @State private var expandedBranchIds: Set<String> = []
  @State private var collapsedBranchIds: Set<String> = []
  @Environment(\.forgeTheme) private var theme

  private var useHorizontalLanes: Bool {
    snapshot.isParallel && availableWidth >= 480
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      goalHeaderNode

      if snapshot.isParallel {
        if useHorizontalLanes {
          horizontalSwimlanes
        } else {
          narrowStackedForkLanes
        }
      } else if let only = snapshot.branches.first {
        sequentialRail(only)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }

  private var goalHeaderNode: some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 8) {
        Text(snapshot.isParallel ? L10n.t("activityTopology.parallelTarget") : L10n.t("activityTopology.executionTarget"))
          .font(.system(size: 10.5, weight: .semibold))
          .foregroundStyle(theme.ink.tertiary.color)
        Text(snapshot.goalRef)
          .font(.system(size: 10.5, design: .monospaced))
          .foregroundStyle(theme.ink.tertiary.color)
        Spacer(minLength: 6)
        ForgeStatusPill(status: snapshot.overallStatus)
      }
      Text(snapshot.goalTitle)
        .font(.system(size: 13, weight: .semibold))
        .foregroundStyle(theme.ink.primary.color)
        .fixedSize(horizontal: false, vertical: true)
      if snapshot.isParallel {
        Text(snapshot.summaryLine)
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
          .monospacedDigit()
      }
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 10)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(
      theme.surfaces.canvasOpaque.color,
      in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
        .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
    )
  }

  private func horizontalForkConnector(columnCount: Int) -> some View {
    let safeColumns = max(columnCount, 1)
    return GeometryReader { proxy in
      let totalWidth = max(proxy.size.width, 0)
      let spacing: CGFloat = 10
      let colWidth = max((totalWidth - spacing * CGFloat(safeColumns - 1)) / CGFloat(safeColumns), 0)
      let edgeInset = safeColumns > 1 ? colWidth / 2 : 0
      VStack(spacing: 0) {
        Rectangle()
          .fill(theme.strokes.hairline.color)
          .frame(width: 1, height: 12)
        if safeColumns > 1 {
          Rectangle()
            .fill(theme.strokes.hairline.color)
            .frame(height: 1)
            .padding(.horizontal, edgeInset)
        }
      }
      .frame(width: totalWidth, alignment: .center)
    }
    .frame(height: 13)
    .frame(maxWidth: .infinity)
  }

  private var branchRows: [[ActivityExecutionBranch]] {
    let maxPerRow = 3
    return stride(from: 0, to: snapshot.branches.count, by: maxPerRow).map { start in
      Array(snapshot.branches[start..<min(start + maxPerRow, snapshot.branches.count)])
    }
  }

  private var horizontalSwimlanes: some View {
    VStack(alignment: .leading, spacing: 0) {
      ForEach(Array(branchRows.enumerated()), id: \.offset) { rowIndex, row in
        if rowIndex > 0 {
          horizontalForkConnector(columnCount: row.count)
            .padding(.top, 4)
        } else {
          horizontalForkConnector(columnCount: row.count)
        }
        HStack(alignment: .top, spacing: 10) {
          ForEach(row) { branch in
            VStack(spacing: 0) {
              Rectangle()
                .fill(theme.strokes.hairline.color)
                .frame(width: 1, height: 10)
              branchLaneSurface(branch)
            }
            .frame(maxWidth: .infinity, alignment: .top)
          }
        }
      }
    }
  }

  private var narrowStackedForkLanes: some View {
    HStack(alignment: .top, spacing: 0) {
      Rectangle()
        .fill(theme.strokes.hairline.color)
        .frame(width: 1)
        .padding(.leading, 14)
        .padding(.vertical, 6)

      VStack(alignment: .leading, spacing: 8) {
        ForEach(snapshot.branches) { branch in
          HStack(alignment: .top, spacing: 0) {
            Rectangle()
              .fill(theme.strokes.hairline.color)
              .frame(width: 12, height: 1)
              .padding(.top, 18)
            branchLaneSurface(branch)
          }
        }
      }
      .padding(.top, 8)
    }
  }

  private func branchLaneSurface(_ branch: ActivityExecutionBranch) -> some View {
    let isSelected = branch.id == selectedBranchId
    let isExpanded = isSelected
      ? !collapsedBranchIds.contains(branch.id)
      : expandedBranchIds.contains(branch.id)
    let dotColor = statusColor(for: branch)

    return Button {
      if isSelected {
        if isExpanded {
          collapsedBranchIds.insert(branch.id)
          expandedBranchIds.remove(branch.id)
        } else {
          collapsedBranchIds.remove(branch.id)
          expandedBranchIds.insert(branch.id)
        }
      } else {
        onSelectBranch(branch.id)
        collapsedBranchIds.remove(branch.id)
        expandedBranchIds.insert(branch.id)
      }
    } label: {
      VStack(alignment: .leading, spacing: 6) {
        HStack(spacing: 6) {
          Circle()
            .fill(dotColor)
            .frame(width: 6, height: 6)
          Text(branch.title)
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
            .lineLimit(isExpanded ? 2 : 1)
          Spacer(minLength: 4)
          Text(branch.dimensions.primaryStatusLabel)
            .font(.system(size: 10.5, weight: .medium))
            .foregroundStyle(dotColor)
        }

        Text(branch.blocker ?? branch.stageSummary)
          .font(.system(size: 11.5))
          .foregroundStyle(
            branch.blocker != nil ? theme.semantic.decision.color : theme.ink.secondary.color
          )
          .lineLimit(isExpanded ? 4 : 2)
          .fixedSize(horizontal: false, vertical: true)

        if isExpanded {
          Text(branch.taskRef)
            .font(.system(size: 10, design: .monospaced))
            .foregroundStyle(theme.ink.tertiary.color)
        }
      }
      .padding(.horizontal, 10)
      .padding(.vertical, 9)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(
        isSelected ? theme.surfaces.card.color : theme.surfaces.canvasOpaque.color,
        in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
      )
      .overlay(
        RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
          .strokeBorder(
            isSelected ? theme.semantic.accent.color.opacity(0.45) : theme.strokes.hairline.color,
            lineWidth: isSelected ? 1 : 0.5
          )
      )
    }
    .buttonStyle(.plain)
  }

  private func sequentialRail(_ branch: ActivityExecutionBranch) -> some View {
    VStack(alignment: .leading, spacing: 0) {
      sequentialStep(
        title: L10n.t("activityTopology.stageProgress"),
        detail: branch.stageSummary,
        color: branch.actuallyRunning
          ? theme.semantic.accent.color
          : (branch.status == .delivered
            ? theme.semantic.delivered.color : theme.ink.tertiary.color),
        connectNext: true
      )
      if let blocker = branch.blocker, !blocker.isEmpty {
        sequentialStep(
          title: L10n.t("activityTopology.blockedOrPending"),
          detail: blocker,
          color: theme.semantic.decision.color,
          connectNext: false
        )
      } else {
        sequentialStep(
          title: branch.status == .delivered ? L10n.t("activityTopology.deliveredResult") : L10n.t("activityTopology.pendingDelivery"),
          detail: branch.status == .delivered ? L10n.t("activityTopology.outputSynced") : L10n.t("activityTopology.sequentialProgressing"),
          color: branch.status == .delivered
            ? theme.semantic.delivered.color : theme.ink.tertiary.color,
          connectNext: false
        )
      }
    }
    .padding(.top, 8)
    .padding(.leading, 10)
  }

  private func sequentialStep(
    title: String,
    detail: String,
    color: Color,
    connectNext: Bool
  ) -> some View {
    HStack(alignment: .top, spacing: 10) {
      VStack(spacing: 0) {
        Circle()
          .fill(color)
          .frame(width: 7, height: 7)
          .padding(.top, 4)
        if connectNext {
          Rectangle()
            .fill(theme.strokes.hairline.color)
            .frame(width: 1, height: 26)
            .padding(.top, 3)
        }
      }
      VStack(alignment: .leading, spacing: 2) {
        Text(title)
          .font(.system(size: 11.5, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        Text(detail)
          .font(.system(size: 11.5))
          .foregroundStyle(theme.ink.secondary.color)
          .fixedSize(horizontal: false, vertical: true)
      }
      .padding(.bottom, connectNext ? 10 : 0)
    }
  }

  private func statusColor(for branch: ActivityExecutionBranch) -> Color {
    if branch.status == .failed { return theme.semantic.failed.color }
    if branch.blocker != nil || branch.status == .waitingDecision || branch.status == .blocked {
      return theme.semantic.decision.color
    }
    if branch.status == .delivered { return theme.semantic.delivered.color }
    if branch.actuallyRunning || branch.status == .running { return theme.semantic.accent.color }
    return theme.ink.tertiary.color
  }
}
