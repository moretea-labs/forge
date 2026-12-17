import ForgeExtensionHost
import SwiftUI

/// Open-canvas Spatial Workflow Directory (Figure-4 ChatGPT/Codex aesthetic):
/// zero prose clutter, zero card walls, single monochrome action menu, 2-column open grid.
struct WorkflowsWorkspaceView: View {
  let model: NativeWorkspace
  @ObservedObject private var governanceStore: WorkflowGovernanceStore
  @ObservedObject private var navigationStore: NavigationAndSearchStore
  @ObservedObject private var automationStore: AutomationWorkspaceStore
  let repoId: String?
  let activeAutopilotItems: [DetaillessActivityItem]
  @Binding var tab: AutomationTab
  @Binding var sidebarCollapsed: Bool
  let onContinueInBot: (String) -> Void
  init(
    model: NativeWorkspace,
    repoId: String?,
    activeAutopilotItems: [DetaillessActivityItem],
    tab: Binding<AutomationTab>,
    sidebarCollapsed: Binding<Bool>,
    onContinueInBot: @escaping (String) -> Void
  ) {
    self.model = model
    self.repoId = repoId
    self.activeAutopilotItems = activeAutopilotItems
    self._tab = tab
    self._automationStore = ObservedObject(wrappedValue: model.automationStore)
    self._governanceStore = ObservedObject(wrappedValue: model.governanceStore)
    self._navigationStore = ObservedObject(wrappedValue: model.navigationStore)
    self._sidebarCollapsed = sidebarCollapsed
    self.onContinueInBot = onContinueInBot
  }
  @State private var filter: WorkflowFilterTab = .all
  @State private var searchQuery = ""
  @State private var debouncedSearchQuery = ""
  @State private var togglingWorkflowId: String?
  @State private var configuringWorkflow: WorkflowCatalogItem?
  @State private var runningWorkflow: WorkflowCatalogItem?
  @State private var pendingUninstallWorkflow: WorkflowCatalogItem?
  @State private var showInstallSheet = false
  @State private var showAddPopover = false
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
  var body: some View {
    let catalog = governanceStore.workflowCatalog
    let activeCount = catalog.reduce(0) { $0 + ($1.isActive ? 1 : 0) }
    let filteredWorkflows = computeFilteredWorkflows(from: catalog)
    let selectedCanvasWorkflow = resolveCanvasWorkflow(
      filtered: filteredWorkflows, catalog: catalog)
    let selectedCanvasId = selectedCanvasWorkflow?.workflowId
    ForgePageShell(
      title: "自动化",
      showHeaderDivider: true,
      leadingExtra: {
        ForgeInlineTabBar(options: AutomationTab.allCases, selection: $tab, title: { $0.rawValue })
      },
      trailing: {
        HStack(spacing: 8) {
          if tab == .workflows {
            ForgeSearchField(placeholder: "搜索工作流", text: $searchQuery)
              .frame(width: 180)
            Button {
              showAddPopover.toggle()
            } label: {
              HStack(alignment: .center, spacing: 5) {
                Text("添加")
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
                workflowAddRow(icon: .sparkles, title: "让 Bot 创建工作流") {
                  showAddPopover = false
                  onContinueInBot("请根据我当前的项目或需求，帮我设计、安装并配置一个新的工作流。")
                }
                workflowAddRow(icon: .plus, title: "安装工作流包…") {
                  showAddPopover = false
                  showInstallSheet = true
                }
              }
              .padding(6)
              .frame(width: 210)
            }
          }
          ForgeFlatIconButton(
            systemName: "arrow.clockwise",
            helpText: "刷新",
            isLoading: tab == .schedules
              ? (automationStore.schedulesReadLoading || automationStore.schedulesActionLoading)
              : governanceStore.loading
          ) {
            Task { await reload() }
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
                helpText: "按状态筛选工作流",
                title: filter.rawValue
              ) {
                ForEach(WorkflowFilterTab.allCases) { option in
                  Button {
                    filter = option
                  } label: {
                    Text(filter == option ? "✓ \(option.rawValue)" : option.rawValue)
                  }
                }
              }
              Spacer()
              if !catalog.isEmpty {
                Text("\(activeCount) / \(catalog.count) 已启用")
                  .font(.system(size: 11.5))
                  .foregroundStyle(theme.ink.tertiary.color)
              }
              ForgeSegmentedControl(
                options: WorkflowViewMode.allCases,
                selection: viewModeBinding,
                title: { $0.rawValue }
              )
            }
            if let err = governanceStore.error, !err.isEmpty {
              HStack(spacing: 8) {
                ForgeIcon(systemName: "exclamationmark.triangle.fill", size: 11.5).foregroundStyle(
                  theme.semantic.decision.color)
                Text(err).font(.system(size: 12)).foregroundStyle(theme.ink.secondary.color)
                  .lineLimit(2)
                Spacer()
                Button("重试") { Task { await reload() } }.buttonStyle(.forgeSecondary)
              }
              .padding(.horizontal, 12).padding(.vertical, 8).background(
                theme.surfaces.canvasRecessed.color, in: Capsule())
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
              onConfigureWorkflow: { configuringWorkflow = $0 },
              onRunWorkflow: { runningWorkflow = $0 },
              onToggleWorkflowLifecycle: { wf in
                togglingWorkflowId = wf.workflowId
                Task {
                  await model.setWorkflowLifecycle(
                    workflowId: wf.workflowId,
                    action: wf.isActive ? "deactivate" : "activate",
                    expectedRevision: wf.revision
                  )
                  togglingWorkflowId = nil
                }
              },
              onRequestUninstallWorkflow: { pendingUninstallWorkflow = $0 },
              onContinueInBot: onContinueInBot
            )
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
      WorkflowRunSheet(
        workflow: wf,
        onExecute: { inputs in await model.executeWorkflow(wf, inputs: inputs) },
        onContinueInBot: { prompt in
          runningWorkflow = nil
          onContinueInBot(prompt)
        }
      )
    }
    .sheet(isPresented: $showInstallSheet) {
      InstallWorkflowPackageSheet(model: model)
    }
    .confirmationDialog(
      "确认卸载工作流「\(pendingUninstallWorkflow?.displayTitle ?? "")」？",
      isPresented: Binding(
        get: { pendingUninstallWorkflow != nil },
        set: { if !$0 { pendingUninstallWorkflow = nil } }
      ),
      titleVisibility: .visible
    ) {
      Button("确认卸载", role: .destructive) {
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
      Button("取消", role: .cancel) {
        pendingUninstallWorkflow = nil
      }
    } message: {
      Text("卸载后将移除该工作流包配置，相关定时任务需单独处理。")
    }
    .accessibilityIdentifier("forge.unified.workflows.hub")
  }
  private func reload() async {
    if tab == .schedules {
      model.page = .schedule
      await model.loadSchedulePage()
    } else {
      if model.page == .schedule { model.page = .agent }
      await model.loadWorkflowGovernance()
      guard !Task.isCancelled, tab == .workflows else { return }
      await model.refreshSchedulesForBot()
      applyPendingCanvasDeepLink()
    }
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
}
