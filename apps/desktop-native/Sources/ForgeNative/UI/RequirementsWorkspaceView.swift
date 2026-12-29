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
  var onSummonBot: ((ForgeBotSummonRequest) -> Void)? = nil

  init(
    model: RequirementsWorkspaceHost,
    sidebarCollapsed: Binding<Bool>,
    selectedTaskId: Binding<String?> = .constant(nil),
    onContinueInBot: @escaping (String) -> Void,
    onSummonBot: ((ForgeBotSummonRequest) -> Void)? = nil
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
    self.onSummonBot = onSummonBot
  }

  @State private var scope: TaskScope = .allTasks
  @State private var searchQuery = ""
  @State private var debouncedSearchQuery = ""
  @State private var statusFilter: TaskWorkspaceFilter = .all
  @State private var priorityFilter = "all"
  @State private var funnelFilter: RequirementFunnelFilter = .all
  @State private var journeyTagFilter = "all"
  @SceneStorage("forge.v4.requirementsViewMode") var viewModeRaw: String =
    RequirementViewMode.tree.rawValue
  @State private var selectedDetail: RequirementRecordDetail?
  @State private var detailLoading = false
  @State private var detailError: String?
  @State private var editingRequirement: RequirementDisplayItem?
  @State private var canvasFocusItem: RequirementDisplayItem?
  @State private var canvasFocusRequirementId: String?
  @State private var createSheetShown = false
  @State private var cleanupSheetShown = false
  @State private var loadingProjectScope = false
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

  private func refreshScope() {
    refreshCurrentScope(
      scope: scope, statusFilter: statusFilter, debouncedSearchQuery: debouncedSearchQuery)
  }

  private func loadDetail(_ requirementId: String) {
    loadDetailForSelection(
      requirementId,
      selectedDetail: $selectedDetail,
      detailLoading: $detailLoading,
      detailError: $detailError
    )
  }

  var body: some View {
    let snapshot = computeWorkspaceSnapshot(
      scope: scope,
      statusFilter: statusFilter,
      priorityFilter: priorityFilter,
      funnelFilter: funnelFilter,
      journeyTagFilter: journeyTagFilter,
      query: debouncedSearchQuery
    )
    let firstLoad = isInitialLoading(allScopeItemsEmpty: snapshot.allScopeItems.isEmpty)
    let totalCount = Self.resolveHeaderCount(
      scope: scope,
      statusFilter: statusFilter,
      priorityFilter: priorityFilter,
      funnelFilter: funnelFilter,
      journeyTagFilter: journeyTagFilter,
      searchQuery: debouncedSearchQuery,
      currentItemsCount: snapshot.currentItems.count,
      globalTotalCount: globalActivityStore.totalCount,
      globalStatusCounts: globalActivityStore.statusCounts
    )
    ForgePageShell(
      title: L10n.t("nav.requirements"),
      metaBadge: !firstLoad ? (.neutral, "\(totalCount)") : nil,
      showHeaderDivider: true,
      leadingExtra: {
        HStack(spacing: 8) {
          scopePickerMenu(
            scope: $scope,
            onSelectProjectScope: { projectId, repoId, label in
              selectProjectScope(
                projectId: projectId,
                repoId: repoId,
                label: label,
                scope: $scope,
                loadingProjectScope: $loadingProjectScope
              )
            },
            onRefreshScope: refreshScope
          )
          if case .project(let projectId, let repoId, let label) = scope {
            let openItems = snapshot.allScopeItems.filter {
              $0.status != .delivered && $0.status != .cancelled
            }
            ProjectAutopilotPopover(
              projectId: projectId,
              repoId: repoId,
              projectLabel: label,
              defaultRequirementPriority: model.semanticProjects.first(where: {
                $0.projectId == projectId
              })?.defaultRequirementPriority,
              availableModels: {
                var seen = Set<String>()
                var ordered: [String] = []
                for profile in model.localApiSettings?.profiles ?? [] {
                  for candidate in [profile.model] + profile.availableModels {
                    let trimmed = candidate.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !trimmed.isEmpty, seen.insert(trimmed).inserted {
                      ordered.append(trimmed)
                    }
                  }
                }
                return ordered
              }(),
              openRequirementItems: openItems,
              autopilotStatuses: model.planningAutopilotStatuses,
              onAdvanceRequirement: { reqId, override in
                await model.executeAutopilotAction(
                  requirementId: reqId,
                  operation: "authorize_and_start",
                  policyOverride: override
                )
              }
            )
          }
        }
      },
      trailing: {
        HStack(spacing: 8) {
          ForgeSearchField(placeholder: L10n.t("requirements.searchTasks"), text: $searchQuery)
            .frame(width: 180)
          Button(L10n.t("requirements.cleanHistory")) {
            cleanupSheetShown = true
          }
          .buttonStyle(.forgeSecondary(size: .sm))
          Button(L10n.t("createRequirement.sheetTitle")) {
            createSheetShown = true
          }
          .buttonStyle(.forgePrimary(size: .sm))
          ForgeFlatIconButton(
            systemName: "arrow.clockwise",
            helpText: L10n.t("requirements.refreshTaskList"),
            isLoading: globalActivityStore.loading || loadingProjectScope
          ) {
            refreshScope()
          }
        }
      }
    ) {
      GeometryReader { proxy in
        let isWide = proxy.size.width >= 820
        if viewMode == .canvas {
          VStack(alignment: .leading, spacing: 12) {
            filterRow(
              counts: snapshot.filterCounts,
              funnelCounts: snapshot.funnelCounts,
              availableJourneyTags: snapshot.availableJourneyTags,
              scope: scope,
              debouncedSearchQuery: debouncedSearchQuery,
              statusFilter: $statusFilter,
              priorityFilter: $priorityFilter,
              funnelFilter: $funnelFilter,
              journeyTagFilter: $journeyTagFilter
            )
            .padding(.horizontal, 24)
            .padding(.top, 14)
            DataLoadStatusBanner(
              isLoading: globalActivityStore.loading || loadingProjectScope,
              hasCachedData: !snapshot.allScopeItems.isEmpty,
              errorMessage: activeErrorMessage,
              lastLoadedAt: globalActivityStore.lastLoadedAt,
              resourceLabel: L10n.t("requirements.taskProgress"),
              onRetry: { refreshScope() },
              onInspectConnection: { ForgeWindowRouter.shared.send(.openSettingsTab(.runtime)) }
            )
            .padding(.horizontal, 24)
            if firstLoad {
              ForgeTruthfulLoadingView(title: L10n.t("requirements.loadingTasks"))
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if snapshot.currentItems.isEmpty {
              emptyStateView(
                hasAnyInScope: !snapshot.allScopeItems.isEmpty,
                scope: scope,
                statusFilter: $statusFilter,
                priorityFilter: $priorityFilter,
                funnelFilter: $funnelFilter,
                journeyTagFilter: $journeyTagFilter,
                searchQuery: $searchQuery,
                createSheetShown: $createSheetShown,
                onRefreshScope: refreshScope
              )
              .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
              fullSizeTaskCanvas(
                snapshot: snapshot, canvasFocusRequirementId: $canvasFocusRequirementId
              )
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
              isSplit: isWide && snapshot.selectedItem != nil && viewMode == .tree,
              containerWidth: proxy.size.width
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
      async let activityLoad: Void = model.loadGlobalActivityIfNeeded()
      async let requestsLoad: Void = model.loadUserRequests(includeAllProjects: true)
      _ = await (activityLoad, requestsLoad)
      if let currentId = selectedTaskId, selectedDetail?.requirementId != currentId {
        loadDetail(currentId)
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
      refreshScope()
    }
    .onChange(of: debouncedSearchQuery) { _ in
      refreshScope()
    }
    .onChange(of: selectedTaskId) { nextId in
      if let nextId {
        loadDetail(nextId)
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
          summonBotForRequirement(target)
        },
        loadDetail: { try await model.readGlobalRequirementDetail(item.record.recordId) },
        onRevise: { rev, title, outcome, criteria, priority, remaining in
          await submitRevision(
            item: item, rev: rev, title: title, outcome: outcome,
            criteria: criteria, priority: priority, remaining: remaining,
            scope: scope,
            onRefreshScope: refreshScope
          )
        },
        onTransition: { rev, title, outcome, criteria, state, refs, remaining in
          await submitTransition(
            item: item, rev: rev, title: title, outcome: outcome,
            criteria: criteria, state: state, refs: refs, remaining: remaining,
            scope: scope,
            onRefreshScope: refreshScope
          )
        },
        onMarkReconciled: { detail in
          await submitRevision(
            item: item, rev: detail.revision, title: detail.title, outcome: detail.outcomeStatement,
            criteria: detail.acceptanceCriteria, priority: detail.priority,
            remaining: detail.remainingWork, reconcileRequired: false,
            scope: scope,
            onRefreshScope: refreshScope
          )
        }
      )
    }
    .sheet(item: $canvasFocusItem) { focusItem in
      taskTreeCanvasSheet(for: focusItem, canvasFocusItem: $canvasFocusItem)
    }
    .sheet(isPresented: $cleanupSheetShown) {
      HistoryCleanupSheet {
        refreshScope()
      }
    }
    .sheet(isPresented: $createSheetShown) {
      CreateRequirementSheet(
        projectOptions: projectOptions,
        initialProjectId: defaultCreateProjectId(scope: scope),
        onDismiss: { createSheetShown = false },
        onSubmit: { projectId, repoId, title, outcome, criteria, priority, requirementId in
          await submitCreateTask(
            projectId: projectId, repoId: repoId, title: title,
            outcome: outcome, criteria: criteria, priority: priority,
            requirementId: requirementId,
            onRefreshScope: refreshScope
          )
        }
      )
    }
  }

  private func listColumn(
    snapshot: TaskWorkspaceSnapshot,
    isInitialLoading: Bool,
    isSplit: Bool,
    containerWidth: CGFloat
  ) -> some View {
    let useFullWidth = isSplit || viewMode == .board
    return ForgeScrollView {
      LazyVStack(alignment: .leading, spacing: 14) {
        filterRow(
          counts: snapshot.filterCounts,
          funnelCounts: snapshot.funnelCounts,
          availableJourneyTags: snapshot.availableJourneyTags,
          scope: scope,
          debouncedSearchQuery: debouncedSearchQuery,
          statusFilter: $statusFilter,
          priorityFilter: $priorityFilter,
          funnelFilter: $funnelFilter,
          journeyTagFilter: $journeyTagFilter
        )
        DataLoadStatusBanner(
          isLoading: globalActivityStore.loading || loadingProjectScope,
          hasCachedData: !snapshot.allScopeItems.isEmpty,
          errorMessage: activeErrorMessage,
          lastLoadedAt: globalActivityStore.lastLoadedAt,
          resourceLabel: L10n.t("requirements.taskProgress"),
          onRetry: { refreshScope() },
          onInspectConnection: { ForgeWindowRouter.shared.send(.openSettingsTab(.runtime)) }
        )

        if isInitialLoading {
          ForgeTruthfulLoadingView(title: L10n.t("requirements.loadingTasks"))
        } else if snapshot.currentItems.isEmpty {
          emptyStateView(
            hasAnyInScope: !snapshot.allScopeItems.isEmpty,
            scope: scope,
            statusFilter: $statusFilter,
            priorityFilter: $priorityFilter,
            funnelFilter: $funnelFilter,
            journeyTagFilter: $journeyTagFilter,
            searchQuery: $searchQuery,
            createSheetShown: $createSheetShown,
            onRefreshScope: refreshScope
          )
        } else {
          contentBody(
            currentItems: snapshot.currentItems, boardAvailableWidth: max(0, containerWidth - 40))
        }
      }
      .frame(maxWidth: useFullWidth ? .infinity : 960, alignment: .leading)
      .padding(.horizontal, useFullWidth ? 20 : 32)
      .padding(.vertical, 16)
      .frame(maxWidth: .infinity, alignment: .center)
    }
  }

  @ViewBuilder
  private func contentBody(currentItems: [RequirementDisplayItem], boardAvailableWidth: CGFloat)
    -> some View
  {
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
            onTriggerPrimary: {
              triggerRowPrimaryAction(
                item: item,
                activity: activity,
                selectedDetail: selectedDetail,
                onRefreshScope: refreshScope
              )
            }
          )
          .equatable()
          .contextMenu {
            if isItemTerminal || isItemArchived {
              if isItemArchived {
                Button(L10n.t("requirements.unarchive")) {
                  Task {
                    if await model.unarchiveRequirement(item.id) {
                      if selectedTaskId == item.id { selectedTaskId = nil }
                      refreshScope()
                    }
                  }
                }
              } else {
                Button(L10n.t("requirements.archiveCompletedTasks")) {
                  Task {
                    if await model.archiveRequirement(item.id) {
                      if selectedTaskId == item.id { selectedTaskId = nil }
                      refreshScope()
                    }
                  }
                }
              }
              Divider()
              Button(L10n.t("historyCleanup.permanentDelete"), role: .destructive) {
                Task {
                  if await model.deleteRequirement(item.id) {
                    if selectedTaskId == item.id { selectedTaskId = nil }
                    refreshScope()
                  }
                }
              }
            }
          }
        }
        if Self.shouldShowGlobalPagination(scope: scope, hasMore: globalActivityStore.hasMore) {
          HStack(spacing: 8) {
            if globalActivityStore.loadingMore {
              ProgressView().controlSize(.small)
              Text(L10n.t("requirements.loadingMore"))
                .font(.system(size: 12))
                .foregroundStyle(theme.ink.secondary.color)
            } else {
              Button(
                L10n.t(
                  "requirements.loadMoreProgress", "\(globalActivityStore.records.count)",
                  "\(globalActivityStore.totalCount)")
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
        availableWidth: boardAvailableWidth,
        onInspect: {
          selectedTaskId = $0.id
          viewModeRaw = RequirementViewMode.tree.rawValue
        },
        onOpenActivity: { ForgeWindowRouter.shared.openActivityPanel(itemId: $0) },
        onContinueInBot: { item in
          summonBotForRequirement(item)
        }
      )
    case .canvas:
      EmptyView()
    }
  }

  private func detailPane(for item: RequirementDisplayItem, showBackButton: Bool) -> some View {
    let activity = item.activity ?? fallbackActivityItem(for: item)
    let currentDetail = selectedDetail?.requirementId == item.id ? selectedDetail : nil
    let linkedPendingRequests = model.userRequests.filter {
      $0.status == "pending" && $0.targetRequirementId == item.id
    }
    return TaskDetailPaneView(
      item: activity,
      detail: currentDetail,
      releaseRepositoryId: item.record.repositoryId,
      pendingRequests: linkedPendingRequests,
      loading: detailLoading,
      errorMessage: detailError,
      showBackButton: showBackButton,
      onBack: { selectedTaskId = nil },
      onRefresh: { loadDetail(item.id) },
      onOpenTreeCanvas: {
        canvasFocusRequirementId = item.id
        viewModeRaw = RequirementViewMode.canvas.rawValue
      },
      onOpenActivity: { ForgeWindowRouter.shared.openActivityPanel(itemId: activity.id) },
      onContinueInChat: {
        summonBotForRequirement(item)
      },
      onHandleDecision: {
        let req = makeDecisionSummonRequest(
          item: item, activity: activity, detail: currentDetail,
          pendingRequest: linkedPendingRequests.first
        )
        if let onSummonBot { onSummonBot(req) } else { onContinueInBot(req.prompt) }
      },
      onResolvePendingRequest: { request, decision in
        Task {
          let ok = await model.resolveUserRequest(request, decision: decision, source: .taskDetail)
          if ok {
            loadDetail(item.id)
            await model.refreshPlanningAutopilotStatuses()
          }
        }
      },
      onContinueDecisionInChat: { request in
        let req = makeDecisionSummonRequest(
          item: item, activity: activity, detail: currentDetail,
          pendingRequest: request
        )
        if let onSummonBot { onSummonBot(req) } else { onContinueInBot(req.prompt) }
      },
      isResolvingDecision: userRequestsStatusStore.resolving,
      decisionError: userRequestsStatusStore.error,
      topologySnapshot: model.cachedActivityTopology(for: activity),
      autopilotStatus: model.planningAutopilotStatuses[activity.requirementId],
      autopilotOutcomeUnknown: model.autopilotOutcomeUnknown(for: activity.requirementId),
      availableAutopilotModels: {
        var seen = Set<String>()
        var ordered: [String] = []
        for profile in model.localApiSettings?.profiles ?? [] {
          for candidate in [profile.model] + profile.availableModels {
            let trimmed = candidate.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty, seen.insert(trimmed).inserted {
              ordered.append(trimmed)
            }
          }
        }
        return ordered
      }(),
      loadRuntimeObservation: {
        try await model.readGlobalTaskRuntimeObservation(activity.requirementId)
      },
      onControlAutopilot: { op, policyOverride in
        _ = await model.executeAutopilotAction(
          requirementId: activity.requirementId,
          operation: op,
          policyOverride: policyOverride
        )
      },
      onSelectBranch: { branchId in
        selectedTaskId = branchId
      },
      onEditGoal: { editingRequirement = item },
      onPauseOrResume: {
        onContinueInBot(
          L10n.t("requirements.pauseOrAdjustTask", "\(item.record.title)", "\(activity.taskRef)"))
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
            remaining: clearRemaining ? [] : detail.remainingWork,
            scope: scope,
            onRefreshScope: refreshScope
          )
          loadDetail(item.id)
        }
      },
      onReopen: {
        guard let d = selectedDetail, d.requirementId == item.id else { return }
        Task {
          _ = await submitTransition(
            item: item, rev: d.revision, title: d.title, outcome: d.outcomeStatement,
            criteria: d.acceptanceCriteria, state: "open", refs: d.acceptedEvidenceRefs,
            remaining: d.remainingWork, scope: scope, onRefreshScope: refreshScope
          )
          loadDetail(item.id)
        }
      },
      onMarkReconciled: { d in
        Task {
          _ = await submitRevision(
            item: item, rev: d.revision, title: d.title, outcome: d.outcomeStatement,
            criteria: d.acceptanceCriteria, priority: d.priority, remaining: d.remainingWork,
            reconcileRequired: false, scope: scope, onRefreshScope: refreshScope
          )
          loadDetail(item.id)
        }
      },
      isArchived: item.record.archivedAt != nil || selectedDetail?.archivedAt != nil,
      onArchive: { Task { if await model.archiveRequirement(item.id) { selectedTaskId = nil; refreshScope() } } },
      onUnarchive: { Task { if await model.unarchiveRequirement(item.id) { selectedTaskId = nil; refreshScope() } } },
      onDelete: { Task { if await model.deleteRequirement(item.id) { selectedTaskId = nil; refreshScope() } } }
    )
  }
}
