import SwiftUI

extension RequirementsWorkspaceView {
  var scopePickerMenu: some View {
    ForgeFlatMenuTrigger(
      systemName: "folder",
      helpText: "切换任务范围",
      title: scopeLabel
    ) {
      Button {
        scope = .allTasks
        Task { await model.loadGlobalActivityIfNeeded() }
      } label: {
        Text(scope == .allTasks ? "✓ 全部任务" : "全部任务")
      }
      Button {
        scope = .standalone
        Task { await model.loadGlobalActivityIfNeeded() }
      } label: {
        Text(scope == .standalone ? "✓ 独立任务" : "独立任务")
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
    HStack(spacing: 10) {
      ForgeInlineTabBar(
        options: TaskWorkspaceFilter.allCases,
        selection: $statusFilter,
        title: { filter in
          switch filter {
          case .needsMe, .running:
            let count = globalActivityStore.statusCounts[filter.rawValue] ?? counts[filter] ?? 0
            return count > 0 ? "\(filter.title) \(count)" : filter.title
          case .archived:
            let count = globalActivityStore.archivedCount
            return count > 0 ? "\(filter.title) \(count)" : filter.title
          default:
            return filter.title
          }
        }
      )
      Spacer(minLength: 8)
      ForgeFlatMenuTrigger(
        systemName: "square.grid.2x2",
        helpText: "切换视图模式",
        title: viewMode.rawValue
      ) {
        ForEach(RequirementViewMode.allCases) { mode in
          Button {
            viewModeRaw = mode.rawValue
          } label: {
            Text(viewMode == mode ? "✓ \(mode.rawValue)" : mode.rawValue)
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
        title: "暂时无法读取任务列表",
        message: "请重试或检查连接状态；连接恢复后将自动显示最新任务。",
        primaryActionTitle: "重试",
        primaryAction: { refreshCurrentScope() }
      )
    } else if hasAnyInScope && (statusFilter != .all || !searchQuery.isEmpty) {
      ForgeTruthfulEmptyStateView(
        icon: .search,
        title: "当前筛选条件下没有匹配任务",
        message: "可以清除筛选或更换关键词查看全部任务。",
        primaryActionTitle: "清除筛选",
        primaryAction: {
          statusFilter = .all
          searchQuery = ""
        }
      )
    } else {
      ForgeTruthfulEmptyStateView(
        icon: .layers,
        title: scope == .standalone ? "暂无独立任务" : "暂无任务",
        message: "直接创建一个目标，无需先配置仓库或项目上下文。",
        primaryActionTitle: "新建任务",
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
          "继续处理任务：\(picked.record.title) (\(picked.activity?.taskRef ?? picked.record.recordId))"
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
        ForgeMetaBadge(text: "任务关系树", tone: .neutral)
        Spacer()
        Button("关闭") {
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
            "继续处理任务：\(picked.record.title) (\(picked.activity?.taskRef ?? picked.record.recordId))"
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
