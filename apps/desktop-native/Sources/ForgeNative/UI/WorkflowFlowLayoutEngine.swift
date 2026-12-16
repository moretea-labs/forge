import SwiftUI

/// Positioned node in a 2D workflow flowchart canvas.
struct WorkflowPositionedNode: Identifiable, Equatable {
  let node: WorkflowGraphNodeSpec
  let column: Int
  let row: Int
  let center: CGPoint

  var id: String { node.id }
}

/// Pure topological layered layout engine for `WorkflowGraphSpec` (left-to-right columns).
enum WorkflowFlowLayoutEngine {
  static let nodeWidth: CGFloat = 204
  static let nodeHeight: CGFloat = 78
  static let horizontalGap: CGFloat = 76
  static let verticalGap: CGFloat = 32
  static let canvasPadding: CGFloat = 44

  static func layout(_ graph: WorkflowGraphSpec) -> (
    nodes: [WorkflowPositionedNode], canvasSize: CGSize
  ) {
    guard !graph.nodes.isEmpty else {
      return ([], CGSize(width: 420, height: 240))
    }

    let nodeIds = graph.nodes.map(\.nodeId)
    let nodeSet = Set(nodeIds)
    var inDegree: [String: Int] = Dictionary(
      nodeIds.map { ($0, 0) }, uniquingKeysWith: { first, _ in first })
    var outgoing: [String: [String]] = [:]

    for edge in graph.edges
    where nodeSet.contains(edge.from) && nodeSet.contains(edge.to) && edge.from != edge.to {
      outgoing[edge.from, default: []].append(edge.to)
      inDegree[edge.to, default: 0] += 1
    }

    var depth: [String: Int] = [:]
    var queue = nodeIds.filter { (inDegree[$0] ?? 0) == 0 }
    if queue.isEmpty, let first = nodeIds.first {
      queue = [first]
    }
    for id in queue {
      depth[id] = 0
    }

    var head = 0
    while head < queue.count {
      let current = queue[head]
      head += 1
      let currentDepth = depth[current] ?? 0
      for next in outgoing[current] ?? [] {
        let candidate = currentDepth + 1
        if candidate > (depth[next] ?? -1) && candidate <= nodeIds.count {
          depth[next] = candidate
          queue.append(next)
        }
      }
    }

    for id in nodeIds where depth[id] == nil {
      depth[id] = 0
    }

    var columns: [Int: [WorkflowGraphNodeSpec]] = [:]
    for node in graph.nodes {
      let col = depth[node.nodeId] ?? 0
      columns[col, default: []].append(node)
    }

    let maxCol = columns.keys.max() ?? 0
    let maxRows = columns.values.map(\.count).max() ?? 1
    let totalHeight = max(
      260,
      canvasPadding * 2 + CGFloat(maxRows) * nodeHeight + CGFloat(max(0, maxRows - 1)) * verticalGap
    )
    let totalWidth = max(
      480,
      canvasPadding * 2 + CGFloat(maxCol + 1) * nodeWidth + CGFloat(maxCol) * horizontalGap
    )

    var positioned: [WorkflowPositionedNode] = []
    for col in 0...maxCol {
      let items = columns[col] ?? []
      let colHeight =
        CGFloat(items.count) * nodeHeight + CGFloat(max(0, items.count - 1)) * verticalGap
      let startY = (totalHeight - colHeight) / 2.0 + nodeHeight / 2.0
      let centerX = canvasPadding + nodeWidth / 2.0 + CGFloat(col) * (nodeWidth + horizontalGap)

      for (rowIdx, node) in items.enumerated() {
        let centerY = startY + CGFloat(rowIdx) * (nodeHeight + verticalGap)
        positioned.append(
          WorkflowPositionedNode(
            node: node,
            column: col,
            row: rowIdx,
            center: CGPoint(x: centerX, y: centerY)
          )
        )
      }
    }

    return (positioned, CGSize(width: totalWidth, height: totalHeight))
  }
}
