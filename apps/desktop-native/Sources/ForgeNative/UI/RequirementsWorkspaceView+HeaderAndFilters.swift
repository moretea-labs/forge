import SwiftUI

extension RequirementsWorkspaceView {
  var scopePickerMenu: some View {
    ForgeFlatMenuTrigger(
      systemName: "folder",
      helpText: L10n.t("requirements.filter.switchScope"),
      title: scopeLabel
    ) {
      Button {
        scope = .allTasks
        refreshCurrentScope()
      } label: {
        Text(scope == .allTasks ? L10n.t("requirements.filter.allTasksChecked") : L10n.t("activityCorner.allTasks"))
      }
      Button {
        scope = .standalone
        refreshCurrentScope()
      } label: {
        Text(scope == .standalone ? L10n.t("requirements.filter.standaloneTasksChecked") : L10n.t("requirements.action.standaloneTask"))
      }
      if !projectOptions.isEmpty {
        Divider()
        ForEach(projectOptions) { option in
          let isSelected: Bool = {
            if case .project(let pid, _, _) = scope { return pid == option.id }
            return false
          }()
          Button {
            selectProjectScope(projectId: option.id, repoId: option.repoId, label: option.label)
          } label: {
            Text(isSelected ? "✓ \(option.label)" : option.label)
          }
        }
      }
    }
  }

  func filterRow(counts: [TaskWorkspaceFilter: Int]) -> some View {
    let useGlobalCounts = scope == .allTasks && debouncedSearchQuery.isEmpty
    return HStack(spacing: 10) {
      ForgeInlineTabBar(
        options: TaskWorkspaceFilter.allCases,
        selection: $statusFilter,
        title: { filter in
          switch filter {
          case .needsMe, .running:
            let count = useGlobalCounts
              ? (globalActivityStore.statusCounts[filter.rawValue] ?? counts[filter] ?? 0)
              : (counts[filter] ?? 0)
            return count > 0 ? "\(filter.title) \(count)" : filter.title
          case .archived:
            let count = useGlobalCounts ? globalActivityStore.archivedCount : (counts[filter] ?? 0)
            return count > 0 ? "\(filter.title) \(count)" : filter.title
          default:
            return filter.title
          }
        }
      )
      Spacer(minLength: 8)
      ForgeFlatMenuTrigger(
        systemName: "square.grid.2x2",
        helpText: L10n.t("requirements.filter.switchViewMode"),
        title: viewMode.title
      ) {
        ForEach(RequirementViewMode.allCases) { mode in
          Button {
            viewModeRaw = mode.rawValue
          } label: {
            Text(viewMode == mode ? "✓ \(mode.title)" : mode.title)
          }
        }
      }
    }
  }

  @ViewBuilder
  func emptyStateView(hasAnyInScope: Bool) -> some View {
    if activeErrorMessage != nil && !hasAnyInScope {
      ForgeTruthfulEmptyStateView(
        icon: .alertTriangle,
        title: L10n.t("requirements.filter.loadListFailed"),
        message: L10n.t("requirements.filter.retryConnectionHint"),
        primaryActionTitle: L10n.t("task.action.retry"),
        primaryAction: { refreshCurrentScope() }
      )
    } else if hasAnyInScope && (statusFilter != .all || !searchQuery.isEmpty) {
      ForgeTruthfulEmptyStateView(
        icon: .search,
        title: L10n.t("requirements.filter.noMatchingTasks"),
        message: L10n.t("requirements.filter.clearOrChangeKeywords"),
        primaryActionTitle: L10n.t("requirements.filter.clearFilters"),
        primaryAction: {
          statusFilter = .all
          searchQuery = ""
        }
      )
    } else {
      ForgeTruthfulEmptyStateView(
        icon: .layers,
        title: scope == .standalone ? L10n.t("requirements.filter.noStandaloneTasks") : L10n.t("requirements.filter.noTasks"),
        message: L10n.t("requirements.filter.standaloneGoalHint"),
        primaryActionTitle: L10n.t("createRequirement.sheetTitle"),
        primaryAction: { createSheetShown = true }
      )
    }
  }

  func fullSizeTaskCanvas(snapshot: TaskWorkspaceSnapshot) -> some View {
    let sourceRecords: [ForgeRecord] = {
      var byId: [String: ForgeRecord] = [:]
      for item in snapshot.currentItems {
        byId[item.record.recordId] = item.record
      }
      for rec in model.globalActivityRecords where rec.kind == .plan {
        byId[rec.recordId] = rec
      }
      for rec in model.records where rec.kind == .plan {
        byId[rec.recordId] = rec
      }
      if let focusId = canvasFocusRequirementId, byId[focusId] == nil {
        for rec in model.globalActivityRecords where rec.recordId == focusId {
          byId[rec.recordId] = rec
        }
        for rec in model.records where rec.recordId == focusId {
          byId[rec.recordId] = rec
        }
      }
      return Array(byId.values)
    }()
    let activityByReq: [String: DetaillessActivityItem] = {
      var map: [String: DetaillessActivityItem] = [:]
      for item in model.globalActivityItems { map[item.requirementId] = item }
      for item in model.cachedScopedActivityItems { map[item.requirementId] = item }
      for item in snapshot.currentItems {
        if let act = item.activity { map[item.id] = act }
      }
      return map
    }()
    return RequirementSpatialCanvasView(
      records: sourceRecords,
      activityByRequirementId: activityByReq,
      focusRequirementId: canvasFocusRequirementId,
      onClearFocus: { canvasFocusRequirementId = nil },
      statusResolver: statusFromRecord,
      onInspect: { picked in
        selectedTaskId = picked.id
        viewModeRaw = RequirementViewMode.tree.rawValue
      },
      onOpenActivity: { activityId in
        ForgeWindowRouter.shared.openActivityPanel(itemId: activityId)
      },
      onContinueInBot: { picked in
        onContinueInBot(
          L10n.t("requirements.action.continueTask", "\(picked.record.title)", "\(picked.activity?.taskRef ?? picked.record.recordId)")
        )
      }
    )
  }

  func taskTreeCanvasSheet(for focusItem: RequirementDisplayItem) -> some View {
    let sourceRecords: [ForgeRecord] = {
      var byId: [String: ForgeRecord] = [:]
      for rec in model.globalActivityRecords { byId[rec.recordId] = rec }
      for rec in model.records { byId[rec.recordId] = rec }
      if byId[focusItem.record.recordId] == nil {
        byId[focusItem.record.recordId] = focusItem.record
      }
      return Array(byId.values)
    }()
    let activityByReq: [String: DetaillessActivityItem] = {
      var map: [String: DetaillessActivityItem] = [:]
      for item in model.globalActivityItems { map[item.requirementId] = item }
      for item in model.cachedScopedActivityItems { map[item.requirementId] = item }
      if let act = focusItem.activity { map[focusItem.id] = act }
      return map
    }()
    return VStack(spacing: 0) {
      HStack(spacing: 10) {
        ForgeIcon(systemName: "point.3.connected.trianglepath.dotted", size: 14)
          .foregroundStyle(theme.semantic.accent.color)
        Text(focusItem.record.title)
          .font(.system(size: 14, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
          .lineLimit(1)
        ForgeMetaBadge(text: L10n.t("requirements.filter.taskDependencyTree"), tone: .neutral)
        Spacer()
        Button(L10n.t("botComposerRouting.close")) {
          canvasFocusItem = nil
        }
        .buttonStyle(.forgeSecondary(size: .sm))
        .keyboardShortcut(.cancelAction)
      }
      .padding(.horizontal, 18)
      .padding(.vertical, 12)

      Divider().opacity(0.4)

      RequirementSpatialCanvasView(
        records: sourceRecords,
        activityByRequirementId: activityByReq,
        focusRequirementId: focusItem.id,
        statusResolver: statusFromRecord,
        onInspect: { picked in
          selectedTaskId = picked.id
          canvasFocusItem = nil
        },
        onOpenActivity: { activityId in
          canvasFocusItem = nil
          ForgeWindowRouter.shared.openActivityPanel(itemId: activityId)
        },
        onContinueInBot: { picked in
          canvasFocusItem = nil
          onContinueInBot(
            L10n.t("requirements.action.continueTask", "\(picked.record.title)", "\(picked.activity?.taskRef ?? picked.record.recordId)")
          )
        }
      )
      .frame(maxWidth: .infinity, maxHeight: .infinity)
      .padding(14)
    }
    .frame(minWidth: 760, minHeight: 540)
    .background(theme.surfaces.canvasOpaque.color)
  }
}
