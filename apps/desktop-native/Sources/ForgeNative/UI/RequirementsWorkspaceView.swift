import SwiftUI

private enum RequirementsStatusFilter: String, CaseIterable, Identifiable {
  case all = "全部"
  case running = "推进中"
  case attention = "待确认"
  case backlog = "待规划"
  case delivered = "已交付"
  var id: String { rawValue }
}

private enum RequirementsScope: Equatable {
  case allProjects
  case project(repoId: String)
}

typealias RequirementsWorkspaceHost = NativeWorkspace

/// Dedicated top-level Requirements management workspace.
struct RequirementsWorkspaceView: View {
  let model: RequirementsWorkspaceHost
  @ObservedObject private var projectCatalogStore: ProjectCatalogStore
  @ObservedObject private var zenStore: ZenAndRecordsStore
  @ObservedObject private var globalActivityStore: GlobalActivityStore
  @Binding var sidebarCollapsed: Bool
  let onContinueInBot: (String) -> Void

  init(
    model: RequirementsWorkspaceHost,
    sidebarCollapsed: Binding<Bool>,
    onContinueInBot: @escaping (String) -> Void
  ) {
    self.model = model
    self._projectCatalogStore = ObservedObject(wrappedValue: model.projectCatalogStore)
    self._zenStore = ObservedObject(wrappedValue: model.zenStore)
    self._globalActivityStore = ObservedObject(wrappedValue: model.globalActivityStore)
    self._sidebarCollapsed = sidebarCollapsed
    self.onContinueInBot = onContinueInBot
  }

  @State private var scope: RequirementsScope = .allProjects
  @State private var searchQuery = ""
  @State private var statusFilter: RequirementsStatusFilter = .all
  @SceneStorage("forge.v4.requirementsViewMode") private var viewModeRaw: String =
    RequirementViewMode.tree.rawValue
  @State private var inspectingRequirement: RequirementDisplayItem?
  @State private var collapsedNodeIds: Set<String> = []
  @State private var createSheetShown = false
  @State private var loadingProjectScope = false
  @Environment(\.forgeTheme) private var theme

  private var viewMode: RequirementViewMode {
    get { RequirementViewMode(rawValue: viewModeRaw) ?? .tree }
    nonmutating set { viewModeRaw = newValue.rawValue }
  }
  private var viewModeBinding: Binding<RequirementViewMode> {
    Binding(get: { viewMode }, set: { viewModeRaw = $0.rawValue })
  }

  private var scopeLabel: String {
    switch scope {
    case .allProjects:
      return "全部项目"
    case .project(let repoId):
      return model.projects.first(where: { $0.repoId == repoId })?.displayName ?? "当前项目"
    }
  }

  private var displayItems: [RequirementDisplayItem] {
    let query = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let rawItems: [RequirementDisplayItem]

    switch scope {
    case .allProjects:
      rawItems = model.globalActivityItems.map { item in
        let rec = ForgeRecord(
          recordId: item.requirementId,
          title: item.title,
          state: item.status.rawValue,
          kind: .requirement,
          depth: 0,
          requirementId: item.requirementId,
          parentPlanId: nil,
          progressSummary: item.stageSummary.isEmpty ? item.blocker : item.stageSummary,
          observedUpdatedAt: item.updatedAt,
          observedRunStatus: item.actuallyRunning ? "running" : nil
        )
        return RequirementDisplayItem(
          id: item.requirementId,
          record: rec,
          activity: item,
          status: item.status,
          childCount: 0,
          planCount: 0
        )
      }
    case .project:
      let requirements = model.records.filter { $0.kind == .requirement }
      let plans = model.records.filter { $0.kind == .plan }
      let childrenByParent = Dictionary(grouping: requirements) { $0.parentRequirementId ?? "" }
      let plansByReq = Dictionary(grouping: plans) { $0.requirementId ?? "" }
      let activityByReq = Dictionary(
        model.cachedScopedActivityItems.map { ($0.requirementId, $0) },
        uniquingKeysWith: { first, _ in first }
      )
      rawItems = requirements.map { rec in
        let act = activityByReq[rec.recordId]
        return RequirementDisplayItem(
          id: rec.recordId, record: rec, activity: act, status: act?.status ?? statusFromRecord(rec),
          childCount: (childrenByParent[rec.recordId] ?? []).count, planCount: (plansByReq[rec.recordId] ?? []).count
        )
      }.sorted { lhs, rhs in
        let lt = lhs.record.observedUpdatedAt ?? lhs.activity?.updatedAt ?? ""
        let rt = rhs.record.observedUpdatedAt ?? rhs.activity?.updatedAt ?? ""
        if lt != rt { return lt > rt }
        return lhs.record.title.localizedCaseInsensitiveCompare(rhs.record.title) == .orderedAscending
      }
    }

    return rawItems.filter { item in
      let matchesStatus: Bool = {
        switch statusFilter {
        case .all: return true
        case .running: return item.activity?.actuallyRunning == true || item.status == .running
        case .attention:
          return item.status == .waitingDecision || item.status == .blocked
            || item.status == .failed || item.status == .paused
        case .backlog:
          return item.status == .idleRequirement || item.status == .queued
            || item.status == .unknown
        case .delivered: return item.status == .delivered
        }
      }()
      guard matchesStatus else { return false }
      guard !query.isEmpty else { return true }
      return item.record.title.lowercased().contains(query)
        || item.record.recordId.lowercased().contains(query)
        || item.summaryText.lowercased().contains(query)
        || (item.activity?.projectName?.lowercased().contains(query) ?? false)
    }
  }

  var body: some View {
    let currentItems = displayItems
    ForgePageShell(
      title: "",
      showHeaderDivider: false,
      trailing: {
        ForgeFlatIconButton(
          systemName: "arrow.clockwise",
          helpText: "刷新需求列表",
          isLoading: model.globalActivityLoading
        ) {
          refreshCurrentScope()
        }
      }
    ) {
      ForgeScrollView {
        LazyVStack(alignment: .leading, spacing: 20) {
          headerRow(count: currentItems.count)
          filterRow
          if currentItems.isEmpty {
            emptyOrErrorState
          } else {
            switch viewMode {
            case .tree:
              if case .project = scope {
                RequirementsProjectTreeView(
                  records: model.records,
                  scopedActivities: model.cachedScopedActivityItems,
                  matchingIds: Set(currentItems.map(\.id)),
                  collapsedNodeIds: $collapsedNodeIds,
                  statusResolver: statusFromRecord,
                  onInspect: { inspectingRequirement = $0 },
                  onContinueInBot: onContinueInBot
                )
              } else {
                LazyVStack(alignment: .leading, spacing: 4) {
                  ForEach(currentItems) { item in
                    requirementRow(item)
                  }
                }
              }
            case .board:
              RequirementKanbanBoardView(
                items: currentItems,
                onInspect: { inspectingRequirement = $0 },
                onOpenActivity: { ForgeWindowRouter.shared.openActivityItem($0) },
                onContinueInBot: { item in
                  onContinueInBot(
                    "继续推进需求：\(item.record.title) (\(item.activity?.taskRef ?? item.record.recordId))"
                  )
                }
              )
            case .canvas:
              if case .project = scope {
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
                  onInspect: { inspectingRequirement = $0 },
                  onOpenActivity: { ForgeWindowRouter.shared.openActivityItem($0) },
                  onContinueInBot: { item in
                    onContinueInBot(
                      "继续推进需求：\(item.record.title) (\(item.activity?.taskRef ?? item.record.recordId))"
                    )
                  }
                )
              } else {
                RequirementsCanvasProjectPickerView(projects: model.projects) { repoId in
                  scope = .project(repoId: repoId)
                  loadingProjectScope = true
                  model.openProject(repoId)
                  Task {
                    await model.loadPage()
                    await model.refreshPlanningAutopilotStatuses()
                    loadingProjectScope = false
                  }
                }
              }
            }
          }
        }
        .frame(maxWidth: 1000, alignment: .leading)
        .padding(.horizontal, 36)
        .padding(.vertical, 18)
        .frame(maxWidth: .infinity, alignment: .center)
      }
    }
    .task {
      if model.globalActivityItems.isEmpty && !model.globalActivityLoading {
        await model.loadGlobalActivity()
      }
    }
    .sheet(item: $inspectingRequirement) { item in
      RequirementDetailSheet(
        item: item,
        onOpenActivity: { ForgeWindowRouter.shared.openActivityItem($0) },
        onContinueInBot: { target in
          onContinueInBot("继续推进需求：\(target.record.title) (\(target.activity?.taskRef ?? target.record.recordId))")
        },
        loadDetail: { try await model.readGlobalRequirementDetail(item.record.recordId) },
        onRevise: { rev, title, outcome, criteria, priority, remaining in
          await ensureProjectContext(for: item)
          let ok = await model.reviseRequirement(id: item.record.recordId, expectedRevision: rev, title: title, outcome: outcome, acceptanceCriteria: criteria, priority: priority, remainingWork: remaining)
          if ok { refreshCurrentScope(); return nil }
          return model.error ?? "修改需求失败，请刷新后重试。"
        },
        onTransition: { rev, title, outcome, criteria, state, refs, remaining in
          await ensureProjectContext(for: item)
          let ok = await model.transitionRequirement(id: item.record.recordId, expectedRevision: rev, title: title, outcome: outcome, acceptanceCriteria: criteria, state: state, acceptedEvidenceRefs: refs, remainingWork: remaining)
          if ok { refreshCurrentScope(); return nil }
          return model.error ?? "更新需求状态失败，请刷新后重试。"
        }
      )
    }
    .sheet(isPresented: $createSheetShown) {
      CreateRequirementSheet(
        projects: model.projects,
        initialRepoId: defaultCreateRepoId,
        onDismiss: { createSheetShown = false },
        onSubmit: { targetRepo, title, outcome, criteria, priority in
          if !targetRepo.isEmpty && model.repoId != targetRepo {
            model.openProject(targetRepo)
            await model.loadPage()
          }
          let createdId = await model.createRequirement(
            title: title,
            outcome: outcome,
            acceptanceCriteria: criteria,
            priority: priority
          )
          if createdId != nil {
            refreshCurrentScope()
            return nil
          }
          return model.error ?? "创建需求失败，请检查项目上下文后重试。"
        }
      )
    }
  }

  private func headerRow(count: Int) -> some View {
    HStack(spacing: 12) {
      Text("需求")
        .font(.system(size: 22, weight: .semibold))
        .foregroundStyle(theme.ink.primary.color)

      Menu {
        Button {
          scope = .allProjects
          Task { await model.loadGlobalActivity() }
        } label: {
          Text(scope == .allProjects ? "✓ 全部项目" : "全部项目")
        }
        if !model.projects.isEmpty {
          Divider()
          ForEach(model.projects) { project in
            let isSelected = scope == .project(repoId: project.repoId)
            Button {
              scope = .project(repoId: project.repoId)
              loadingProjectScope = true
              model.openProject(project.repoId)
              Task {
                await model.loadPage()
                await model.refreshPlanningAutopilotStatuses()
                loadingProjectScope = false
              }
            } label: {
              Text(isSelected ? "✓ \(project.displayName)" : project.displayName)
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

      Text("\(count)")
        .font(.system(size: 12, design: .monospaced))
        .foregroundStyle(theme.ink.tertiary.color)

      Spacer()

      ForgeSearchField(placeholder: "搜索需求标题或编号", text: $searchQuery)
        .frame(width: 210)

      Button("新建需求") {
        prepareCreateSheet()
      }
      .buttonStyle(.forgePrimary)
    }
  }

  private var filterRow: some View {
    HStack(spacing: 12) {
      ForgeInlineTabBar(
        options: RequirementsStatusFilter.allCases,
        selection: $statusFilter,
        title: { $0.rawValue }
      )
      Spacer()
      ForgeSegmentedControl(
        options: RequirementViewMode.allCases,
        selection: viewModeBinding,
        title: { $0.rawValue }
      )
    }
  }

  private var emptyOrErrorState: some View {
    HStack(spacing: 10) {
      if loadingProjectScope || model.globalActivityLoading {
        ProgressView().controlSize(.small)
        Text("正在加载需求…")
          .font(.system(size: 13))
          .foregroundStyle(theme.ink.tertiary.color)
        Spacer()
      } else if let loadError = model.error, !loadError.isEmpty {
        Text("需求加载失败：\(loadError)")
          .font(.system(size: 12.5))
          .foregroundStyle(theme.semantic.decision.color)
          .lineLimit(2)
        Spacer()
        Button("重试") { refreshCurrentScope() }
          .buttonStyle(.forgeSecondary)
      } else {
        Text(searchQuery.isEmpty ? "当前筛选下暂无需求" : "没有匹配「\(searchQuery)」的需求")
          .font(.system(size: 13))
          .foregroundStyle(theme.ink.tertiary.color)
        Spacer()
      }
    }
    .padding(.vertical, 16)
  }

  private func requirementRow(_ item: RequirementDisplayItem) -> some View {
    Button {
      inspectingRequirement = item
    } label: {
      HStack(spacing: 10) {
        ForgeStatusDot(status: item.status, size: 7)
          .frame(width: 18, height: 18)

        VStack(alignment: .leading, spacing: 2) {
          HStack(spacing: 6) {
            Text(item.record.title)
              .font(.system(size: 13.5, weight: .medium))
              .foregroundStyle(theme.ink.primary.color)
              .lineLimit(1)
            if scope == .allProjects, let projectName = item.activity?.projectName,
              !projectName.isEmpty
            {
              Text(projectName)
                .font(.system(size: 10.5, weight: .medium))
                .foregroundStyle(theme.ink.tertiary.color)
                .padding(.horizontal, 6)
                .padding(.vertical, 1.5)
                .background(theme.surfaces.controlSecondary.color, in: Capsule())
            }
          }
          if !item.summaryText.isEmpty {
            Text(item.summaryText)
              .font(.system(size: 11.5))
              .foregroundStyle(
                item.activity?.blocker != nil
                  ? theme.semantic.decision.color : theme.ink.secondary.color
              )
              .lineLimit(1)
          }
        }

        Spacer(minLength: 8)

        ForgeStatusPill(status: item.status)

        ForgeFlatIconButton(systemName: "waveform.path.ecg", helpText: "查看活动") {
          ForgeWindowRouter.shared.openActivityItem(item.activity?.id ?? item.record.recordId)
        }
        ForgeFlatIconButton(systemName: "arrow.up.right", helpText: "在对话中推进") {
          onContinueInBot(
            "继续推进需求：\(item.record.title) (\(item.activity?.taskRef ?? item.record.recordId))"
          )
        }
      }
      .padding(.horizontal, 12)
      .padding(.vertical, 9)
      .contentShape(Rectangle())
      .forgeHoverFill(cornerRadius: 12)
    }
    .buttonStyle(.plain)
  }
  private var defaultCreateRepoId: String {
    if case .project(let repoId) = scope {
      return repoId
    }
    return model.repoId ?? model.projects.first?.repoId ?? ""
  }
  private func prepareCreateSheet() {
    createSheetShown = true
  }
  private func ensureProjectContext(for item: RequirementDisplayItem) async {
    let targetRepoId: String? = {
      if let rid = item.record.repositoryId, !rid.isEmpty { return rid }
      if case .project(let rid) = scope { return rid }
      if let name = item.activity?.projectName {
        return model.projects.first(where: { $0.displayName == name })?.repoId
      }
      return nil
    }()
    if let targetRepoId, model.repoId != targetRepoId {
      model.openProject(targetRepoId)
      await model.loadPage()
    }
  }
  private func refreshCurrentScope() {
    Task {
      switch scope {
      case .allProjects:
        await model.loadGlobalActivity()
      case .project:
        await model.loadPage()
        await model.refreshPlanningAutopilotStatuses()
      }
    }
  }
  private func statusFromRecord(_ rec: ForgeRecord) -> ForgeTaskStatus {
    switch (rec.observedRunStatus ?? rec.taskStatus ?? rec.state).lowercased() {
    case "running", "active_run": return .running
    case "waiting_decision", "paused": return .waitingDecision
    case "blocked": return .blocked
    case "failed": return .failed
    case "delivered", "completed", "done": return .delivered
    default: return .idleRequirement
    }
  }
}
