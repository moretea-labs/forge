import SwiftUI

typealias RequirementsWorkspaceHost = NativeWorkspace

/// Dedicated top-level Tasks workspace (backed by canonical Forge Requirement records).
/// Implements 3D status filters, truthful loading/stale-data states, Project decoupling,
/// high-signal 2-line rows, and a split List + Detail layout on desktop.
struct RequirementsWorkspaceView: View {
  @ObservedObject var model: RequirementsWorkspaceHost
  @ObservedObject private var projectCatalogStore: ProjectCatalogStore
  @ObservedObject private var zenStore: ZenAndRecordsStore
  @ObservedObject private var globalActivityStore: GlobalActivityStore
  @Binding var sidebarCollapsed: Bool
  @Binding var selectedTaskId: String?
  let onContinueInBot: (String) -> Void

  init(
    model: RequirementsWorkspaceHost,
    sidebarCollapsed: Binding<Bool>,
    selectedTaskId: Binding<String?> = .constant(nil),
    onContinueInBot: @escaping (String) -> Void
  ) {
    self._model = ObservedObject(wrappedValue: model)
    self._projectCatalogStore = ObservedObject(wrappedValue: model.projectCatalogStore)
    self._zenStore = ObservedObject(wrappedValue: model.zenStore)
    self._globalActivityStore = ObservedObject(wrappedValue: model.globalActivityStore)
    self._sidebarCollapsed = sidebarCollapsed
    self._selectedTaskId = selectedTaskId
    self.onContinueInBot = onContinueInBot
  }

  @State var scope: TaskScope = .allTasks
  @State var searchQuery = ""
  @State private var debouncedSearchQuery = ""
  @State var statusFilter: TaskWorkspaceFilter = .all
  @SceneStorage("forge.v4.requirementsViewMode") var viewModeRaw: String =
    RequirementViewMode.tree.rawValue
  @State var selectedDetail: RequirementRecordDetail?
  @State var detailLoading = false
  @State var detailError: String?
  @State var editingRequirement: RequirementDisplayItem?
  @State var collapsedNodeIds: Set<String> = []
  @State var createSheetShown = false
  @State var loadingProjectScope = false
  @Environment(\.forgeTheme) private var theme

  private var viewMode: RequirementViewMode {
    RequirementViewMode(rawValue: viewModeRaw) ?? .tree
  }

  private func isInitialLoading(allScopeItemsEmpty: Bool) -> Bool {
    switch scope {
    case .allTasks, .standalone:
      return !globalActivityStore.hasLoadedOnce && globalActivityStore.loading
    case .project:
      return loadingProjectScope && allScopeItemsEmpty
    }
  }

  private var activeErrorMessage: String? {
    switch scope {
    case .allTasks, .standalone:
      return globalActivityStore.error
    case .project:
      return model.error ?? globalActivityStore.error
    }
  }

  var body: some View {
    let snapshot = computeWorkspaceSnapshot(query: debouncedSearchQuery)
    let firstLoad = isInitialLoading(allScopeItemsEmpty: snapshot.allScopeItems.isEmpty)
    ForgePageShell(
      title: "",
      showHeaderDivider: false,
      trailing: {
        ForgeFlatIconButton(
          systemName: "arrow.clockwise",
          helpText: "刷新任务列表",
          isLoading: globalActivityStore.loading || loadingProjectScope
        ) {
          refreshCurrentScope()
        }
      }
    ) {
      GeometryReader { proxy in
        let isWide = proxy.size.width >= 820
        if let activeItem = snapshot.selectedItem, viewMode == .tree, !isWide {
          detailPane(for: activeItem, showBackButton: true)
        } else {
          HStack(spacing: 0) {
            listColumn(
              snapshot: snapshot,
              isInitialLoading: firstLoad,
              isSplit: isWide && snapshot.selectedItem != nil && viewMode == .tree
            )
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            if isWide, viewMode == .tree, let activeItem = snapshot.selectedItem {
              Rectangle()
                .fill(theme.strokes.hairline.color)
                .frame(width: 0.5)
              detailPane(for: activeItem, showBackButton: false)
                .frame(width: min(max(proxy.size.width * 0.48, 380), 560))
                .frame(maxHeight: .infinity)
            }
          }
        }
      }
    }
    .task {
      await model.loadGlobalActivityIfNeeded()
      if let currentId = selectedTaskId, selectedDetail?.requirementId != currentId {
        loadDetailForSelection(currentId)
      }
    }
    .task(id: searchQuery) {
      if searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        debouncedSearchQuery = ""
        return
      }
      try? await Task.sleep(nanoseconds: 100_000_000)
      guard !Task.isCancelled else { return }
      debouncedSearchQuery = searchQuery
    }
    .onChange(of: selectedTaskId) { nextId in
      if let nextId {
        loadDetailForSelection(nextId)
      } else {
        selectedDetail = nil
        detailError = nil
      }
    }
    .sheet(item: $editingRequirement) { item in
      RequirementDetailSheet(
        item: item,
        onOpenActivity: { ForgeWindowRouter.shared.openActivityItem($0) },
        onContinueInBot: { target in
          onContinueInBot(
            "继续处理任务：\(target.record.title) (\(target.activity?.taskRef ?? target.record.recordId))"
          )
        },
        loadDetail: { try await model.readGlobalRequirementDetail(item.record.recordId) },
        onRevise: { rev, title, outcome, criteria, priority, remaining in
          await submitRevision(
            item: item, rev: rev, title: title, outcome: outcome,
            criteria: criteria, priority: priority, remaining: remaining
          )
        },
        onTransition: { rev, title, outcome, criteria, state, refs, remaining in
          await submitTransition(
            item: item, rev: rev, title: title, outcome: outcome,
            criteria: criteria, state: state, refs: refs, remaining: remaining
          )
        }
      )
    }
    .sheet(isPresented: $createSheetShown) {
      CreateRequirementSheet(
        projectOptions: projectOptions,
        initialProjectId: defaultCreateProjectId,
        onDismiss: { createSheetShown = false },
        onSubmit: { projectId, repoId, title, outcome, criteria, priority in
          await submitCreateTask(
            projectId: projectId, repoId: repoId, title: title,
            outcome: outcome, criteria: criteria, priority: priority
          )
        }
      )
    }
  }

  private func listColumn(
    snapshot: TaskWorkspaceSnapshot,
    isInitialLoading: Bool,
    isSplit: Bool
  ) -> some View {
    ForgeScrollView {
      LazyVStack(alignment: .leading, spacing: 14) {
        headerRow(totalCount: snapshot.currentItems.count, showCount: !isInitialLoading)
        filterRow(counts: snapshot.filterCounts)
        DataLoadStatusBanner(
          isLoading: globalActivityStore.loading || loadingProjectScope,
          hasCachedData: !snapshot.allScopeItems.isEmpty,
          errorMessage: activeErrorMessage,
          lastLoadedAt: globalActivityStore.lastLoadedAt,
          resourceLabel: "任务进度",
          onRetry: { refreshCurrentScope() },
          onInspectConnection: { ForgeWindowRouter.shared.send(.openSettingsTab(.runtime)) }
        )

        if isInitialLoading {
          ForgeTruthfulLoadingView(title: "正在加载任务…")
        } else if snapshot.currentItems.isEmpty {
          emptyStateView(hasAnyInScope: !snapshot.allScopeItems.isEmpty)
        } else {
          contentBody(currentItems: snapshot.currentItems)
        }
      }
      .frame(maxWidth: isSplit ? .infinity : 960, alignment: .leading)
      .padding(.horizontal, isSplit ? 20 : 32)
      .padding(.vertical, 16)
      .frame(maxWidth: .infinity, alignment: .center)
    }
  }

  @ViewBuilder
  private func contentBody(currentItems: [RequirementDisplayItem]) -> some View {
    switch viewMode {
    case .tree:
      LazyVStack(alignment: .leading, spacing: 4) {
        ForEach(currentItems) { item in
          let activity = item.activity ?? fallbackActivityItem(for: item)
          TaskListRowView(
            item: activity,
            isSelected: selectedTaskId == item.id,
            showProjectLabel: scope == .allTasks,
            onSelect: { selectedTaskId = item.id },
            onOpenActivity: { ForgeWindowRouter.shared.openActivityItem(activity.id) },
            onTriggerPrimary: { triggerRowPrimaryAction(item: item, activity: activity) }
          )
          .equatable()
        }
      }
    case .board:
      RequirementKanbanBoardView(
        items: currentItems,
        onInspect: {
          selectedTaskId = $0.id
          viewModeRaw = RequirementViewMode.tree.rawValue
        },
        onOpenActivity: { ForgeWindowRouter.shared.openActivityItem($0) },
        onContinueInBot: { item in
          onContinueInBot(
            "继续处理任务：\(item.record.title) (\(item.activity?.taskRef ?? item.record.recordId))"
          )
        }
      )
    case .canvas:
      if case .project(_, let repoId, _) = scope, repoId != nil {
        let validIds = Set(currentItems.map(\.id))
        let canvasRecords = model.records.filter {
          $0.kind == .plan || validIds.contains($0.recordId)
        }
        let activityByReq = Dictionary(
          model.cachedScopedActivityItems.map { ($0.requirementId, $0) },
          uniquingKeysWith: { first, _ in first }
        )
        RequirementSpatialCanvasView(
          records: canvasRecords,
          activityByRequirementId: activityByReq,
          statusResolver: statusFromRecord,
          onInspect: {
            selectedTaskId = $0.id
            viewModeRaw = RequirementViewMode.tree.rawValue
          },
          onOpenActivity: { ForgeWindowRouter.shared.openActivityItem($0) },
          onContinueInBot: { item in
            onContinueInBot(
              "继续处理任务：\(item.record.title) (\(item.activity?.taskRef ?? item.record.recordId))"
            )
          }
        )
      } else {
        RequirementsCanvasProjectPickerView(projects: model.projects) { repoId in
          let label = model.projects.first(where: { $0.repoId == repoId })?.displayName ?? "项目"
          selectProjectScope(projectId: repoId, repoId: repoId, label: label)
        }
      }
    }
  }

  private func detailPane(for item: RequirementDisplayItem, showBackButton: Bool) -> some View {
    let activity = item.activity ?? fallbackActivityItem(for: item)
    let linkedPendingRequests = model.relevantUserRequests.filter {
      $0.status == "pending" && $0.targetRequirementId == item.id
    }
    return TaskDetailPaneView(
      item: activity,
      detail: selectedDetail?.requirementId == item.id ? selectedDetail : nil,
      pendingRequests: linkedPendingRequests,
      loading: detailLoading,
      errorMessage: detailError,
      showBackButton: showBackButton,
      onBack: { selectedTaskId = nil },
      onRefresh: { loadDetailForSelection(item.id) },
      onOpenActivity: { ForgeWindowRouter.shared.openActivityItem(activity.id) },
      onContinueInChat: {
        onContinueInBot("继续处理任务：\(item.record.title) (\(activity.taskRef))")
      },
      onOpenInbox: { ForgeWindowRouter.shared.send(.navigateDestination(.inbox)) },
      onEditGoal: { editingRequirement = item },
      onPauseOrResume: {
        onContinueInBot("暂停或调整当前任务：\(item.record.title) (\(activity.taskRef))")
      },
      onCompleteWithEvidence: { refs, clearRemaining in
        guard let detail = selectedDetail, detail.requirementId == item.id else { return }
        Task {
          _ = await submitTransition(
            item: item,
            rev: detail.revision,
            title: detail.title,
            outcome: detail.outcomeStatement,
            criteria: detail.acceptanceCriteria,
            state: "completed",
            refs: refs,
            remaining: clearRemaining ? [] : detail.remainingWork
          )
          loadDetailForSelection(item.id)
        }
      },
      onReopen: {
        guard let detail = selectedDetail, detail.requirementId == item.id else { return }
        Task {
          _ = await submitTransition(
            item: item,
            rev: detail.revision,
            title: detail.title,
            outcome: detail.outcomeStatement,
            criteria: detail.acceptanceCriteria,
            state: "open",
            refs: detail.acceptedEvidenceRefs,
            remaining: detail.remainingWork
          )
          loadDetailForSelection(item.id)
        }
      }
    )
  }

  private func headerRow(totalCount: Int, showCount: Bool) -> some View {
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

      Button("新建任务") {
        createSheetShown = true
      }
      .buttonStyle(.forgePrimary)
    }
  }

  private var scopePickerMenu: some View {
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

  private func filterRow(counts: [TaskWorkspaceFilter: Int]) -> some View {
    HStack(spacing: 10) {
      ForgeInlineTabBar(
        options: TaskWorkspaceFilter.allCases,
        selection: $statusFilter,
        title: { filter in
          switch filter {
          case .needsMe, .running:
            let count = counts[filter] ?? 0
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
  private func emptyStateView(hasAnyInScope: Bool) -> some View {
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
