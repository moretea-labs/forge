import AppKit
import ForgeExtensionHost
import SwiftUI

/// Open-canvas Spatial Workflow Directory (Figure-4 ChatGPT/Codex aesthetic):
/// zero prose clutter, zero card walls, single monochrome action menu, 2-column open grid.
struct WorkflowsWorkspaceView: View {
  let model: NativeWorkspace
  @ObservedObject private var governanceStore: WorkflowGovernanceStore
  @ObservedObject private var botControlStore: RuntimeBotControlStore
  @ObservedObject private var navigationStore: NavigationAndSearchStore
  @ObservedObject private var automationStore: AutomationWorkspaceStore
  @ObservedObject private var globalActivityStore: GlobalActivityStore
  let repoId: String?
  @Binding var tab: AutomationTab
  @Binding var sidebarCollapsed: Bool
  let onContinueInBot: (String) -> Void
  init(
    model: NativeWorkspace,
    repoId: String?,
    tab: Binding<AutomationTab>,
    sidebarCollapsed: Binding<Bool>,
    onContinueInBot: @escaping (String) -> Void
  ) {
    self.model = model
    self.repoId = repoId
    self._tab = tab
    self._automationStore = ObservedObject(wrappedValue: model.automationStore)
    self._governanceStore = ObservedObject(wrappedValue: model.governanceStore)
    self._botControlStore = ObservedObject(wrappedValue: model.runtimeBotControlStore)
    self._navigationStore = ObservedObject(wrappedValue: model.navigationStore)
    self._globalActivityStore = ObservedObject(wrappedValue: model.globalActivityStore)
    self._sidebarCollapsed = sidebarCollapsed
    self.onContinueInBot = onContinueInBot
  }
  @State private var filter: WorkflowFilterTab = .all
  @State private var searchQuery = ""
  @State private var debouncedSearchQuery = ""
  @State private var togglingWorkflowId: String?
  @State private var configuringWorkflow: WorkflowCatalogItem?
  @State private var runningWorkflow: WorkflowCatalogItem?
  @State private var runningWorkflowPrefill: [String: WorkflowConfigValue] = [:]
  @State private var promotingDraft: WorkflowPromotionDraft?
  @State private var pendingUninstallWorkflow: WorkflowCatalogItem?
  @State private var updatingPackageWorkflow: WorkflowCatalogItem?
  @State private var exportingPackageWorkflow: WorkflowCatalogItem?
  @State private var showInstallSheet = false
  @State private var showAddPopover = false
  @State private var showMemoryPickerSheet = false
  @State private var scheduleEditorWorkflow: WorkflowCatalogItem?
  @State private var pendingReconcileWorkflowIds: Set<String> = []
  @State private var followUpBadges: [String: WorkflowFollowUpBadgeState] = [:]
  @SceneStorage("forge.v4.workflowViewMode") private var viewModeRaw: String = WorkflowViewMode.list
    .rawValue
  private var viewMode: WorkflowViewMode {
    get { WorkflowViewMode(rawValue: viewModeRaw) ?? .list }
    nonmutating set { viewModeRaw = newValue.rawValue }
  }
  private var viewModeBinding: Binding<WorkflowViewMode> {
    Binding(get: { viewMode }, set: { viewModeRaw = $0.rawValue })
  }
  @State private var canvasWorkflowId: String?
  @Environment(\.forgeTheme) private var theme
  private func computeFilteredWorkflows(from catalog: [WorkflowCatalogItem])
    -> [WorkflowCatalogItem]
  {
    let q = debouncedSearchQuery
    return catalog.filter { wf in
      let matchesFilter: Bool = {
        switch filter {
        case .all: return true
        case .active: return wf.isActive
        case .inactive: return !wf.isActive
        }
      }()
      guard matchesFilter else { return false }
      guard !q.isEmpty else { return true }
      return wf.displayTitle.localizedCaseInsensitiveContains(q)
        || wf.workflowId.localizedCaseInsensitiveContains(q)
        || (wf.localizedDescription?.localizedCaseInsensitiveContains(q) ?? false)
        || (wf.description?.localizedCaseInsensitiveContains(q) ?? false)
        || wf.tags.contains(where: { $0.localizedCaseInsensitiveContains(q) })
    }
  }
  private func resolveCanvasWorkflow(
    filtered: [WorkflowCatalogItem],
    catalog: [WorkflowCatalogItem]
  ) -> WorkflowCatalogItem? {
    if let canvasWorkflowId,
      let match = filtered.first(where: { $0.workflowId == canvasWorkflowId })
        ?? catalog.first(where: { $0.workflowId == canvasWorkflowId })
    {
      return match
    }
    return filtered.first ?? catalog.first
  }
  private var activeAutopilotItems: [DetaillessActivityItem] {
    let _ = globalActivityStore.revision
    let scoped = model.cachedScopedActivityItems
    let scopedIds = Set(scoped.map(\.id))
    let merged = scoped + model.globalActivityItems.filter { !scopedIds.contains($0.id) }
    return merged.filter { $0.actuallyRunning || $0.dimensions.executionState == .running }
  }
  var body: some View {
    let catalog = governanceStore.workflowCatalog
    let activeCount = catalog.reduce(0) { $0 + ($1.isActive ? 1 : 0) }
    let filteredWorkflows = computeFilteredWorkflows(from: catalog)
    let selectedCanvasWorkflow = resolveCanvasWorkflow(
      filtered: filteredWorkflows, catalog: catalog)
    let selectedCanvasId = selectedCanvasWorkflow?.workflowId
    ForgePageShell(
      title: L10n.t("nav.workflows"),
      showHeaderDivider: true,
      leadingExtra: {
        ForgeInlineTabBar(options: AutomationTab.allCases, selection: $tab, title: { $0.title })
      },
      trailing: {
        HStack(spacing: 8) {
          if tab == .workflows {
            ForgeSearchField(placeholder: L10n.t("workflow.workspace.searchWorkflows"), text: $searchQuery)
              .frame(width: 180)
            Button {
              showAddPopover.toggle()
            } label: {
              HStack(alignment: .center, spacing: 5) {
                Text(L10n.t("workflow.workspace.add"))
                  .font(.system(size: 12, weight: .medium))
                ForgeIcon(.chevronDown, size: ForgeRhythm.chevronSize)
              }
              .foregroundStyle(theme.semantic.primaryButtonForeground.color)
              .padding(.horizontal, 12)
              .frame(height: 28)
              .background(theme.semantic.primaryButtonBackground.color, in: Capsule())
              .fixedSize(horizontal: true, vertical: false)
            }
            .buttonStyle(.plain)
            .fixedSize()
            .popover(isPresented: $showAddPopover, arrowEdge: .bottom) {
              VStack(alignment: .leading, spacing: 2) {
                workflowAddRow(icon: .sparkles, title: L10n.t("workflow.workspace.askBotToCreate")) {
                  showAddPopover = false
                  onContinueInBot(L10n.t("workflow.workspace.createWorkflowPrompt"))
                }
                workflowAddRow(
                  icon: .clock,
                  title: L10n.t("workflow.workspace.createFromMemory")
                ) {
                  showAddPopover = false
                  let hasAnyMemory =
                    !botControlStore.recalledWorkflowMemories.isEmpty
                    || !botControlStore.workflowMemories.isEmpty
                    || !(model.knowledgeStore.result?.items.isEmpty ?? true)
                  if hasAnyMemory {
                    showMemoryPickerSheet = true
                  } else {
                    onContinueInBot(L10n.t("workflow.workspace.createFromMemoryPrompt"))
                  }
                }
                workflowAddRow(icon: .plus, title: L10n.t("workflow.workspace.installPackageEllipsis")) {
                  showAddPopover = false
                  showInstallSheet = true
                }
                workflowAddRow(icon: .rotateCw, title: L10n.t("workflow.workspace.syncFirstParty")) {
                  showAddPopover = false
                  Task {
                    _ = await model.syncFirstPartyWorkflows()
                    refreshReceiptStates()
                  }
                }
                workflowAddRow(icon: .rotateCw, title: L10n.t("workflow.workspace.restoreUninstalledFirstParty")) {
                  showAddPopover = false
                  Task {
                    _ = await model.syncFirstPartyWorkflows(reinstallUninstalled: true)
                    refreshReceiptStates()
                  }
                }
              }
              .padding(6)
              .frame(minWidth: 256)
            }
          }
          ForgeFlatIconButton(
            systemName: "arrow.clockwise",
            helpText: L10n.t("common.refresh"),
            isLoading: tab == .schedules
              ? (automationStore.schedulesReadLoading || automationStore.schedulesActionLoading)
              : governanceStore.loading
          ) {
            triggerReload()
          }
        }
      }
    ) {
      ForgeScrollView {
        LazyVStack(alignment: .leading, spacing: 20) {
          if tab == .schedules {
            AutomationSchedulesSection(
              repoId: repoId, refresh: model.loadSchedulePage,
              control: model.controlSchedule, store: automationStore)
          } else {
            // Compact status filter menu + List/Canvas switcher (single inline tab bar on page)
            HStack(spacing: 12) {
              ForgeFlatMenuTrigger(
                systemName: "line.3.horizontal.decrease.circle",
                helpText: L10n.t("workflow.workspace.filterByStatus"),
                title: filter.title
              ) {
                ForEach(WorkflowFilterTab.allCases) { option in
                  Button {
                    filter = option
                  } label: {
                    Text(filter == option ? "✓ \(option.title)" : option.title)
                  }
                }
              }
              Spacer()
              if !catalog.isEmpty {
                Text(L10n.t("workflow.workspace.enabledRatio", "\(activeCount)", "\(catalog.count)"))
                  .font(.system(size: 11.5))
                  .foregroundStyle(theme.ink.tertiary.color)
              }
              ForgeSegmentedControl(
                options: WorkflowViewMode.allCases,
                selection: viewModeBinding,
                title: { $0.title }
              )
            }
            if let err = governanceStore.error, !err.isEmpty {
              ForgeRecoverableErrorBanner(
                message: err,
                diagnosticDetail: governanceStore.errorDiagnostic,
                isLoading: governanceStore.loading,
                onRetry: triggerReload
              )
            }
            let pendingFlywheelCandidates = MissionLiveStatusRibbonLogic.pendingFlywheelCandidates(
              recalled: botControlStore.recalledWorkflowMemories,
              all: botControlStore.workflowMemories,
              catalog: catalog
            )
            if !pendingFlywheelCandidates.isEmpty {
              FlywheelPromotionBannerView(
                candidates: pendingFlywheelCandidates,
                onPromote: { item in
                  promotingDraft = .fromWorkflowMemory(item)
                },
                onViewAllMemories: {
                  showMemoryPickerSheet = true
                }
              )
            }
            WorkflowsCatalogSection(
              catalog: catalog,
              filteredWorkflows: filteredWorkflows,
              activeAutopilotItems: activeAutopilotItems,
              eventRules: governanceStore.eventRules,
              schedules: automationStore.schedules,
              schedulesLoading: automationStore.schedulesReadLoading
                || automationStore.schedulesActionLoading,
              governanceLoading: governanceStore.loading,
              selectedCanvasWorkflow: selectedCanvasWorkflow,
              selectedCanvasId: selectedCanvasId,
              searchQuery: searchQuery,
              filter: filter,
              viewMode: viewModeBinding,
              canvasWorkflowId: $canvasWorkflowId,
              togglingWorkflowId: togglingWorkflowId,
              onClearSearchAndFilter: {
                searchQuery = ""
                filter = .all
              },
              onOpenAllSchedules: { tab = .schedules },
              onControlSchedule: { schedule, action in
                await model.controlScheduleForBot(schedule, action: action)
              },
              onCreateScheduleForWorkflow: repoId != nil ? { wf in
                scheduleEditorWorkflow = wf
              } : nil,
              onConfigureWorkflow: { configuringWorkflow = $0 },
              onRunWorkflow: { openWorkflowRun($0) },
              onToggleWorkflowLifecycle: toggleWorkflowLifecycle,
              onRequestUninstallWorkflow: { pendingUninstallWorkflow = $0 },
              onUpdateWorkflowPackage: { updatingPackageWorkflow = $0 },
              onExportWorkflowPackage: { exportingPackageWorkflow = $0 },
              onOpenOriginMemory: { memoryId in
                ForgeWindowRouter.shared.openKnowledgeMemory(memoryId)
              },
              onOpenOriginRun: { runId in
                model.openLaunchedBotRun(botId: nil, runId: runId)
              },
              pendingReconcileWorkflowIds: pendingReconcileWorkflowIds,
              followUpBadges: followUpBadges,
              onContinueInBot: onContinueInBot
            )
            if viewMode == .list {
              RuntimeWorkflowMemoriesSection(
                store: botControlStore,
                catalog: catalog,
                defaultExpanded: pendingFlywheelCandidates.isEmpty,
                onOpenBotRun: { botId, runId in
                  model.openLaunchedBotRun(botId: botId, runId: runId)
                },
                onPromoteToCatalog: { item in
                  promotingDraft = .fromWorkflowMemory(item)
                },
                onOpenPromotedWorkflow: { wf in
                  canvasWorkflowId = wf.workflowId
                  withAnimation(ForgeTheme.interactiveSpring) {
                    viewMode = .canvas
                  }
                },
                onRunPromotedWorkflow: { wf in openWorkflowRun(wf) }
              )
            }
          }
        }
        .frame(maxWidth: viewMode == .canvas && tab == .workflows ? .infinity : 960, alignment: .leading)
        .padding(.horizontal, viewMode == .canvas && tab == .workflows ? 24 : 36)
        .padding(.vertical, 18)
        .frame(maxWidth: .infinity, alignment: .center)
      }
      .task(id: [tab.rawValue, repoId ?? ""]) { await reload() }
      .task(id: searchQuery) {
        let trimmed = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
          debouncedSearchQuery = ""
          return
        }
        try? await Task.sleep(for: .milliseconds(100))
        if !Task.isCancelled { debouncedSearchQuery = trimmed }
      }
      .onChange(of: navigationStore.pendingCanvasWorkflowId) { _ in applyPendingCanvasDeepLink() }
      .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
        if tab == .workflows { refreshReceiptStates() }
      }
      .task(id: tab) {
        guard tab == .workflows else { return }
        while !Task.isCancelled {
          try? await Task.sleep(for: .seconds(60))
          guard !Task.isCancelled else { break }
          refreshReceiptStates()
        }
      }
    }
    .sheet(item: $configuringWorkflow) { wf in
      WorkflowConfigSheet(
        model: model,
        workflow: wf,
        onContinueInBot: { prompt in
          configuringWorkflow = nil
          onContinueInBot(prompt)
        }
      )
    }
    .sheet(item: $runningWorkflow) { wf in
      WorkflowRunSheet.forWorkspace(
        workflow: wf,
        model: model,
        initialDraftValues: runningWorkflowPrefill,
        availableWorkflowIds: Set(governanceStore.workflowCatalog.map { $0.workflowId.lowercased() }),
        onDismiss: { runningWorkflow = nil },
        onContinueInBot: onContinueInBot,
        onReceiptChanged: { refreshReceiptStates() },
        onOpenFollowUpWorkflow: { targetWorkflowId, prefill in
          guard let target = governanceStore.workflowCatalog.first(where: {
            $0.workflowId.caseInsensitiveCompare(targetWorkflowId) == .orderedSame
          }) else { return }
          runningWorkflow = nil
          DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) {
            openWorkflowRun(target, prefill: prefill)
          }
        }
      )
    }
    .sheet(item: $promotingDraft) { draft in
      WorkflowPromotionSheet(
        model: model,
        draft: draft,
        onPromoteInBot: { prompt in
          promotingDraft = nil
          onContinueInBot(prompt)
        },
        onOpenExistingCanvas: { wfId in
          promotingDraft = nil
          canvasWorkflowId = wfId
          viewMode = .canvas
        },
        onPromoted: { _, scheduleAttached in
          handlePromoted(scheduleAttached: scheduleAttached)
        }
      )
    }
    .sheet(isPresented: $showMemoryPickerSheet) {
      WorkflowMemoryPickerSheet(
        recalledMemories: botControlStore.recalledWorkflowMemories,
        allMemories: botControlStore.workflowMemories,
        knowledgeMemories: model.knowledgeStore.result?.items ?? [],
        catalog: catalog,
        onSelectToPromote: { item in
          DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) {
            promotingDraft = .fromWorkflowMemory(item)
          }
        },
        onSelectKnowledgeToPromote: { memory in
          DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) {
            promotingDraft = .fromKnowledgeMemory(memory)
          }
        },
        onOpenWorkflowCanvas: { wf in
          canvasWorkflowId = wf.workflowId
          withAnimation(ForgeTheme.interactiveSpring) {
            viewMode = .canvas
          }
        },
        onRunWorkflow: { wf in
          DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) {
            openWorkflowRun(wf)
          }
        },
        onCreateWithBot: {
          onContinueInBot(L10n.t("workflow.workspace.createFromMemoryPrompt"))
        }
      )
    }
    .sheet(isPresented: $showInstallSheet) {
      InstallWorkflowPackageSheet(model: model)
    }
    .sheet(item: $updatingPackageWorkflow) { wf in
      UpdateWorkflowPackageSheet(model: model, workflow: wf)
    }
    .sheet(item: $exportingPackageWorkflow) { wf in
      ExportWorkflowPackageSheet(model: model, workflow: wf)
    }
    .sheet(item: $scheduleEditorWorkflow) { wf in
      if let owner = repoId {
        ProjectScheduleEditorSheet(
          repoId: owner,
          presetWorkflowId: wf.workflowId,
          onSave: { name, wfId, projId, triggerType, everyMinutes, cronExpression, enabled in
            await automationStore.createProjectSchedule(
              repoId: owner,
              name: name,
              workflowId: wfId,
              projectId: projId,
              triggerType: triggerType,
              everyMinutes: everyMinutes,
              cronExpression: cronExpression,
              enabled: enabled
            )
          }
        )
      }
    }
    .confirmationDialog(
      L10n.t("workflow.workspace.confirmUninstallTitle", "\(pendingUninstallWorkflow?.displayTitle ?? "")"),
      isPresented: Binding(
        get: { pendingUninstallWorkflow != nil },
        set: { if !$0 { pendingUninstallWorkflow = nil } }
      ),
      titleVisibility: .visible
    ) {
      Button(L10n.t("extensionsHub.confirmUninstall"), role: .destructive) {
        guard let wf = pendingUninstallWorkflow else { return }
        pendingUninstallWorkflow = nil
        togglingWorkflowId = wf.workflowId
        Task {
          _ = await model.uninstallWorkflow(
            workflowId: wf.workflowId,
            expectedRevision: wf.revision
          )
          togglingWorkflowId = nil
        }
      }
      Button(L10n.t("browser.tab.cancel"), role: .cancel) {
        pendingUninstallWorkflow = nil
      }
    } message: {
      Text(L10n.t("workflow.workspace.uninstallWarning"))
    }
    .accessibilityIdentifier("forge.unified.workflows.hub")
    .task(id: hasCountdownFollowUpBadge) {
      guard hasCountdownFollowUpBadge else { return }
      while !Task.isCancelled {
        try? await Task.sleep(nanoseconds: 60_000_000_000)
        guard !Task.isCancelled else { return }
        refreshReceiptStates()
      }
    }
  }
  private var hasCountdownFollowUpBadge: Bool {
    followUpBadges.values.contains(where: \.isCountdown)
  }
  private func reload() async {
    if tab == .schedules {
      model.page = .schedule
      await model.loadSchedulePage()
    } else {
      if model.page == .schedule { model.page = .agent }
      async let governance: Void = model.loadWorkflowGovernance()
      async let globalActivity: Void = model.loadGlobalActivityIfNeeded()
      async let workflowMemories: Void = botControlStore.refreshWorkflowMemoriesAsync()
      refreshReceiptStates()
      _ = await (governance, globalActivity, workflowMemories)
      guard !Task.isCancelled, tab == .workflows else { return }
      refreshReceiptStates()
      await model.refreshSchedulesForBot()
      applyPendingCanvasDeepLink()
    }
  }
  private func openWorkflowRun(
    _ wf: WorkflowCatalogItem,
    prefill: [String: WorkflowConfigValue] = [:]
  ) {
    runningWorkflowPrefill = prefill
    runningWorkflow = wf
  }
  private func refreshReceiptStates() {
    pendingReconcileWorkflowIds = WorkflowRunReceiptStore.loadPendingReconcileWorkflowIds()
    followUpBadges = WorkflowFollowUpHandoff.resolveCatalogStates(
      for: governanceStore.workflowCatalog.map(\.workflowId)
    )
  }
  private func applyPendingCanvasDeepLink() {
    guard let pendingId = navigationStore.pendingCanvasWorkflowId, !pendingId.isEmpty else {
      return
    }
    canvasWorkflowId = pendingId
    viewMode = .canvas
    navigationStore.pendingCanvasWorkflowId = nil
  }
  private func workflowAddRow(icon: ForgeLucideIcon, title: String, action: @escaping () -> Void)
    -> some View
  {
    Button(action: action) {
      HStack(spacing: 8) {
        ForgeIcon(icon, size: 13)
          .foregroundStyle(theme.ink.secondary.color)
          .frame(width: 15, height: 15, alignment: .center)
        Text(title)
          .font(.system(size: 12.5))
          .foregroundStyle(theme.ink.primary.color)
          .lineLimit(1)
        Spacer(minLength: 0)
      }
      .padding(.horizontal, 8)
      .padding(.vertical, 6)
      .forgeHoverFill(cornerRadius: 8)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
  }

  private func triggerReload() {
    Task { await reload() }
  }

  private func toggleWorkflowLifecycle(_ wf: WorkflowCatalogItem) {
    togglingWorkflowId = wf.workflowId
    Task {
      await model.setWorkflowLifecycle(
        workflowId: wf.workflowId,
        action: wf.isActive ? "deactivate" : "activate",
        expectedRevision: wf.revision
      )
      togglingWorkflowId = nil
    }
  }

  private func handlePromoted(scheduleAttached: Bool) {
    Task {
      await botControlStore.refreshWorkflowMemoriesAsync()
      if scheduleAttached {
        await model.loadSchedulePage()
      }
    }
  }
}
