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
  var onCreateScheduleForWorkflow: ((WorkflowCatalogItem) -> Void)? = nil
  let onConfigureWorkflow: (WorkflowCatalogItem) -> Void
  let onRunWorkflow: (WorkflowCatalogItem) -> Void
  let onToggleWorkflowLifecycle: (WorkflowCatalogItem) -> Void
  let onRequestUninstallWorkflow: (WorkflowCatalogItem) -> Void
  var onUpdateWorkflowPackage: ((WorkflowCatalogItem) -> Void)? = nil
  var onExportWorkflowPackage: ((WorkflowCatalogItem) -> Void)? = nil
  var onOpenOriginMemory: ((String) -> Void)? = nil
  var onOpenOriginRun: ((String) -> Void)? = nil
  var pendingReconcileWorkflowIds: Set<String> = []
  var followUpBadges: [String: WorkflowFollowUpBadgeState] = [:]
  let onContinueInBot: (String) -> Void

  @Environment(\.forgeTheme) private var theme

  private func activeAutopilotGroup(
    title: String,
    items: [DetaillessActivityItem],
    symbol: String,
    tone: ForgeNeutralTone,
    isAttentionGroup: Bool = false,
    maxVisible: Int? = nil,
    onViewAll: (() -> Void)? = nil
  ) -> some View {
    let displayedItems = maxVisible.map { Array(items.prefix($0)) } ?? items
    let hasOverflow = maxVisible.map { items.count > $0 } ?? false
    return VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 8) {
        Text(title)
          .font(.system(size: 13.5, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        Spacer(minLength: 0)
        if hasOverflow, let onViewAll {
          Button(action: onViewAll) {
            HStack(spacing: 4) {
              Text(L10n.t("workflow.catalog.viewAllCount", "\(items.count)"))
                .font(.system(size: 12, weight: .medium))
              ForgeIcon(.chevronRight, size: 11)
            }
          }
          .buttonStyle(.forgeGhost)
        }
      }
      LazyVGrid(
        columns: [GridItem(.adaptive(minimum: 340, maximum: 540), spacing: 14)],
        spacing: isAttentionGroup ? 10 : 6
      ) {
        ForEach(displayedItems) { item in
          if isAttentionGroup {
            attentionTaskCard(item)
          } else {
            ForgeOpenGridItem(
              title: item.title,
              subtitle: item.blocker ?? item.stageSummary,
              symbol: symbol,
              tone: tone,
              badge: (
                item.dimensions.primaryStatusLabel,
                item.actuallyRunning ? .accent : .caution
              )
            ) {
              Button {
                onContinueInBot(L10n.t("workflow.catalog.followUpTaskPrompt", "\(item.title)", "\(item.taskRef)"))
              } label: {
                ForgeIcon(.arrowUpRight, size: ForgeRhythm.toolbarIconSize)
                  .foregroundStyle(theme.ink.secondary.color)
                  .frame(
                    width: ForgeRhythm.toolbarTarget, height: ForgeRhythm.toolbarTarget
                  )
                  .forgeHoverFill(cornerRadius: 14)
              }
              .buttonStyle(.plain)
              .help(L10n.t("botDecisionCards.followUpInChat"))
              .accessibilityLabel(L10n.t("botDecisionCards.followUpInChat"))
            }
          }
        }
      }
    }
  }

  private func attentionTaskCard(_ item: DetaillessActivityItem) -> some View {
    let reasonText: String = {
      if let blocker = item.blocker?.trimmingCharacters(in: .whitespacesAndNewlines), !blocker.isEmpty {
        return blocker
      }
      let summary = item.stageSummary.trimmingCharacters(in: .whitespacesAndNewlines)
      return summary.isEmpty ? L10n.t("projection.status.needsConfirmation") : summary
    }()
    let metaLine: String = {
      var parts: [String] = []
      if let project = item.projectName, !project.isEmpty {
        parts.append(project)
      } else if item.isStandalone {
        parts.append(L10n.t("requirements.action.standaloneTask"))
      }
      if let relative = TaskRelativeTimeFormatter.relativeLabel(for: item.updatedAt) {
        parts.append(relative)
      }
      return parts.joined(separator: " · ")
    }()
    return VStack(alignment: .leading, spacing: 10) {
      HStack(alignment: .top, spacing: 8) {
        VStack(alignment: .leading, spacing: 3) {
          Text(item.title)
            .font(.system(size: 13.5, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
            .lineLimit(2)
            .multilineTextAlignment(.leading)
          if !metaLine.isEmpty {
            Text(metaLine)
              .font(.system(size: 11.5))
              .foregroundStyle(theme.ink.tertiary.color)
              .lineLimit(1)
          }
        }
        Spacer(minLength: 6)
        ForgeMetaBadge(text: item.dimensions.primaryStatusLabel, tone: .caution)
          .fixedSize()
      }

      HStack(alignment: .top, spacing: 7) {
        ForgeIcon(.alertTriangle, size: 12.5)
          .foregroundStyle(theme.semantic.decision.color)
          .padding(.top, 2)
        VStack(alignment: .leading, spacing: 2) {
          Text(L10n.t("workflow.catalog.pendingActionLabel"))
            .font(.system(size: 10.5, weight: .semibold))
            .foregroundStyle(theme.semantic.decision.color)
          Text(reasonText)
            .font(.system(size: 12))
            .foregroundStyle(theme.ink.primary.color)
            .lineLimit(2)
            .multilineTextAlignment(.leading)
        }
      }
      .padding(.horizontal, 10)
      .padding(.vertical, 8)
      .frame(maxWidth: .infinity, minHeight: 54, alignment: .topLeading)
      .background(
        theme.semantic.decision.color.opacity(theme.isDark ? 0.14 : 0.08),
        in: RoundedRectangle(cornerRadius: 8, style: .continuous)
      )

      HStack(spacing: 8) {
        Button(L10n.t("workflow.catalog.viewDetails")) {
          ForgeWindowRouter.shared.openTaskItem(item.requirementId)
        }
        .buttonStyle(.forgeSecondary(size: .sm))
        .lineLimit(1)
        .fixedSize(horizontal: true, vertical: false)

        Button(L10n.t("workflow.catalog.handleInChat")) {
          onContinueInBot(
            L10n.t("workflow.catalog.followUpTaskPrompt", "\(item.title)", "\(item.taskRef)")
          )
        }
        .buttonStyle(.forgePrimary(size: .sm))
        .lineLimit(1)
        .fixedSize(horizontal: true, vertical: false)

        Spacer(minLength: 0)
      }
    }
    .padding(14)
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    .background(
      theme.surfaces.controlSecondary.color.opacity(0.42),
      in: RoundedRectangle(cornerRadius: theme.radii.card, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: theme.radii.card, style: .continuous)
        .strokeBorder(theme.strokes.hairline.color.opacity(0.8), lineWidth: 1)
    )
    .contentShape(RoundedRectangle(cornerRadius: theme.radii.card, style: .continuous))
    .onTapGesture {
      ForgeWindowRouter.shared.openTaskItem(item.requirementId)
    }
  }

  var body: some View {
    let runningItems = activeAutopilotItems.filter {
      $0.actuallyRunning || $0.dimensions.executionState == .running
    }
    let needsAttentionItems = activeAutopilotItems.filter {
      !($0.actuallyRunning || $0.dimensions.executionState == .running)
    }
    VStack(alignment: .leading, spacing: 24) {
      if viewMode == .list {
        if !runningItems.isEmpty {
          activeAutopilotGroup(
            title: L10n.t("designSystem.status.running"),
            items: runningItems,
            symbol: "bolt.fill",
            tone: .accent
          )
        }
        if !needsAttentionItems.isEmpty {
          activeAutopilotGroup(
            title: L10n.t("task.status.needsMyAttention"),
            items: needsAttentionItems,
            symbol: "exclamationmark.circle",
            tone: .caution,
            isAttentionGroup: true,
            maxVisible: 4,
            onViewAll: {
              ForgeWindowRouter.shared.navigate(to: .requirements)
            }
          )
        }
      }

      if filteredWorkflows.isEmpty && governanceLoading {
        HStack(spacing: 8) {
          ProgressView().controlSize(.small)
          Text(L10n.t("workflow.catalog.loadingWorkflows")).font(.system(size: 13)).foregroundStyle(theme.ink.tertiary.color)
        }
        .padding(.vertical, 10)
      } else if filteredWorkflows.isEmpty {
        let trimmed = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        let hasActiveFilter = !trimmed.isEmpty || filter != .all
        HStack(spacing: 12) {
          Text(
            catalog.isEmpty
              ? L10n.t("workflow.catalog.noInstalledWorkflows")
              : (trimmed.isEmpty ? L10n.t("workflow.catalog.noMatchingWorkflows") : L10n.t("library.notFound", "\(trimmed)"))
          )
          .font(.system(size: 13))
          .foregroundStyle(theme.ink.secondary.color)
          if hasActiveFilter {
            Button(L10n.t("common.clearSearch"), action: onClearSearchAndFilter)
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
                let pillNeedsReconcile = pendingReconcileWorkflowIds.contains(wf.workflowId)
                let pillFollowUp = followUpBadges[wf.workflowId]
                let pillHelp: String? =
                  pillNeedsReconcile
                  ? L10n.t("workflow.catalog.reconcileRequired")
                  : pillFollowUp?.label
                Button {
                  canvasWorkflowId = wf.workflowId
                } label: {
                  HStack(spacing: 6) {
                    Circle()
                      .fill(
                        pillNeedsReconcile
                          ? theme.semantic.decision.color
                          : (isSelected
                            ? theme.semantic.primaryButtonForeground.color.opacity(wf.isActive ? 0.95 : 0.5)
                            : (pillFollowUp.map { $0.isDue ? theme.semantic.delivered.color : theme.semantic.accent.color }
                              ?? (wf.isActive
                                ? theme.semantic.delivered.color
                                : theme.ink.tertiary.color.opacity(0.45))))
                      )
                      .frame(width: 6, height: 6)
                    Text(wf.displayTitle)
                      .font(.system(size: 12, weight: isSelected ? .semibold : .regular))
                    if let pillBadgeText: String = pillNeedsReconcile
                      ? L10n.t("workflow.catalog.reconcileRequired")
                      : pillFollowUp?.label
                    {
                      Text(pillBadgeText)
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(
                          isSelected
                            ? theme.semantic.primaryButtonForeground.color.opacity(0.92)
                            : (pillNeedsReconcile
                              ? theme.semantic.decision.color
                              : (pillFollowUp?.isDue == true
                                ? theme.semantic.delivered.color
                                : theme.semantic.accent.color))
                        )
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1)
                        .background(
                          isSelected
                            ? theme.semantic.primaryButtonForeground.color.opacity(0.16)
                            : (pillNeedsReconcile
                              ? theme.semantic.decision.color.opacity(theme.isDark ? 0.2 : 0.12)
                              : (pillFollowUp?.isDue == true
                                ? theme.semantic.delivered.color.opacity(theme.isDark ? 0.2 : 0.12)
                                : theme.semantic.accent.color.opacity(theme.isDark ? 0.2 : 0.12))),
                          in: Capsule()
                        )
                        .lineLimit(1)
                    }
                  }
                }
                .buttonStyle(isSelected ? .forgePrimary : .forgeSecondary)
                .help(pillHelp ?? wf.displayTitle)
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
              onCreateScheduleForWorkflow: onCreateScheduleForWorkflow,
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
          Text(L10n.t("library.installed"))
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
          Text(L10n.t("workflow.catalog.eventTriggered"))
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
        return L10n.t("workflow.catalog.missingDependencyFormat", "\(missing)")
      }
      if let desc = wf.localizedDescription, !desc.isEmpty { return desc }
      return wf.scopeLabel
    }()
    let needsReconcile = pendingReconcileWorkflowIds.contains(wf.workflowId)
    let followUpBadge = followUpBadges[wf.workflowId]
    let rowBadge: (text: String, tone: ForgeNeutralTone)? =
      needsReconcile
      ? (L10n.t("workflow.catalog.reconcileRequired"), .caution)
      : (wf.hasMissingDependencies
        ? (L10n.t("workflow.catalog.bindingRequired"), .caution)
        : followUpBadge.map { ($0.label, $0.isDue ? .positive : .accent) })
    return ForgeOpenGridItem(
      title: wf.displayTitle,
      subtitle: subtitleText,
      symbol: "point.3.connected.trianglepath.dotted",
      tone: needsReconcile ? .caution : (wf.isActive ? .accent : .neutral),
      badge: rowBadge
    ) {
      HStack(spacing: 2) {
        if let originMemoryId = wf.originMemoryId, !originMemoryId.isEmpty,
          let onOpenOriginMemory
        {
          ForgeFlatIconButton(
            systemName: "clock.arrow.circlepath",
            helpText: L10n.t("workflow.catalog.viewSourceMemory")
          ) {
            onOpenOriginMemory(originMemoryId)
          }
          .accessibilityIdentifier("workflow.catalog.originMemory.\(wf.workflowId)")
        }
        ForgeFlatIconButton(
          systemName: "point.3.connected.trianglepath.dotted", helpText: L10n.t("workflow.catalog.viewFlowInCanvas")
        ) {
          canvasWorkflowId = wf.workflowId
          withAnimation(ForgeTheme.interactiveSpring) {
            viewMode = .canvas
          }
        }
        if wf.isActive {
          ForgeFlatIconButton(systemName: "play.fill", helpText: L10n.t("workflow.flowPane.run")) {
            onRunWorkflow(wf)
          }
        }
        ForgeFlatMenuTrigger(systemName: "ellipsis", helpText: L10n.t("common.moreActions")) {
          Button(L10n.t("workflow.catalog.configureEllipsis")) {
            onConfigureWorkflow(wf)
          }
          if let originMemoryId = wf.originMemoryId, !originMemoryId.isEmpty,
            let onOpenOriginMemory
          {
            Button(L10n.t("workflow.catalog.viewSourceMemory")) {
              onOpenOriginMemory(originMemoryId)
            }
          }
          if let originRunId = wf.originRunId, !originRunId.isEmpty, let onOpenOriginRun {
            Button(L10n.t("workflow.catalog.viewSourceRun")) {
              onOpenOriginRun(originRunId)
            }
          }
          Button(wf.isActive ? L10n.t("botInlineCard.disable") : L10n.t("activitySchedules.enable")) {
            onToggleWorkflowLifecycle(wf)
          }
          .disabled(isBusy)
          if let onExportWorkflowPackage {
            Button(L10n.t("workflow.catalog.exportPackageEllipsis")) {
              onExportWorkflowPackage(wf)
            }
          }
          if wf.scopeKind != "project", let onUpdateWorkflowPackage {
            Button(L10n.t("workflow.catalog.updatePackageEllipsis")) {
              onUpdateWorkflowPackage(wf)
            }
            .disabled(isBusy)
          }
          if !wf.isActive {
            Divider()
            Button(L10n.t("extensionsHub.uninstall"), role: .destructive) {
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
