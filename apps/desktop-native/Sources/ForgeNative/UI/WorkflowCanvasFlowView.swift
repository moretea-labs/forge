import SwiftUI

/// Split-capable Workflow Flowchart Canvas:
/// Left pane renders the active workflow's interactive node/edge canvas;
/// clicking a sub-workflow node expands the child workflow's flowchart side-by-side on the right.
struct WorkflowCanvasFlowView: View {
  let workflow: WorkflowCatalogItem
  let allWorkflows: [WorkflowCatalogItem]
  var schedules: [ProjectScheduleDetail] = []
  var schedulesLoading: Bool = false
  var onControlSchedule: ((ProjectScheduleDetail, ProjectScheduleAction) async -> String?)? = nil
  var onOpenAllSchedules: (() -> Void)? = nil
  let onOpenConfig: (WorkflowCatalogItem) -> Void
  let onRunWorkflow: (WorkflowCatalogItem) -> Void
  let onContinueInBot: (String) -> Void
  let onFocusWorkflow: (WorkflowCatalogItem) -> Void

  @State private var expandedChildLink: (nodeId: String, childWorkflowId: String)?
  @Environment(\.forgeTheme) private var theme

  private var expandedChildWorkflow: WorkflowCatalogItem? {
    guard let childId = expandedChildLink?.childWorkflowId else { return nil }
    return allWorkflows.first(where: { $0.workflowId == childId })
  }

  var body: some View {
    VStack(spacing: 0) {
      HStack(spacing: 0) {
        WorkflowFlowCanvasPane(
          workflow: workflow,
          selectedChildNodeId: expandedChildLink?.nodeId,
          isSecondaryPane: false,
          onSelectChildNode: { nodeId, childId in
            withAnimation(ForgeTheme.interactiveSpring) {
              if expandedChildLink?.nodeId == nodeId
                && expandedChildLink?.childWorkflowId == childId
              {
                expandedChildLink = nil
              } else {
                expandedChildLink = (nodeId, childId)
              }
            }
          },
          onOpenConfig: { onOpenConfig(workflow) },
          onRunWorkflow: { onRunWorkflow(workflow) }
        )
        .frame(maxWidth: .infinity, maxHeight: .infinity)

        if let link = expandedChildLink {
          Rectangle()
            .fill(theme.strokes.hairline.color)
            .frame(width: 0.5)

          expandedSidePane(nodeId: link.nodeId, childWorkflowId: link.childWorkflowId)
            .frame(width: 440)
            .frame(maxHeight: .infinity)
            .transition(.move(edge: .trailing).combined(with: .opacity))
        }
      }

      if let onControlSchedule {
        Rectangle().fill(theme.strokes.hairline.color).frame(height: 0.5)
        WorkflowCanvasScheduleStrip(
          workflow: workflow,
          schedules: schedules,
          schedulesLoading: schedulesLoading,
          onControlSchedule: onControlSchedule,
          onCreateScheduleForWorkflow: { wf in
            onContinueInBot(
              "请为工作流 `\(wf.workflowId)`（\(wf.displayTitle)）创建一个定时任务（Schedule），先向我确认执行周期。")
          },
          onOpenAllSchedules: {
            onOpenAllSchedules?()
          }
        )
      }
    }
    .background(
      theme.surfaces.canvasRecessed.color.opacity(0.42),
      in: RoundedRectangle(cornerRadius: 16, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: 16, style: .continuous)
        .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
    )
    .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
    .onChange(of: workflow.workflowId) { _ in
      expandedChildLink = nil
    }
  }

  @ViewBuilder
  private func expandedSidePane(nodeId: String, childWorkflowId: String) -> some View {
    VStack(spacing: 0) {
      HStack(spacing: 8) {
        ForgeIcon(.network, size: 12.5)
          .foregroundStyle(theme.semantic.accent.color)
        VStack(alignment: .leading, spacing: 1) {
          Text(expandedChildWorkflow?.displayTitle ?? childWorkflowId)
            .font(.system(size: 12.5, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
            .lineLimit(1)
          Text("展开自节点 \(nodeId) → \(childWorkflowId)")
            .font(.system(size: 10.5, design: .monospaced))
            .foregroundStyle(theme.ink.tertiary.color)
            .lineLimit(1)
        }
        Spacer()
        if let childWf = expandedChildWorkflow {
          Button("切为主画布") {
            onFocusWorkflow(childWf)
          }
          .buttonStyle(.forgeGhost)
        }
        Button {
          withAnimation(ForgeTheme.interactiveSpring) {
            expandedChildLink = nil
          }
        } label: {
          ForgeIcon(.x, size: 11.5)
            .foregroundStyle(theme.ink.secondary.color)
            .frame(width: 24, height: 24)
            .forgeHoverFill(cornerRadius: 6)
        }
        .buttonStyle(.plain)
        .help("收起子工作流")
      }
      .padding(.horizontal, 14)
      .padding(.vertical, 10)
      .background(theme.surfaces.canvasOpaque.color.opacity(0.65))

      Rectangle()
        .fill(theme.strokes.hairline.color)
        .frame(height: 0.5)

      if let childWf = expandedChildWorkflow {
        WorkflowFlowCanvasPane(
          workflow: childWf,
          selectedChildNodeId: nil,
          isSecondaryPane: true,
          onSelectChildNode: { _, nestedChildId in
            if let nestedWf = allWorkflows.first(where: { $0.workflowId == nestedChildId }) {
              onFocusWorkflow(nestedWf)
            }
          },
          onOpenConfig: { onOpenConfig(childWf) },
          onRunWorkflow: { onRunWorkflow(childWf) }
        )
      } else {
        VStack(spacing: 12) {
          ForgeIcon(.alertTriangle, size: 22)
            .foregroundStyle(theme.semantic.decision.color)
          Text("子工作流尚未安装")
            .font(.system(size: 13.5, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          Text(childWorkflowId)
            .font(.system(size: 11.5, design: .monospaced))
            .foregroundStyle(theme.ink.secondary.color)
          Button("让 Bot 创建或安装") {
            onContinueInBot(
              "工作流 `\(workflow.workflowId)` 引用了子工作流 `\(childWorkflowId)`，请帮我检查并安装或生成该子工作流。")
          }
          .buttonStyle(.forgePrimary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(24)
      }
    }
  }
}

/// Individual pannable/zoomable workflow flowchart pane.
struct WorkflowFlowCanvasPane: View {
  let workflow: WorkflowCatalogItem
  let selectedChildNodeId: String?
  let isSecondaryPane: Bool
  let onSelectChildNode: (String, String) -> Void
  let onOpenConfig: () -> Void
  let onRunWorkflow: () -> Void

  @State private var scale: CGFloat = 1.0
  @State private var offset: CGSize = .zero
  @State private var dragStartOffset: CGSize?
  @Environment(\.forgeTheme) private var theme

  private var graph: WorkflowGraphSpec {
    workflow.effectiveGraph
  }

  var body: some View {
    let layoutResult = WorkflowFlowLayoutEngine.layout(graph)
    let positionedById = Dictionary(
      layoutResult.nodes.map { ($0.node.nodeId, $0) }, uniquingKeysWith: { first, _ in first })

    ZStack {
      // Subtle dot-grid backdrop
      Canvas { context, size in
        let step: CGFloat = 22
        let dotColor = theme.ink.tertiary.color.opacity(0.18)
        var x: CGFloat = 11
        while x < size.width {
          var y: CGFloat = 11
          while y < size.height {
            context.fill(
              Path(ellipseIn: CGRect(x: x - 0.75, y: y - 0.75, width: 1.5, height: 1.5)),
              with: .color(dotColor)
            )
            y += step
          }
          x += step
        }
      }
      .allowsHitTesting(false)

      if layoutResult.nodes.isEmpty {
        VStack(spacing: 8) {
          ForgeIcon(.network, size: 22)
            .foregroundStyle(theme.ink.tertiary.color)
          Text("该工作流暂无节点拓扑声明")
            .font(.system(size: 13))
            .foregroundStyle(theme.ink.secondary.color)
        }
      } else {
        ForgeScrollView([.horizontal, .vertical], showsIndicators: false) {
          ZStack(alignment: .topLeading) {
            // Directed Bezier edges
            Canvas { context, _ in
              for edge in graph.edges {
                guard let fromNode = positionedById[edge.from],
                  let toNode = positionedById[edge.to]
                else { continue }

                let start = CGPoint(
                  x: fromNode.center.x + WorkflowFlowLayoutEngine.nodeWidth / 2.0,
                  y: fromNode.center.y
                )
                let end = CGPoint(
                  x: toNode.center.x - WorkflowFlowLayoutEngine.nodeWidth / 2.0,
                  y: toNode.center.y
                )
                let dx = max(36, abs(end.x - start.x) * 0.48)
                var path = Path()
                path.move(to: start)
                path.addCurve(
                  to: end,
                  control1: CGPoint(x: start.x + dx, y: start.y),
                  control2: CGPoint(x: end.x - dx, y: end.y)
                )

                let edgeColor: Color = {
                  switch edge.on {
                  case "failure": return theme.semantic.failed.color.opacity(0.75)
                  case "timeout": return theme.semantic.decision.color.opacity(0.75)
                  case "condition": return theme.semantic.accent.color.opacity(0.75)
                  default: return theme.ink.tertiary.color.opacity(0.6)
                  }
                }()
                context.stroke(path, with: .color(edgeColor), lineWidth: 1.5)

                // Arrowhead at target left port
                var arrow = Path()
                arrow.move(to: end)
                arrow.addLine(to: CGPoint(x: end.x - 7, y: end.y - 4))
                arrow.addLine(to: CGPoint(x: end.x - 7, y: end.y + 4))
                arrow.closeSubpath()
                context.fill(arrow, with: .color(edgeColor))
              }
            }
            .frame(width: layoutResult.canvasSize.width, height: layoutResult.canvasSize.height)

            // Edge condition pills (non-default branches)
            ForEach(graph.edges.filter { $0.on != "success" && $0.on != "default" }) { edge in
              if let fromNode = positionedById[edge.from], let toNode = positionedById[edge.to] {
                let midX = (fromNode.center.x + toNode.center.x) / 2.0
                let midY = (fromNode.center.y + toNode.center.y) / 2.0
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
          .frame(width: layoutResult.canvasSize.width, height: layoutResult.canvasSize.height)
          .scaleEffect(scale)
          .offset(offset)
        }
        .gesture(
          DragGesture()
            .onChanged { value in
              let base = dragStartOffset ?? offset
              dragStartOffset = base
              offset = CGSize(
                width: base.width + value.translation.width,
                height: base.height + value.translation.height
              )
            }
            .onEnded { _ in
              dragStartOffset = nil
            }
        )
      }

      // Floating top-left workflow header pill
      VStack {
        HStack(spacing: 8) {
          if !isSecondaryPane {
            HStack(spacing: 8) {
              ForgeIcon(.network, size: 12.5)
                .foregroundStyle(theme.ink.primary.color)
              Text(workflow.displayTitle)
                .font(.system(size: 12.5, weight: .semibold))
                .foregroundStyle(theme.ink.primary.color)
              ForgeMetaBadge(
                text: workflow.isActive ? "已启用" : "已停用",
                tone: workflow.isActive ? .positive : .neutral,
                showDot: true
              )
              if !workflow.childWorkflowDependencies.isEmpty {
                ForgeMetaBadge(
                  text: "含 \(workflow.childWorkflowDependencies.count) 个子工作流",
                  tone: .accent
                )
              }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .background(theme.surfaces.cardElevated.color.opacity(0.92), in: Capsule())
            .overlay(Capsule().strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5))
          }

          Spacer()

          HStack(spacing: 6) {
            Button("配置") { onOpenConfig() }
              .buttonStyle(.forgeSecondary)
            if workflow.isActive {
              Button {
                onRunWorkflow()
              } label: {
                HStack(spacing: 4) {
                  ForgeIcon(.play, size: 10.5)
                  Text("运行")
                }
              }
              .buttonStyle(.forgePrimary)
            }
          }
        }
        .padding(14)

        Spacer()

        // Bottom-right zoom controls
        HStack {
          if !isSecondaryPane && !workflow.childWorkflowDependencies.isEmpty {
            Text("点击「子工作流」节点可在右侧展开联动查看")
              .font(.system(size: 11))
              .foregroundStyle(theme.ink.tertiary.color)
              .padding(.horizontal, 10)
              .padding(.vertical, 5)
              .background(theme.surfaces.cardElevated.color.opacity(0.85), in: Capsule())
          }
          Spacer()
          HStack(spacing: 4) {
            Button {
              scale = max(0.6, scale - 0.15)
            } label: {
              Text("−")
                .font(.system(size: 12.5, weight: .medium))
                .frame(width: 24, height: 22)
            }
            .buttonStyle(.plain)

            Button {
              withAnimation(ForgeTheme.interactiveSpring) {
                scale = 1.0
                offset = .zero
              }
            } label: {
              Text("\(Int(round(scale * 100)))%")
                .font(.system(size: 11, design: .monospaced))
                .foregroundStyle(theme.ink.secondary.color)
                .frame(minWidth: 42)
            }
            .buttonStyle(.plain)
            .help("重置缩放与位置")

            Button {
              scale = min(1.75, scale + 0.15)
            } label: {
              Text("+")
                .font(.system(size: 12.5, weight: .medium))
                .frame(width: 24, height: 22)
            }
            .buttonStyle(.plain)
          }
          .padding(.horizontal, 6)
          .padding(.vertical, 3)
          .background(theme.surfaces.cardElevated.color.opacity(0.92), in: Capsule())
          .overlay(Capsule().strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5))
        }
        .padding(14)
      }
    }
  }

  @ViewBuilder
  private func flowNodeCard(_ node: WorkflowGraphNodeSpec) -> some View {
    let isExpanded = selectedChildNodeId == node.nodeId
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
            Text(isExpanded ? "已展开" : "展开")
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
      isExpanded ? theme.surfaces.cardElevated.color : theme.surfaces.card.color,
      in: RoundedRectangle(cornerRadius: 12, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: 12, style: .continuous)
        .strokeBorder(
          isExpanded
            ? theme.semantic.accent.color
            : (node.isChildWorkflow
              ? theme.semantic.accent.color.opacity(0.42) : theme.strokes.hairline.color),
          lineWidth: isExpanded ? 1.5 : 0.75
        )
    )

    if let childId = node.workflowId, node.isChildWorkflow {
      Button {
        onSelectChildNode(node.nodeId, childId)
      } label: {
        cardContent
      }
      .buttonStyle(.plain)
      .help("点击在右侧展开子工作流「\(childId)」")
    } else {
      cardContent
    }
  }
}
