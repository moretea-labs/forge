import SwiftUI

extension RequirementsWorkspaceView {
  func headerRow(totalCount: Int, showCount: Bool) -> some View {
    HStack(spacing: 10) {
      Text("任务")
        .font(.system(size: 22, weight: .semibold))
        .foregroundStyle(theme.ink.primary.color)

      scopePickerMenu

      if showCount {
        Text("\(totalCount)")
          .font(.system(size: 12, design: .monospaced))
          .foregroundStyle(theme.ink.tertiary.color)
      }

      Spacer(minLength: 8)

      ForgeSearchField(placeholder: "搜索任务", text: $searchQuery)
        .frame(width: 190)

      Button("清理历史") {
        cleanupSheetShown = true
      }
      .buttonStyle(.forgeSecondary)

      Button("新建任务") {
        createSheetShown = true
      }
      .buttonStyle(.forgePrimary)
    }
  }

  var scopePickerMenu: some View {
    Menu {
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
    } label: {
      HStack(spacing: 5) {
        ForgeIcon(.folder, size: 12)
          .foregroundStyle(theme.ink.secondary.color)
        Text(scopeLabel)
          .font(.system(size: 12.5, weight: .medium))
          .foregroundStyle(theme.ink.primary.color)
        ForgeIcon(.chevronDown, size: 9)
          .foregroundStyle(theme.ink.tertiary.color)
      }
      .padding(.horizontal, 10)
      .frame(height: 28)
      .background(theme.surfaces.controlSecondary.color, in: Capsule())
    }
    .menuStyle(.borderlessButton)
    .fixedSize()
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
}
