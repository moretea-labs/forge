import SwiftUI

private struct CanvasLayoutNode: Identifiable {
  let id: String
  let item: RequirementDisplayItem
  let column: Int
  let row: Int
  let parentId: String?
  let linkedPlans: [ForgeRecord]

  var center: CGPoint {
    let x = CGFloat(column) * 280 + 145
    let y = CGFloat(row) * 136 + 76
    return CGPoint(x: x, y: y)
  }
}

struct RequirementSpatialCanvasView: View {
  let records: [ForgeRecord]
  let activityByRequirementId: [String: DetaillessActivityItem]
  var focusRequirementId: String? = nil
  let statusResolver: (ForgeRecord) -> ForgeTaskStatus
  let onInspect: (RequirementDisplayItem) -> Void
  let onOpenActivity: (String) -> Void
  let onContinueInBot: (RequirementDisplayItem) -> Void

  @State private var selectedId: String?
  @State private var zoomScale: CGFloat = 1.0
  @GestureState private var pinchScale: CGFloat = 1.0
  @State private var panOffset: CGSize = .zero
  @GestureState private var dragDelta: CGSize = .zero
  @State private var cachedNodes: [CanvasLayoutNode]?
  @Environment(\.forgeTheme) private var theme

  private var effectiveZoom: CGFloat {
    min(max(0.55, zoomScale * pinchScale), 1.6)
  }

  private var layoutFingerprint: Int {
    var hasher = Hasher()
    hasher.combine(records.count)
    for rec in records {
      hasher.combine(rec.recordId)
      hasher.combine(rec.state)
      hasher.combine(rec.parentRequirementId)
      hasher.combine(rec.observedUpdatedAt)
    }
    hasher.combine(activityByRequirementId.count)
    for (k, v) in activityByRequirementId {
      hasher.combine(k)
      hasher.combine(v.status.rawValue)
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

      let startRow = currentRow
      if children.isEmpty {
        result.append(
          CanvasLayoutNode(
            id: rec.recordId,
            item: item,
            column: depth,
            row: currentRow,
            parentId: parentId,
            linkedPlans: directPlans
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
            linkedPlans: directPlans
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
    let canvasWidth = max(680, CGFloat(maxCol) * 280 + 80)
    let canvasHeight = max(440, CGFloat(maxRow) * 136 + 80)

    ZStack(alignment: .topLeading) {
      theme.surfaces.canvasRecessed.color.opacity(0.42)

      Canvas { ctx, size in
        let step: CGFloat = 24
        let dotColor = theme.ink.tertiary.color.opacity(0.18)
        var x: CGFloat = 12
        while x < size.width {
          var y: CGFloat = 12
          while y < size.height {
            ctx.fill(
              Path(ellipseIn: CGRect(x: x, y: y, width: 1.5, height: 1.5)), with: .color(dotColor))
            y += step
          }
          x += step
        }
      }

      ZStack(alignment: .topLeading) {
        Canvas { ctx, _ in
          for node in nodes {
            guard let parentId = node.parentId, let parent = nodeById[parentId] else { continue }
            let start = CGPoint(x: parent.center.x + 114, y: parent.center.y)
            let end = CGPoint(x: node.center.x - 114, y: node.center.y)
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
                  ? theme.semantic.accent.color.opacity(0.8)
                  : theme.strokes.hairline.color.opacity(0.9)
              ),
              lineWidth: highlighted ? 1.8 : 1.2
            )
          }
        }
        .frame(width: canvasWidth, height: canvasHeight)

        ForEach(nodes) { node in
          canvasNodeCard(node, isSelected: selectedId == node.id)
            .position(node.center)
        }
      }
      .frame(width: canvasWidth, height: canvasHeight)
      .scaleEffect(effectiveZoom, anchor: .topLeading)
      .offset(x: panOffset.width + dragDelta.width, y: panOffset.height + dragDelta.height)

      HStack(spacing: 4) {
        ForgeFlatIconButton(systemName: "minus", helpText: "缩小") {
          zoomScale = max(0.55, zoomScale - 0.15)
        }
        Text("\(Int(round(effectiveZoom * 100)))%")
          .font(.system(size: 11, design: .monospaced))
          .foregroundStyle(theme.ink.secondary.color)
          .frame(width: 40)
        ForgeFlatIconButton(systemName: "plus", helpText: "放大") {
          zoomScale = min(1.6, zoomScale + 0.15)
        }
        ForgeFlatIconButton(systemName: "arrow.counterclockwise", helpText: "重置视图") {
          withAnimation(ForgeTheme.interactiveSpring) {
            zoomScale = 1.0
            panOffset = .zero
          }
        }
      }
      .padding(.horizontal, 8)
      .padding(.vertical, 4)
      .background(theme.surfaces.card.color.opacity(0.92), in: Capsule())
      .overlay(Capsule().strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5))
      .padding(12)

      if let selectedId, let active = nodeById[selectedId] {
        VStack {
          Spacer()
          HStack(spacing: 10) {
            ForgeStatusDot(status: active.item.status, size: 7)
            Text(active.item.record.title)
              .font(.system(size: 12.5, weight: .semibold))
              .foregroundStyle(theme.ink.primary.color)
              .lineLimit(1)
            Spacer(minLength: 8)
            Button("详情") {
              onInspect(active.item)
            }
            .buttonStyle(.forgeSecondary)
            Button("让 Bot 推进") {
              onContinueInBot(active.item)
            }
            .buttonStyle(.forgePrimary)
          }
          .padding(.horizontal, 14)
          .padding(.vertical, 10)
          .background(
            theme.surfaces.card.color.opacity(0.96),
            in: RoundedRectangle(cornerRadius: 12, style: .continuous)
          )
          .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
              .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
          )
          .padding(12)
        }
      }
    }
    .frame(minHeight: 460, maxHeight: 580)
    .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 16, style: .continuous)
        .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
    )
    .gesture(
      DragGesture()
        .updating($dragDelta) { val, state, _ in
          state = val.translation
        }
        .onEnded { val in
          panOffset.width += val.translation.width
          panOffset.height += val.translation.height
        }
    )
    .simultaneousGesture(
      MagnificationGesture()
        .updating($pinchScale) { value, state, _ in
          state = value
        }
        .onEnded { value in
          zoomScale = min(max(0.55, zoomScale * value), 1.6)
        }
    )
    .onAppear {
      if selectedId == nil, let focusRequirementId { selectedId = focusRequirementId }
      if cachedNodes == nil { cachedNodes = computeLayoutNodes() }
    }
    .onChange(of: layoutFingerprint) { _ in
      cachedNodes = computeLayoutNodes()
    }
  }

  private func canvasNodeCard(_ node: CanvasLayoutNode, isSelected: Bool) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 6) {
        ForgeStatusDot(status: node.item.status, size: 7)
        Text(node.item.record.title)
          .font(.system(size: 12.5, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
          .lineLimit(1)
        Spacer(minLength: 2)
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
          HStack(spacing: 3) {
            ForgeIcon(.fileText, size: 10.5)
            Text("\(node.linkedPlans.count) 计划")
              .font(.system(size: 10.5))
          }
          .foregroundStyle(theme.ink.tertiary.color)
        }
        if node.item.childCount > 0 {
          Text("\(node.item.childCount) 子任务")
            .font(.system(size: 10.5))
            .foregroundStyle(theme.ink.tertiary.color)
        }
        Spacer()
        ForgeFlatIconButton(systemName: "waveform.path.ecg", helpText: "查看活动") {
          onOpenActivity(node.item.activity?.id ?? node.item.record.recordId)
        }
      }
    }
    .padding(11)
    .frame(width: 228, alignment: .leading)
    .background(
      theme.surfaces.card.color, in: RoundedRectangle(cornerRadius: 12, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: 12, style: .continuous)
        .strokeBorder(
          isSelected ? theme.semantic.accent.color : theme.strokes.hairline.color,
          lineWidth: isSelected ? 1.5 : 0.6
        )
    )
    .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
    .onTapGesture(count: 2) {
      selectedId = node.id
      onInspect(node.item)
    }
    .onTapGesture {
      withAnimation(ForgeTheme.interactiveSpring) {
        selectedId = (selectedId == node.id) ? nil : node.id
      }
    }
  }
}
