import SwiftUI

/// Individual pannable/zoomable workflow flowchart pane backed by ForgeInteractiveCanvasContainer.
struct WorkflowFlowCanvasPane: View {
  let workflow: WorkflowCatalogItem
  let selectedChildNodeId: String?
  let isSecondaryPane: Bool
  let onSelectChildNode: (String, String) -> Void
  let onOpenConfig: () -> Void
  let onRunWorkflow: () -> Void

  @StateObject private var viewport = ForgeCanvasViewportController(minZoom: 0.4, maxZoom: 2.0)
  @State private var inspectedNodeId: String?
  @Environment(\.forgeTheme) private var theme

  private var graph: WorkflowGraphSpec {
    workflow.effectiveGraph
  }

  var body: some View {
    let layoutResult = WorkflowFlowLayoutEngine.layout(graph)
    let positionedById = Dictionary(
      layoutResult.nodes.map { ($0.node.nodeId, $0) }, uniquingKeysWith: { first, _ in first })
    let inspectedNode = inspectedNodeId.flatMap { positionedById[$0]?.node }

    if layoutResult.nodes.isEmpty {
      VStack(spacing: 8) {
        ForgeIcon(.network, size: 22)
          .foregroundStyle(theme.ink.tertiary.color)
        Text(L10n.t("workflow.flowPane.noNodeTopology"))
          .font(.system(size: 13))
          .foregroundStyle(theme.ink.secondary.color)
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity)
    } else {
      ForgeInteractiveCanvasContainer(
        controller: viewport,
        contentSize: layoutResult.canvasSize,
        cornerRadius: 0,
        showChromeBorder: false,
        onClearSelection: {
          withAnimation(ForgeTheme.interactiveSpring) {
            inspectedNodeId = nil
          }
        },
        onViewportReady: { _ in
          viewport.fitToContent(animated: false)
        },
        content: {
          ZStack(alignment: .topLeading) {
            // Directed Bezier edges with direction-accurate arrowheads (supports forward & backward/loop edges)
            Canvas { context, _ in
              let halfW = WorkflowFlowLayoutEngine.nodeWidth / 2.0
              let halfH = WorkflowFlowLayoutEngine.nodeHeight / 2.0

              for edge in graph.edges {
                guard let fromNode = positionedById[edge.from],
                  let toNode = positionedById[edge.to]
                else { continue }

                let isBackwardOrSelf = toNode.center.x <= fromNode.center.x
                let start: CGPoint
                let end: CGPoint
                let control1: CGPoint
                let control2: CGPoint

                if isBackwardOrSelf {
                  // Route loop/backward edge cleanly over the top ports
                  let lift: CGFloat = fromNode.node.nodeId == toNode.node.nodeId ? 54 : 64
                  start = CGPoint(x: fromNode.center.x, y: fromNode.center.y - halfH)
                  end = CGPoint(x: toNode.center.x, y: toNode.center.y - halfH)
                  let topY = min(start.y, end.y) - lift
                  control1 = CGPoint(x: start.x + (fromNode.node.nodeId == toNode.node.nodeId ? 44 : 0), y: topY)
                  control2 = CGPoint(x: end.x - (fromNode.node.nodeId == toNode.node.nodeId ? 44 : 0), y: topY)
                } else {
                  start = CGPoint(x: fromNode.center.x + halfW, y: fromNode.center.y)
                  end = CGPoint(x: toNode.center.x - halfW, y: toNode.center.y)
                  let dx = max(36, abs(end.x - start.x) * 0.48)
                  control1 = CGPoint(x: start.x + dx, y: start.y)
                  control2 = CGPoint(x: end.x - dx, y: end.y)
                }

                var path = Path()
                path.move(to: start)
                path.addCurve(to: end, control1: control1, control2: control2)

                let edgeColor: Color = {
                  switch edge.on {
                  case "failure": return theme.semantic.failed.color.opacity(0.75)
                  case "timeout": return theme.semantic.decision.color.opacity(0.75)
                  case "condition": return theme.semantic.accent.color.opacity(0.75)
                  default: return theme.ink.tertiary.color.opacity(0.6)
                  }
                }()
                context.stroke(path, with: .color(edgeColor), lineWidth: 1.5)

                // Tangent-aligned arrowhead at target port
                let tangentDx = end.x - control2.x
                let tangentDy = end.y - control2.y
                let angle = atan2(tangentDy, tangentDx)
                let arrowLen: CGFloat = 8.0
                let arrowSpread: CGFloat = 0.46
                let p1 = CGPoint(
                  x: end.x - arrowLen * cos(angle - arrowSpread),
                  y: end.y - arrowLen * sin(angle - arrowSpread)
                )
                let p2 = CGPoint(
                  x: end.x - arrowLen * cos(angle + arrowSpread),
                  y: end.y - arrowLen * sin(angle + arrowSpread)
                )
                var arrow = Path()
                arrow.move(to: end)
                arrow.addLine(to: p1)
                arrow.addLine(to: p2)
                arrow.closeSubpath()
                context.fill(arrow, with: .color(edgeColor))
              }
            }
            .frame(width: layoutResult.canvasSize.width, height: layoutResult.canvasSize.height)
            .allowsHitTesting(false)

            // Edge condition pills (non-default branches)
            ForEach(graph.edges.filter { $0.on != "success" && $0.on != "default" }) { edge in
              if let fromNode = positionedById[edge.from], let toNode = positionedById[edge.to] {
                let isBackward = toNode.center.x <= fromNode.center.x
                let midX = (fromNode.center.x + toNode.center.x) / 2.0
                let midY = isBackward
                  ? min(fromNode.center.y, toNode.center.y) - WorkflowFlowLayoutEngine.nodeHeight / 2.0 - 44
                  : (fromNode.center.y + toNode.center.y) / 2.0
                Text(edge.on)
                  .font(.system(size: 9.5, weight: .medium, design: .monospaced))
                  .foregroundStyle(theme.ink.secondary.color)
                  .padding(.horizontal, 6)
                  .padding(.vertical, 2)
                  .background(theme.surfaces.cardElevated.color, in: Capsule())
                  .overlay(Capsule().strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5))
                  .position(x: midX, y: midY)
              }
            }

            // Node cards
            ForEach(layoutResult.nodes) { item in
              flowNodeCard(item.node)
                .position(item.center)
            }
          }
        },
        topLeadingOverlay: {
          if !isSecondaryPane {
            HStack(spacing: 8) {
              ForgeIcon(.network, size: 12.5)
                .foregroundStyle(theme.ink.primary.color)
              Text(workflow.displayTitle)
                .font(.system(size: 12.5, weight: .semibold))
                .foregroundStyle(theme.ink.primary.color)
                .lineLimit(1)
                .truncationMode(.tail)
              ForgeMetaBadge(
                text: workflow.isActive ? L10n.t("enum.workflowFilterTab.active") : L10n.t("enum.workflowFilterTab.inactive"),
                tone: workflow.isActive ? .positive : .neutral,
                showDot: true
              )
              if !workflow.childWorkflowDependencies.isEmpty {
                ForgeMetaBadge(
                  text: L10n.t("workflow.flowPane.subworkflowCount", "\(workflow.childWorkflowDependencies.count)"),
                  tone: .accent
                )
              }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .background(theme.surfaces.cardElevated.color.opacity(0.92), in: Capsule())
            .overlay(Capsule().strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5))
          }
        },
        topTrailingOverlay: {
          HStack(spacing: 6) {
            Button(L10n.t("workflow.flowPane.configure")) { onOpenConfig() }
              .buttonStyle(.forgeSecondary)
            if workflow.isActive {
              Button {
                onRunWorkflow()
              } label: {
                HStack(spacing: 4) {
                  ForgeIcon(.play, size: 10.5)
                  Text(L10n.t("workflow.flowPane.run"))
                }
              }
              .buttonStyle(.forgePrimary)
            }
          }
          .fixedSize(horizontal: true, vertical: false)
        },
        bottomLeadingOverlay: {
          if let inspectedNode {
            nodeInspectorPill(inspectedNode)
          } else if !isSecondaryPane && !workflow.childWorkflowDependencies.isEmpty {
            Text(L10n.t("workflow.flowPane.interactionHint"))
              .font(.system(size: 11))
              .foregroundStyle(theme.ink.tertiary.color)
              .padding(.horizontal, 10)
              .padding(.vertical, 5)
              .background(theme.surfaces.cardElevated.color.opacity(0.85), in: Capsule())
          }
        }
      )
      .onChange(of: workflow.workflowId) { _ in
        inspectedNodeId = nil
        let nextSize = WorkflowFlowLayoutEngine.layout(workflow.effectiveGraph).canvasSize
        viewport.contentSize = nextSize
        viewport.fitToContent(animated: true)
      }
      .onChange(of: layoutResult.canvasSize) { newSize in
        viewport.contentSize = newSize
        viewport.fitToContent(animated: true)
      }
    }
  }

  private func nodeInspectorPill(_ node: WorkflowGraphNodeSpec) -> some View {
    HStack(spacing: 8) {
      ForgeMetaBadge(text: node.kindLabel, tone: node.isChildWorkflow ? .accent : .neutral)
      VStack(alignment: .leading, spacing: 1) {
        Text(node.displayTitle)
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
          .lineLimit(1)
        let detailSubtitle: String = {
          if let prompt = node.approvalPrompt, !prompt.isEmpty { return prompt }
          if !node.waitSources.isEmpty { return L10n.t("workflow.flowPane.waitEventFormat", "\(node.waitSources.joined(separator: ", "))") }
          if let join = node.joinPolicy, !join.isEmpty { return L10n.t("workflow.flowPane.joinPolicyFormat", "\(join)") }
          if let script = node.scriptRef, !script.isEmpty { return L10n.t("workflow.flowPane.scriptFormat", "\(script)") }
          if let cap = node.capabilityId, !cap.isEmpty { return L10n.t("workflow.flowPane.capabilityFormat", "\(cap)") }
          return L10n.t("workflow.flowPane.nodeIdFormat", "\(node.nodeId)")
        }()
        Text(detailSubtitle)
          .font(.system(size: 10.5))
          .foregroundStyle(theme.ink.secondary.color)
          .lineLimit(1)
      }
      Button {
        withAnimation(ForgeTheme.interactiveSpring) {
          inspectedNodeId = nil
        }
      } label: {
        ForgeIcon(.x, size: 10.5)
          .foregroundStyle(theme.ink.tertiary.color)
          .frame(width: 20, height: 20)
      }
      .buttonStyle(.plain)
      .help(L10n.t("workflow.flowPane.closeNodeDetails"))
      .accessibilityLabel(L10n.t("workflow.flowPane.closeNodeDetails"))
    }
    .padding(.horizontal, 11)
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

  @ViewBuilder
  private func flowNodeCard(_ node: WorkflowGraphNodeSpec) -> some View {
    let isExpanded = selectedChildNodeId == node.nodeId
    let isInspected = inspectedNodeId == node.nodeId
    let icon: ForgeLucideIcon = {
      switch node.kind {
      case "workflow": return .network
      case "capability": return .zap
      case "script": return .code2
      case "approval": return .shieldCheck
      case "wait_event": return .clock
      default: return .layers
      }
    }()

    let cardContent = VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 6) {
        ForgeIcon(icon, size: 12.5)
          .foregroundStyle(
            node.isChildWorkflow ? theme.semantic.accent.color : theme.ink.secondary.color)
        Text(node.kindLabel)
          .font(.system(size: 10, weight: .semibold))
          .foregroundStyle(
            node.isChildWorkflow ? theme.semantic.accent.color : theme.ink.tertiary.color)
        Spacer()
        if node.isChildWorkflow {
          HStack(spacing: 3) {
            Text(isExpanded ? L10n.t("workflow.flowPane.expanded") : L10n.t("agentActivityStrip.expand"))
              .font(.system(size: 9.5, weight: .medium))
            ForgeIcon(.chevronRight, size: 9)
          }
          .foregroundStyle(theme.semantic.accent.color)
          .padding(.horizontal, 6)
          .padding(.vertical, 2)
          .background(theme.semantic.accentSoft.color, in: Capsule())
        }
      }

      Text(node.displayTitle)
        .font(.system(size: 12.5, weight: .semibold))
        .foregroundStyle(theme.ink.primary.color)
        .lineLimit(1)

      Text(node.nodeId)
        .font(.system(size: 10, design: .monospaced))
        .foregroundStyle(theme.ink.tertiary.color)
        .lineLimit(1)
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 10)
    .frame(
      width: WorkflowFlowLayoutEngine.nodeWidth, height: WorkflowFlowLayoutEngine.nodeHeight,
      alignment: .leading
    )
    .background(
      (isExpanded || isInspected) ? theme.surfaces.cardElevated.color : theme.surfaces.card.color,
      in: RoundedRectangle(cornerRadius: 12, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: 12, style: .continuous)
        .strokeBorder(
          (isExpanded || isInspected)
            ? theme.semantic.accent.color
            : (node.isChildWorkflow
              ? theme.semantic.accent.color.opacity(0.42) : theme.strokes.hairline.color),
          lineWidth: (isExpanded || isInspected) ? 1.5 : 0.75
        )
    )

    Button {
      if let childId = node.workflowId, node.isChildWorkflow {
        onSelectChildNode(node.nodeId, childId)
      } else {
        withAnimation(ForgeTheme.interactiveSpring) {
          inspectedNodeId = (inspectedNodeId == node.nodeId) ? nil : node.nodeId
        }
      }
    } label: {
      cardContent
    }
    .buttonStyle(.plain)
    .help(
      node.isChildWorkflow
        ? L10n.t("workflow.flowPane.clickToExpandSubworkflow", "\(node.workflowId ?? "")")
        : L10n.t("workflow.flowPane.clickToViewNodeDetails", "\(node.displayTitle)")
    )
  }
}
