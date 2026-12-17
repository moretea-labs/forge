import SwiftUI

typealias RequirementsWorkspaceHost = NativeWorkspace

/// Dedicated top-level Tasks workspace (backed by canonical Forge Requirement records).
/// Implements 3D status filters, truthful loading/stale-data states, Project decoupling,
/// high-signal 2-line rows, and a split List + Detail layout on desktop.
struct RequirementsWorkspaceView: View {
  @ObservedObject var model: RequirementsWorkspaceHost
  @ObservedObject var projectCatalogStore: ProjectCatalogStore
  @ObservedObject private var zenStore: ZenAndRecordsStore
  @ObservedObject var globalActivityStore: GlobalActivityStore
  @ObservedObject private var automationStore: AutomationWorkspaceStore
  @ObservedObject private var userRequestsStatusStore: UserRequestsStatusStore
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
    self._automationStore = ObservedObject(wrappedValue: model.automationStore)
    self._userRequestsStatusStore = ObservedObject(wrappedValue: model.userRequestsStatusStore)
    self._sidebarCollapsed = sidebarCollapsed
    self._selectedTaskId = selectedTaskId
    self.onContinueInBot = onContinueInBot
  }

  @State var scope: TaskScope = .allTasks
  @State var searchQuery = ""
  @State var debouncedSearchQuery = ""
  @State var statusFilter: TaskWorkspaceFilter = .all
  @SceneStorage("forge.v4.requirementsViewMode") var viewModeRaw: String =
    RequirementViewMode.tree.rawValue
  @State var selectedDetail: RequirementRecordDetail?
  @State var detailLoading = false
  @State var detailError: String?
  @State var editingRequirement: RequirementDisplayItem?
  @State var canvasFocusItem: RequirementDisplayItem?
  @State var canvasFocusRequirementId: String?
  @State var collapsedNodeIds: Set<String> = []
  @State var createSheetShown = false
  @State var cleanupSheetShown = false
  @State var loadingProjectScope = false
  @Environment(\.forgeTheme) var theme

  var viewMode: RequirementViewMode {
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

  var activeErrorMessage: String? {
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
    let totalCount = max(snapshot.currentItems.count, globalActivityStore.totalCount)
    ForgePageShell(
      title: "任务",
      metaBadge: !firstLoad ? (.neutral, "\(totalCount)") : nil,
      showHeaderDivider: true,
      leadingExtra: {
        scopePickerMenu
      },
      trailing: {
        HStack(spacing: 8) {
          ForgeSearchField(placeholder: "搜索任务", text: $searchQuery)
            .frame(width: 180)
          Button("清理历史") {
            cleanupSheetShown = true
          }
          .buttonStyle(.forgeSecondary(size: .sm))
          Button("新建任务") {
            createSheetShown = true
          }
          .buttonStyle(.forgePrimary(size: .sm))
          ForgeFlatIconButton(
            systemName: "arrow.clockwise",
            helpText: "刷新任务列表",
            isLoading: globalActivityStore.loading || loadingProjectScope
          ) {
            refreshCurrentScope()
          }
        }
      }
    ) {
      GeometryReader { proxy in
        let isWide = proxy.size.width >= 820
        if viewMode == .canvas {
          VStack(alignment: .leading, spacing: 12) {
            filterRow(counts: snapshot.filterCounts)
              .padding(.horizontal, 24)
              .padding(.top, 14)
            DataLoadStatusBanner(
              isLoading: globalActivityStore.loading || loadingProjectScope,
              hasCachedData: !snapshot.allScopeItems.isEmpty,
              errorMessage: activeErrorMessage,
              lastLoadedAt: globalActivityStore.lastLoadedAt,
              resourceLabel: "任务进度",
              onRetry: { refreshCurrentScope() },
              onInspectConnection: { ForgeWindowRouter.shared.send(.openSettingsTab(.runtime)) }
            )
            .padding(.horizontal, 24)
            if firstLoad {
              ForgeTruthfulLoadingView(title: "正在加载任务…")
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if snapshot.currentItems.isEmpty {
              emptyStateView(hasAnyInScope: !snapshot.allScopeItems.isEmpty)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
              fullSizeTaskCanvas(snapshot: snapshot)
                .padding(.horizontal, 20)
                .padding(.bottom, 16)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
          }
          .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else if let activeItem = snapshot.selectedItem, viewMode == .tree, !isWide {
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
    .onChange(of: statusFilter) { _ in
      refreshCurrentScope()
    }
    .onChange(of: debouncedSearchQuery) { _ in
      refreshCurrentScope()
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
        onOpenActivity: { ForgeWindowRouter.shared.openActivityPanel(itemId: $0) },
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
    .sheet(item: $canvasFocusItem) { focusItem in
      taskTreeCanvasSheet(for: focusItem)
    }
    .sheet(isPresented: $cleanupSheetShown) {
      HistoryCleanupSheet {
        refreshCurrentScope()
      }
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
          let isItemArchived = item.record.archivedAt != nil
          let isItemTerminal = item.status == .delivered || item.status == .cancelled
          TaskListRowView(
            item: activity,
            isSelected: selectedTaskId == item.id,
            showProjectLabel: scope == .allTasks,
            onSelect: { selectedTaskId = item.id },
            onOpenActivity: { ForgeWindowRouter.shared.openActivityPanel(itemId: activity.id) },
            onTriggerPrimary: { triggerRowPrimaryAction(item: item, activity: activity) }
          )
          .equatable()
          .contextMenu {
            if isItemTerminal || isItemArchived {
              if isItemArchived {
                Button("取消归档") {
                  Task {
                    if await model.unarchiveRequirement(item.id) {
                      if selectedTaskId == item.id { selectedTaskId = nil }
                      refreshCurrentScope()
                    }
                  }
                }
              } else {
                Button("归档已完成任务") {
                  Task {
                    if await model.archiveRequirement(item.id) {
                      if selectedTaskId == item.id { selectedTaskId = nil }
                      refreshCurrentScope()
                    }
                  }
                }
              }
              Divider()
              Button("永久删除", role: .destructive) {
                Task {
                  if await model.deleteRequirement(item.id) {
                    if selectedTaskId == item.id { selectedTaskId = nil }
                    refreshCurrentScope()
                  }
                }
              }
            }
          }
        }
        if globalActivityStore.hasMore {
          HStack(spacing: 8) {
            if globalActivityStore.loadingMore {
              ProgressView().controlSize(.small)
              Text("正在加载更多…")
                .font(.system(size: 12))
                .foregroundStyle(theme.ink.secondary.color)
            } else {
              Button(
                "加载更多（已加载 \(globalActivityStore.records.count) / 共 \(globalActivityStore.totalCount) 条）"
              ) {
                Task { await model.loadMoreGlobalActivity() }
              }
              .buttonStyle(.forgeGhost)
            }
          }
          .frame(maxWidth: .infinity)
          .padding(.vertical, 10)
          .onAppear {
            Task { await model.loadMoreGlobalActivity() }
          }
        }
      }
    case .board:
      RequirementKanbanBoardView(
        items: currentItems,
        onInspect: {
          selectedTaskId = $0.id
          viewModeRaw = RequirementViewMode.tree.rawValue
        },
        onOpenActivity: { ForgeWindowRouter.shared.openActivityPanel(itemId: $0) },
        onContinueInBot: { item in
          onContinueInBot(
            "继续处理任务：\(item.record.title) (\(item.activity?.taskRef ?? item.record.recordId))"
          )
        }
      )
    case .canvas:
      EmptyView()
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
      onOpenTreeCanvas: {
        canvasFocusRequirementId = item.id
        viewModeRaw = RequirementViewMode.canvas.rawValue
      },
      onOpenActivity: { ForgeWindowRouter.shared.openActivityPanel(itemId: activity.id) },
      onContinueInChat: {
        onContinueInBot("继续处理任务：\(item.record.title) (\(activity.taskRef))")
      },
      onResolvePendingRequest: { request, decision in
        Task { await model.resolveUserRequest(request, decision: decision, source: .taskDetail) }
      },
      topologySnapshot: model.cachedActivityTopology(for: activity),
      autopilotStatus: model.planningAutopilotStatuses[activity.requirementId],
      autopilotOutcomeUnknown: model.autopilotOutcomeUnknown(for: activity.requirementId),
      loadRuntimeObservation: {
        try await model.readGlobalTaskRuntimeObservation(activity.requirementId)
      },
      onControlAutopilot: { op in
        _ = await model.controlAutopilot(requirementId: activity.requirementId, operation: op)
      },
      onSelectBranch: { branchId in
        selectedTaskId = branchId
      },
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
      },
      isArchived: item.record.archivedAt != nil || selectedDetail?.archivedAt != nil,
      onArchive: {
        Task {
          if await model.archiveRequirement(item.id) {
            selectedTaskId = nil
            refreshCurrentScope()
          }
        }
      },
      onUnarchive: {
        Task {
          if await model.unarchiveRequirement(item.id) {
            selectedTaskId = nil
            refreshCurrentScope()
          }
        }
      },
      onDelete: {
        Task {
          if await model.deleteRequirement(item.id) {
            selectedTaskId = nil
            refreshCurrentScope()
          }
        }
      }
    )
  }

}
