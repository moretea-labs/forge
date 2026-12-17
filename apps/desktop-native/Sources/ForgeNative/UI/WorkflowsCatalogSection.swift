import ForgeExtensionHost
import SwiftUI

/// Value-driven workflow catalog body (active autopilot runs, open 2-column grid / canvas switcher,
/// and event trigger rules). Decoupled from `NativeWorkspace` observation.
struct WorkflowsCatalogSection: View {
  let catalog: [WorkflowCatalogItem]
  let filteredWorkflows: [WorkflowCatalogItem]
  let activeAutopilotItems: [DetaillessActivityItem]
  let eventRules: [EventAutomationRuleItem]
  let schedules: [ProjectScheduleDetail]
  let schedulesLoading: Bool
  let governanceLoading: Bool
  let selectedCanvasWorkflow: WorkflowCatalogItem?
  let selectedCanvasId: String?
  let searchQuery: String
  let filter: WorkflowFilterTab
  @Binding var viewMode: WorkflowViewMode
  @Binding var canvasWorkflowId: String?
  let togglingWorkflowId: String?
  let onClearSearchAndFilter: () -> Void
  let onOpenAllSchedules: () -> Void
  let onControlSchedule: (ProjectScheduleDetail, ProjectScheduleAction) async -> String?
  let onConfigureWorkflow: (WorkflowCatalogItem) -> Void
  let onRunWorkflow: (WorkflowCatalogItem) -> Void
  let onToggleWorkflowLifecycle: (WorkflowCatalogItem) -> Void
  let onRequestUninstallWorkflow: (WorkflowCatalogItem) -> Void
  let onContinueInBot: (String) -> Void

  @Environment(\.forgeTheme) private var theme

  var body: some View {
    VStack(alignment: .leading, spacing: 24) {
      if !activeAutopilotItems.isEmpty {
        VStack(alignment: .leading, spacing: 10) {
          Text("运行中")
            .font(.system(size: 13.5, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          LazyVGrid(
            columns: [GridItem(.adaptive(minimum: 320, maximum: 520), spacing: 18)],
            spacing: 6
          ) {
            ForEach(activeAutopilotItems) { item in
              ForgeOpenGridItem(
                title: item.title,
                subtitle: item.blocker ?? item.stageSummary,
                symbol: "bolt.fill",
                tone: .accent,
                badge: (
                  item.dimensions.primaryStatusLabel,
                  item.actuallyRunning ? .accent : .caution
                )
              ) {
                Button {
                  onContinueInBot("继续跟进工作流任务 \(item.title) (\(item.taskRef))")
                } label: {
                  ForgeIcon(.arrowUpRight, size: ForgeRhythm.toolbarIconSize)
                    .foregroundStyle(theme.ink.secondary.color)
                    .frame(
                      width: ForgeRhythm.toolbarTarget, height: ForgeRhythm.toolbarTarget
                    )
                    .forgeHoverFill(cornerRadius: 14)
                }
                .buttonStyle(.plain)
                .help("在对话中跟进")
              }
            }
          }
        }
      }

      if filteredWorkflows.isEmpty && governanceLoading {
        HStack(spacing: 8) {
          ProgressView().controlSize(.small)
          Text("正在加载工作流…").font(.system(size: 13)).foregroundStyle(theme.ink.tertiary.color)
        }
        .padding(.vertical, 10)
      } else if filteredWorkflows.isEmpty {
        let trimmed = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        let hasActiveFilter = !trimmed.isEmpty || filter != .all
        HStack(spacing: 12) {
          Text(
            catalog.isEmpty
              ? "暂无已安装工作流"
              : (trimmed.isEmpty ? "当前筛选下无匹配工作流" : "未找到「\(trimmed)」")
          )
          .font(.system(size: 13))
          .foregroundStyle(theme.ink.secondary.color)
          if hasActiveFilter {
            Button("清空搜索", action: onClearSearchAndFilter)
              .buttonStyle(.forgeSecondary)
          }
          Spacer()
        }
        .padding(.vertical, 12)
      } else if viewMode == .canvas {
        VStack(alignment: .leading, spacing: 12) {
          ForgeScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
              ForEach(filteredWorkflows) { wf in
                let isSelected = selectedCanvasId == wf.workflowId
                Button {
                  canvasWorkflowId = wf.workflowId
                } label: {
                  HStack(spacing: 6) {
                    Circle()
                      .fill(
                        wf.isActive
                          ? theme.semantic.delivered.color
                          : theme.ink.tertiary.color.opacity(0.45)
                      )
                      .frame(width: 6, height: 6)
                    Text(wf.displayTitle)
                      .font(.system(size: 12, weight: isSelected ? .semibold : .regular))
                  }
                }
                .buttonStyle(isSelected ? .forgePrimary : .forgeSecondary)
              }
            }
          }
          if let activeWf = selectedCanvasWorkflow {
            WorkflowCanvasFlowView(
              workflow: activeWf,
              allWorkflows: catalog,
              schedules: schedules,
              schedulesLoading: schedulesLoading,
              onControlSchedule: onControlSchedule,
              onOpenAllSchedules: onOpenAllSchedules,
              onOpenConfig: onConfigureWorkflow,
              onRunWorkflow: onRunWorkflow,
              onContinueInBot: onContinueInBot,
              onFocusWorkflow: { target in
                canvasWorkflowId = target.workflowId
              }
            )
            .frame(minHeight: 460, maxHeight: 600)
          }
        }
      } else {
        VStack(alignment: .leading, spacing: 10) {
          Text("已安装")
            .font(.system(size: 13.5, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          LazyVGrid(
            columns: [GridItem(.adaptive(minimum: 340, maximum: 540), spacing: 20)],
            spacing: 6
          ) {
            ForEach(filteredWorkflows) { wf in
              workflowOpenRow(wf)
            }
          }
        }
      }

      if !eventRules.isEmpty {
        VStack(alignment: .leading, spacing: 10) {
          Text("事件触发")
            .font(.system(size: 13.5, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          LazyVGrid(
            columns: [GridItem(.adaptive(minimum: 320, maximum: 540), spacing: 20)],
            spacing: 6
          ) {
            ForEach(eventRules) { rule in
              ForgeOpenGridItem(
                title: rule.name,
                subtitle: rule.targetSummary.map { "\(rule.eventType) → \($0)" }
                  ?? rule.eventType,
                symbol: "bolt.horizontal",
                tone: rule.enabled ? .accent : .neutral
              ) {
                Circle()
                  .fill(
                    rule.enabled
                      ? theme.semantic.delivered.color : theme.ink.tertiary.color.opacity(0.4)
                  )
                  .frame(width: 7, height: 7)
                  .padding(.trailing, 6)
              }
            }
          }
        }
      }
    }
  }

  private func workflowOpenRow(_ wf: WorkflowCatalogItem) -> some View {
    let isBusy = togglingWorkflowId == wf.workflowId || governanceLoading
    let subtitleText: String = {
      if wf.hasMissingDependencies {
        let missing = (wf.missingCapabilityBindings + wf.missingChildWorkflows).joined(
          separator: ", ")
        return "缺少依赖：\(missing)"
      }
      if let desc = wf.description, !desc.isEmpty { return desc }
      return wf.scopeLabel
    }()
    return ForgeOpenGridItem(
      title: wf.displayTitle,
      subtitle: subtitleText,
      symbol: "point.3.connected.trianglepath.dotted",
      tone: wf.isActive ? .accent : .neutral,
      badge: wf.hasMissingDependencies ? ("需绑定", .caution) : nil
    ) {
      HStack(spacing: 2) {
        ForgeFlatIconButton(
          systemName: "point.3.connected.trianglepath.dotted", helpText: "在画布中查看流程图"
        ) {
          canvasWorkflowId = wf.workflowId
          withAnimation(ForgeTheme.interactiveSpring) {
            viewMode = .canvas
          }
        }
        if wf.isActive {
          ForgeFlatIconButton(systemName: "play.fill", helpText: "运行") {
            onRunWorkflow(wf)
          }
        }
        ForgeFlatMenuTrigger(systemName: "ellipsis", helpText: "更多操作") {
          Button("配置…") {
            onConfigureWorkflow(wf)
          }
          Button(wf.isActive ? "停用" : "启用") {
            onToggleWorkflowLifecycle(wf)
          }
          .disabled(isBusy)
          if !wf.isActive {
            Divider()
            Button("卸载", role: .destructive) {
              onRequestUninstallWorkflow(wf)
            }
            .disabled(isBusy)
          }
        }
      }
    }
    .onTapGesture {
      onConfigureWorkflow(wf)
    }
  }
}
