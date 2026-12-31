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
  var onCreateScheduleForWorkflow: ((WorkflowCatalogItem) -> Void)? = nil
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
      GeometryReader { geo in
        let sideWidth = min(max(geo.size.width * 0.38, 300), 440)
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
              .frame(width: sideWidth)
              .frame(maxHeight: .infinity)
              .transition(.move(edge: .trailing).combined(with: .opacity))
          }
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
            if let onCreateScheduleForWorkflow {
              onCreateScheduleForWorkflow(wf)
            } else {
              onContinueInBot(
                L10n.t("workflow.canvas.createSchedulePrompt", "\(wf.workflowId)", "\(wf.displayTitle)"))
            }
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
          Text(L10n.t("workflow.canvas.expandedFromNode", "\(nodeId)", "\(childWorkflowId)"))
            .font(.system(size: 10.5, design: .monospaced))
            .foregroundStyle(theme.ink.tertiary.color)
            .lineLimit(1)
        }
        Spacer()
        if let childWf = expandedChildWorkflow {
          Button(L10n.t("workflow.canvas.makeMainCanvas")) {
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
        .help(L10n.t("workflow.canvas.collapseSubworkflow"))
        .accessibilityLabel(L10n.t("workflow.canvas.collapseSubworkflow"))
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
          Text(L10n.t("workflow.canvas.subworkflowNotInstalled"))
            .font(.system(size: 13.5, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          Text(childWorkflowId)
            .font(.system(size: 11.5, design: .monospaced))
            .foregroundStyle(theme.ink.secondary.color)
          Button(L10n.t("workflow.canvas.askBotToCreateOrInstall")) {
            onContinueInBot(
              L10n.t("workflow.canvas.installSubworkflowPrompt", "\(workflow.workflowId)", "\(childWorkflowId)"))
          }
          .buttonStyle(.forgePrimary)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(24)
      }
    }
  }
}
