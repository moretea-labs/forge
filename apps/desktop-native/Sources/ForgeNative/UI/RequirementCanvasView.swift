import SwiftUI

private struct CanvasLayoutNode: Identifiable {
  let id: String
  let item: RequirementDisplayItem
  let column: Int
  let row: Int
  let parentId: String?
  let linkedPlans: [ForgeRecord]
  let totalDescendantCount: Int
  let isCollapsed: Bool

  static let columnWidth: CGFloat = 304
  static let rowHeight: CGFloat = 154
  static let cardWidth: CGFloat = 244

  var center: CGPoint {
    let x = CGFloat(column) * Self.columnWidth + 156
    let y = CGFloat(row) * Self.rowHeight + 88
    return CGPoint(x: x, y: y)
  }
}

struct RequirementSpatialCanvasView: View {
  let records: [ForgeRecord]
  let activityByRequirementId: [String: DetaillessActivityItem]
  var focusRequirementId: String? = nil
  var onClearFocus: (() -> Void)? = nil
  let statusResolver: (ForgeRecord) -> ForgeTaskStatus
  let onInspect: (RequirementDisplayItem) -> Void
  let onOpenActivity: (String) -> Void
  let onContinueInBot: (RequirementDisplayItem) -> Void

  @StateObject private var viewport = ForgeCanvasViewportController(minZoom: 0.35, maxZoom: 2.0)
  @State private var selectedId: String?
  @State private var collapsedNodeIds: Set<String> = []
  @State private var cachedNodes: [CanvasLayoutNode]?
  @State private var didPerformInitialCamera = false
  @Environment(\.forgeTheme) private var theme

  private var layoutFingerprint: Int {
    var hasher = Hasher()
    hasher.combine(focusRequirementId)
    hasher.combine(collapsedNodeIds.count)
    for id in collapsedNodeIds.sorted() {
      hasher.combine(id)
    }
    hasher.combine(records.count)
    for rec in records {
      hasher.combine(rec.recordId)
      hasher.combine(rec.kind.rawValue)
      hasher.combine(rec.title)
      hasher.combine(rec.progressSummary)
      hasher.combine(rec.state)
      hasher.combine(rec.parentRequirementId)
      hasher.combine(rec.requirementId)
      hasher.combine(rec.observedUpdatedAt)
    }
    hasher.combine(activityByRequirementId.count)
    for (k, v) in activityByRequirementId.sorted(by: { $0.key < $1.key }) {
      hasher.combine(k)
      hasher.combine(v.status.rawValue)
      hasher.combine(v.stageSummary)
      hasher.combine(v.blocker)
      hasher.combine(v.updatedAt)
    }
    return hasher.finalize()
  }

  private func computeLayoutNodes() -> [CanvasLayoutNode] {
    let allRequirements = records.filter { $0.kind == .requirement }
    let plans = records.filter { $0.kind == .plan }
    let allReqById = Dictionary(
      allRequirements.map { ($0.recordId, $0) }, uniquingKeysWith: { first, _ in first })
    let requirements: [ForgeRecord] = {
      guard let focusId = focusRequirementId, allReqById[focusId] != nil else {
        return allRequirements
      }
      var rootId = focusId
      var seenAncestors: Set<String> = [rootId]
      while let parentId = allReqById[rootId]?.parentRequirementId,
        !parentId.isEmpty, allReqById[parentId] != nil, seenAncestors.insert(parentId).inserted
      {
        rootId = parentId
      }
      let rawChildren = Dictionary(grouping: allRequirements) { $0.parentRequirementId ?? "" }
      var familyIds: Set<String> = [rootId]
      var queue: [String] = [rootId]
      while !queue.isEmpty {
        let current = queue.removeFirst()
        for child in rawChildren[current] ?? [] where familyIds.insert(child.recordId).inserted {
          queue.append(child.recordId)
        }
      }
      return allRequirements.filter { familyIds.contains($0.recordId) }
    }()
    let reqById = Dictionary(
      requirements.map { ($0.recordId, $0) }, uniquingKeysWith: { first, _ in first })
    let plansByReq = Dictionary(grouping: plans) { $0.requirementId ?? "" }

    let childrenMap = Dictionary(grouping: requirements) { rec -> String in
      if let p = rec.parentRequirementId, !p.isEmpty, reqById[p] != nil {
        return p
      }
      return "__root__"
    }

    func countDescendants(of id: String, seen: inout Set<String>) -> Int {
      var total = 0
      for child in childrenMap[id] ?? [] where seen.insert(child.recordId).inserted {
        total += 1 + countDescendants(of: child.recordId, seen: &seen)
      }
      return total
    }

    var result: [CanvasLayoutNode] = []
    var visited: Set<String> = []
    var currentRow = 0

    func visit(_ rec: ForgeRecord, depth: Int, parentId: String?) -> Int {
      guard !visited.contains(rec.recordId) else { return currentRow }
      visited.insert(rec.recordId)

      let children = childrenMap[rec.recordId] ?? []
      let directPlans = plansByReq[rec.recordId] ?? []
      let activity = activityByRequirementId[rec.recordId]
      let item = RequirementDisplayItem(
        id: rec.recordId,
        record: rec,
        activity: activity,
        status: activity?.status ?? statusResolver(rec),
        childCount: children.count,
        planCount: directPlans.count
      )
      var seenDesc: Set<String> = [rec.recordId]
      let totalDescendants = countDescendants(of: rec.recordId, seen: &seenDesc)
      let isCollapsed = collapsedNodeIds.contains(rec.recordId) && !children.isEmpty

      let startRow = currentRow
      if children.isEmpty || isCollapsed {
        result.append(
          CanvasLayoutNode(
            id: rec.recordId,
            item: item,
            column: depth,
            row: currentRow,
            parentId: parentId,
            linkedPlans: directPlans,
            totalDescendantCount: totalDescendants,
            isCollapsed: isCollapsed
          )
        )
        currentRow += 1
        return startRow
      } else {
        var childRows: [Int] = []
        for child in children {
          childRows.append(visit(child, depth: depth + 1, parentId: rec.recordId))
        }
        let midRow: Int
        if let first = childRows.first, let last = childRows.last {
          midRow = (first + last) / 2
        } else {
          midRow = startRow
        }
        result.append(
          CanvasLayoutNode(
            id: rec.recordId,
            item: item,
            column: depth,
            row: midRow,
            parentId: parentId,
            linkedPlans: directPlans,
            totalDescendantCount: totalDescendants,
            isCollapsed: false
          )
        )
        return midRow
      }
    }

    for root in (childrenMap["__root__"] ?? []) {
      _ = visit(root, depth: 0, parentId: nil)
    }
    return result
  }

  var body: some View {
    let nodes = cachedNodes ?? computeLayoutNodes()
    let nodeById = Dictionary(nodes.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    let maxCol = max(1, (nodes.map(\.column).max() ?? 0) + 1)
    let maxRow = max(1, (nodes.map(\.row).max() ?? 0) + 1)
    let canvasSize = CGSize(
      width: max(680, CGFloat(maxCol) * CanvasLayoutNode.columnWidth + 80),
      height: max(440, CGFloat(maxRow) * CanvasLayoutNode.rowHeight + 80)
    )

    ForgeInteractiveCanvasContainer(
      controller: viewport,
      contentSize: canvasSize,
      onClearSelection: {
        withAnimation(ForgeTheme.interactiveSpring) {
          selectedId = nil
        }
      },
      onViewportReady: { _ in
        positionCamera(nodes: nodes, nodeById: nodeById, animated: false)
      },
      content: {
        ZStack(alignment: .topLeading) {
          Canvas { ctx, _ in
            let halfW = CanvasLayoutNode.cardWidth * 0.5
            for node in nodes {
              guard let parentId = node.parentId, let parent = nodeById[parentId] else { continue }
              let start = CGPoint(x: parent.center.x + halfW, y: parent.center.y)
              let end = CGPoint(x: node.center.x - halfW, y: node.center.y)
              let midX = (start.x + end.x) * 0.5
              var path = Path()
              path.move(to: start)
              path.addCurve(
                to: end,
                control1: CGPoint(x: midX, y: start.y),
                control2: CGPoint(x: midX, y: end.y)
              )
              let highlighted = selectedId == node.id || selectedId == parent.id
              ctx.stroke(
                path,
                with: .color(
                  highlighted
                    ? theme.semantic.accent.color.opacity(0.85)
                    : theme.strokes.hairline.color.opacity(0.9)
                ),
                lineWidth: highlighted ? 1.8 : 1.2
              )
            }
          }
          .frame(width: canvasSize.width, height: canvasSize.height)
          .allowsHitTesting(false)

          ForEach(nodes) { node in
            canvasNodeCard(node, isSelected: selectedId == node.id)
              .position(node.center)
          }
        }
      },
      topLeadingOverlay: {
        HStack(spacing: 8) {
          if let focusId = focusRequirementId, let focused = nodeById[focusId] {
            HStack(spacing: 6) {
              ForgeIcon(systemName: "scope", size: 11.5)
                .foregroundStyle(theme.semantic.accent.color)
              Text(L10n.t("requirementCanvas.focusSubtree", "\(focused.item.record.title)"))
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(theme.ink.primary.color)
                .lineLimit(1)
              if let onClearFocus {
                Button(L10n.t("requirementCanvas.showAll")) {
                  onClearFocus()
                }
                .buttonStyle(.forgeGhost)
              }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(theme.surfaces.cardElevated.color.opacity(0.94), in: Capsule())
            .overlay(Capsule().strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5))
          } else {
            Text(L10n.t("requirementCanvas.nodesNavigationHint", "\(nodes.count)"))
              .font(.system(size: 11))
              .foregroundStyle(theme.ink.tertiary.color)
              .padding(.horizontal, 10)
              .padding(.vertical, 5)
              .background(theme.surfaces.cardElevated.color.opacity(0.86), in: Capsule())
              .overlay(Capsule().strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5))
          }
        }
      },
      bottomCenterOverlay: {
        if let selectedId, let active = nodeById[selectedId] {
          HStack(spacing: 10) {
            ForgeStatusDot(status: active.item.status, size: 7)
            Text(active.item.record.title)
              .font(.system(size: 12.5, weight: .semibold))
              .foregroundStyle(theme.ink.primary.color)
              .lineLimit(1)
            Button(L10n.t("requirementCanvas.center")) {
              viewport.center(on: active.center, animated: true)
            }
            .buttonStyle(.forgeGhost)
            Button(L10n.t("designSystem.action.details")) {
              onInspect(active.item)
            }
            .buttonStyle(.forgeSecondary(size: .sm))
            Button(L10n.t("requirementBoard.advanceWithBot")) {
              onContinueInBot(active.item)
            }
            .buttonStyle(.forgePrimary(size: .sm))
          }
          .padding(.horizontal, 12)
          .padding(.vertical, 7)
          .background(
            theme.surfaces.cardElevated.color.opacity(0.96),
            in: RoundedRectangle(cornerRadius: 12, style: .continuous)
          )
          .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
              .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
          )
        }
      }
    )
    .onAppear {
      if selectedId == nil, let focusRequirementId { selectedId = focusRequirementId }
      if cachedNodes == nil { cachedNodes = computeLayoutNodes() }
    }
    .onChange(of: layoutFingerprint) { _ in
      cachedNodes = computeLayoutNodes()
    }
    .onChange(of: focusRequirementId) { nextFocus in
      selectedId = nextFocus
      let updated = computeLayoutNodes()
      cachedNodes = updated
      let nextMaxCol = max(1, (updated.map(\.column).max() ?? 0) + 1)
      let nextMaxRow = max(1, (updated.map(\.row).max() ?? 0) + 1)
      viewport.contentSize = CGSize(
        width: max(680, CGFloat(nextMaxCol) * CanvasLayoutNode.columnWidth + 80),
        height: max(440, CGFloat(nextMaxRow) * CanvasLayoutNode.rowHeight + 80)
      )
      let map = Dictionary(updated.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
      positionCamera(nodes: updated, nodeById: map, animated: true)
    }
  }

  private func positionCamera(
    nodes: [CanvasLayoutNode],
    nodeById: [String: CanvasLayoutNode],
    animated: Bool
  ) {
    if let focusId = focusRequirementId, let focused = nodeById[focusId] {
      selectedId = focusId
      viewport.center(on: focused.center, targetZoom: 1.0, animated: animated)
      didPerformInitialCamera = true
    } else if !didPerformInitialCamera || animated {
      viewport.fitToContent(animated: animated)
      didPerformInitialCamera = true
    }
  }

  private func canvasNodeCard(_ node: CanvasLayoutNode, isSelected: Bool) -> some View {
    let isFocused = focusRequirementId == node.id
    return VStack(alignment: .leading, spacing: 7) {
      HStack(spacing: 6) {
        ForgeStatusDot(status: node.item.status, size: 7)
        Text(node.item.record.title)
          .font(.system(size: 12.5, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
          .lineLimit(1)
        Spacer(minLength: 2)
        if node.item.record.reconcileRequired {
          ForgeMetaBadge(text: L10n.t("requirementDetail.reconcileBadge"), tone: .caution)
        }
        ForgeStatusPill(status: node.item.status)
      }

      if !node.item.summaryText.isEmpty {
        Text(node.item.summaryText)
          .font(.system(size: 11))
          .foregroundStyle(theme.ink.secondary.color)
          .lineLimit(2)
      }

      HStack(spacing: 6) {
        if !node.linkedPlans.isEmpty {
          let driftedPlan = node.item.record.specRevision.flatMap { reqSpec in
            node.linkedPlans.first { plan in
              if let basis = plan.requirementBasisSpecRevision { return basis < reqSpec }
              return false
            }.map { ($0.requirementBasisSpecRevision!, reqSpec) }
          }
          HStack(spacing: 3) {
            ForgeIcon(.fileText, size: 10.5)
            Text(L10n.t("requirementBoard.plansCount", "\(node.linkedPlans.count)"))
              .font(.system(size: 10.5))
          }
          .foregroundStyle(theme.ink.tertiary.color)
          if let (basis, reqSpec) = driftedPlan {
            ForgeMetaBadge(
              text: L10n.t("requirementDetail.planDriftBadge", "\(basis)", "\(reqSpec)"),
              tone: .caution
            )
          }
        }
        if node.item.childCount > 0 {
          Button {
            withAnimation(ForgeTheme.interactiveSpring) {
              if collapsedNodeIds.contains(node.id) {
                collapsedNodeIds.remove(node.id)
              } else {
                collapsedNodeIds.insert(node.id)
              }
            }
          } label: {
            HStack(spacing: 3) {
              ForgeIcon(node.isCollapsed ? .chevronRight : .chevronDown, size: 9.5)
              Text(
                node.isCollapsed
                  ? L10n.t("requirementCanvas.expandNode", "\(node.totalDescendantCount)")
                  : L10n.t("requirementBoard.subtasksCount", "\(node.item.childCount)")
              )
              .font(.system(size: 10.5, weight: .medium))
            }
            .foregroundStyle(
              node.isCollapsed ? theme.semantic.accent.color : theme.ink.tertiary.color
            )
            .padding(.horizontal, 5)
            .padding(.vertical, 2)
            .background(
              node.isCollapsed
                ? theme.semantic.accentSoft.color
                : theme.surfaces.canvasRecessed.color.opacity(0.65),
              in: Capsule()
            )
          }
          .buttonStyle(.plain)
          .help(node.isCollapsed ? L10n.t("requirementCanvas.expandSubtree") : L10n.t("requirementCanvas.collapseSubtree"))
        }
        Spacer()
        ForgeFlatIconButton(systemName: "waveform.path.ecg", helpText: L10n.t("agentActivityStrip.viewActivity")) {
          onOpenActivity(node.item.activity?.id ?? node.item.record.recordId)
        }
        ForgeFlatIconButton(systemName: "arrow.up.right.square", helpText: L10n.t("requirementCanvas.openDetails")) {
          selectedId = node.id
          onInspect(node.item)
        }
      }
    }
    .padding(12)
    .frame(width: CanvasLayoutNode.cardWidth, alignment: .leading)
    .background(
      isSelected ? theme.surfaces.cardElevated.color : theme.surfaces.card.color,
      in: RoundedRectangle(cornerRadius: 12, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: 12, style: .continuous)
        .strokeBorder(
          isSelected || isFocused ? theme.semantic.accent.color : theme.strokes.hairline.color,
          lineWidth: isSelected ? 1.6 : (isFocused ? 1.2 : 0.6)
        )
    )
    .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
    .onTapGesture {
      withAnimation(ForgeTheme.interactiveSpring) {
        selectedId = (selectedId == node.id) ? nil : node.id
      }
    }
  }
}
