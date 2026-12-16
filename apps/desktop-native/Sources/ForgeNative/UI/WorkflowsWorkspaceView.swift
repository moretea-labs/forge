import ForgeExtensionHost
import SwiftUI

/// Open-canvas Spatial Workflow Directory (Figure-4 ChatGPT/Codex aesthetic):
/// zero prose clutter, zero card walls, single monochrome action menu, 2-column open grid.
struct WorkflowsWorkspaceView: View {
  @ObservedObject var model: NativeWorkspace
  @ObservedObject private var governanceStore: WorkflowGovernanceStore
  @ObservedObject private var navigationStore: NavigationAndSearchStore
  @ObservedObject private var automationStore: AutomationWorkspaceStore
  @Binding var tab: AutomationTab
  @Binding var sidebarCollapsed: Bool
  let onContinueInBot: (String) -> Void
  init(
    model: NativeWorkspace,
    tab: Binding<AutomationTab>,
    sidebarCollapsed: Binding<Bool>,
    onContinueInBot: @escaping (String) -> Void
  ) {
    self._model = ObservedObject(wrappedValue: model)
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
    let catalog = model.workflowCatalog
    let activeCount = catalog.reduce(0) { $0 + ($1.isActive ? 1 : 0) }
    let filteredWorkflows = computeFilteredWorkflows(from: catalog)
    let activeAutopilotItems = model.cachedScopedActivityItems.filter {
      $0.actuallyRunning || $0.status == .waitingDecision
    }
    let selectedCanvasWorkflow = resolveCanvasWorkflow(
      filtered: filteredWorkflows, catalog: catalog)
    let selectedCanvasId = selectedCanvasWorkflow?.workflowId
    ForgePageShell(
      title: "",
      showHeaderDivider: false,
      leadingExtra: {
      },
      trailing: {
        ForgeInlineTabBar(options: AutomationTab.allCases, selection: $tab, title: { $0.rawValue })
        ForgeFlatIconButton(
          systemName: "arrow.clockwise",
          helpText: "刷新",
          isLoading: tab == .schedules ? model.schedulesLoading : model.workflowGovernanceLoading
        ) {
          Task { await reload() }
        }
      }
    ) {
      ForgeScrollView {
        VStack(alignment: .leading, spacing: 24) {
          if tab == .schedules {
            AutomationSchedulesSection(
              repoId: model.repoId, refresh: model.loadSchedulePage,
              control: model.controlSchedule, store: automationStore)
          } else {
            HStack(spacing: 12) {
              Text("工作流")
                .font(.system(size: 22, weight: .semibold))
                .foregroundStyle(theme.ink.primary.color)
              Spacer()
              ForgeSearchField(placeholder: "搜索工作流", text: $searchQuery)
                .frame(width: 200)
              Button {
                showAddPopover.toggle()
              } label: {
                HStack(alignment: .center, spacing: 5) {
                  Text("添加")
                    .font(.system(size: 12.5, weight: .medium))
                  ForgeIcon(.chevronDown, size: ForgeRhythm.chevronSize)
                }
                .foregroundStyle(theme.semantic.primaryButtonForeground.color)
                .padding(.horizontal, 14)
                .frame(height: 30)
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
            // Quiet tab pills + List/Canvas switcher
            HStack(spacing: 12) {
              ForgeInlineTabBar(
                options: WorkflowFilterTab.allCases,
                selection: $filter,
                title: { $0.rawValue }
              )
              Spacer()
              if !model.workflowCatalog.isEmpty {
                Text("\(activeCount) / \(model.workflowCatalog.count) 已启用")
                  .font(.system(size: 11.5))
                  .foregroundStyle(theme.ink.tertiary.color)
              }
              ForgeSegmentedControl(
                options: WorkflowViewMode.allCases,
                selection: viewModeBinding,
                title: { $0.rawValue }
              )
            }
            if let err = model.workflowGovernanceError, !err.isEmpty {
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
            // Open 2-column Workflow Grid
            if filteredWorkflows.isEmpty && model.workflowGovernanceLoading {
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
                  model.workflowCatalog.isEmpty
                    ? "暂无已安装工作流"
                    : (trimmed.isEmpty ? "当前筛选下无匹配工作流" : "未找到「\(trimmed)」")
                )
                .font(.system(size: 13))
                .foregroundStyle(theme.ink.secondary.color)
                if hasActiveFilter {
                  Button("清空搜索") {
                    searchQuery = ""
                    filter = .all
                  }
                  .buttonStyle(.forgeSecondary)
                }
                Spacer()
              }
              .padding(.vertical, 12)
            } else {
              if viewMode == .canvas {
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
                      allWorkflows: model.workflowCatalog,
                      schedules: model.schedules,
                      schedulesLoading: model.schedulesReadLoading || model.schedulesLoading,
                      onControlSchedule: { schedule, action in
                        await model.controlScheduleForBot(schedule, action: action)
                      },
                      onOpenAllSchedules: {
                        tab = .schedules
                      },
                      onOpenConfig: { configuringWorkflow = $0 },
                      onRunWorkflow: { runningWorkflow = $0 },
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
            }
            if !model.eventRules.isEmpty {
              VStack(alignment: .leading, spacing: 10) {
                Text("事件触发")
                  .font(.system(size: 13.5, weight: .semibold))
                  .foregroundStyle(theme.ink.primary.color)
                LazyVGrid(
                  columns: [GridItem(.adaptive(minimum: 320, maximum: 540), spacing: 20)],
                  spacing: 6
                ) {
                  ForEach(model.eventRules) { rule in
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
        .frame(maxWidth: 960, alignment: .leading)
        .padding(.horizontal, 36)
        .padding(.vertical, 18)
        .frame(maxWidth: .infinity, alignment: .center)
      }
      .task(id: [tab.rawValue, model.repoId ?? ""]) { await reload() }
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
  private func workflowOpenRow(_ wf: WorkflowCatalogItem) -> some View {
    let isBusy = togglingWorkflowId == wf.workflowId || model.workflowGovernanceLoading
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
            runningWorkflow = wf
          }
        }
        ForgeFlatMenuTrigger(systemName: "ellipsis", helpText: "更多操作") {
          Button("配置…") {
            configuringWorkflow = wf
          }
          Button(wf.isActive ? "停用" : "启用") {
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
          .disabled(isBusy)
          if !wf.isActive {
            Divider()
            Button("卸载", role: .destructive) {
              pendingUninstallWorkflow = wf
            }
            .disabled(isBusy)
          }
        }
      }
    }
    .onTapGesture {
      configuringWorkflow = wf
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
