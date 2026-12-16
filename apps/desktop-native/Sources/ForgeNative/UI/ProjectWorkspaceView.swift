import AppKit
import SwiftUI

private struct RequirementTreeNode: Identifiable {
  let id: String
  let record: ForgeRecord
  let activity: DetaillessActivityItem?
  let childRequirements: [RequirementTreeNode]
  let linkedPlans: [ForgeRecord]

  var totalDescendants: Int {
    childRequirements.count + linkedPlans.count
  }
}

private enum RequirementTreeFilter: String, CaseIterable, Identifiable {
  case all = "全部"
  case running = "推进中"
  case attention = "待确认"
  case delivered = "已交付"
  var id: String { rawValue }
}

/// Open-canvas Workspace & Requirement Tree (Figure-4 aesthetic):
/// zero SaaS KPI boxes, zero prose clutter, clean indented Requirement tree, and open 2-column repo grid.
struct ProjectWorkspaceView: View {
  @ObservedObject var model: NativeWorkspace
  @ObservedObject private var projectCatalogStore: ProjectCatalogStore
  @ObservedObject private var zenStore: ZenAndRecordsStore
  @Binding var sidebarCollapsed: Bool
  let onAddLocalProject: () -> Void
  let onContinueInBot: (String) -> Void

  init(
    model: NativeWorkspace,
    sidebarCollapsed: Binding<Bool>,
    onAddLocalProject: @escaping () -> Void,
    onContinueInBot: @escaping (String) -> Void
  ) {
    self._model = ObservedObject(wrappedValue: model)
    self._projectCatalogStore = ObservedObject(wrappedValue: model.projectCatalogStore)
    self._zenStore = ObservedObject(wrappedValue: model.zenStore)
    self._sidebarCollapsed = sidebarCollapsed
    self.onAddLocalProject = onAddLocalProject
    self.onContinueInBot = onContinueInBot
  }

  @State private var searchQuery = ""
  @State private var treeFilter: RequirementTreeFilter = .all
  @SceneStorage("forge.v4.projectViewMode") private var viewModeRaw: String = RequirementViewMode
    .board.rawValue
  private var viewMode: RequirementViewMode {
    get { RequirementViewMode(rawValue: viewModeRaw) ?? .board }
    nonmutating set { viewModeRaw = newValue.rawValue }
  }
  private var viewModeBinding: Binding<RequirementViewMode> {
    Binding(
      get: { viewMode },
      set: { viewModeRaw = $0.rawValue }
    )
  }
  @State private var inspectingRequirement: RequirementDisplayItem?
  @State private var collapsedNodeIds: Set<String> = []
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private var projectItems: [DetaillessActivityItem] {
    model.cachedScopedActivityItems
  }

  private var activityByRequirementId: [String: DetaillessActivityItem] {
    Dictionary(projectItems.map { ($0.requirementId, $0) }, uniquingKeysWith: { first, _ in first })
  }

  private func buildRequirementTree(
    activityMap: [String: DetaillessActivityItem]
  ) -> [RequirementTreeNode] {
    var requirements: [ForgeRecord] = []
    var plans: [ForgeRecord] = []
    for rec in model.records {
      if rec.kind == .requirement {
        requirements.append(rec)
      } else if rec.kind == .plan {
        plans.append(rec)
      }
    }
    let reqById = Dictionary(requirements.map { ($0.recordId, $0) }, uniquingKeysWith: { first, _ in first })
    let childrenByParent = Dictionary(grouping: requirements) { $0.parentRequirementId ?? "" }
    let plansByReq = Dictionary(grouping: plans) { $0.requirementId ?? "" }

    func buildNode(_ rec: ForgeRecord, visited: Set<String>) -> RequirementTreeNode {
      let nextVisited = visited.union([rec.recordId])
      let children =
        (childrenByParent[rec.recordId] ?? [])
        .filter { !nextVisited.contains($0.recordId) }
        .map { buildNode($0, visited: nextVisited) }
      let directPlans = plansByReq[rec.recordId] ?? []
      return RequirementTreeNode(
        id: rec.recordId,
        record: rec,
        activity: activityMap[rec.recordId],
        childRequirements: children,
        linkedPlans: directPlans
      )
    }

    let roots = requirements.filter { rec in
      guard let parentId = rec.parentRequirementId, !parentId.isEmpty else { return true }
      return reqById[parentId] == nil
    }
    return roots.map { buildNode($0, visited: []) }
  }

  private func filterRoots(_ roots: [RequirementTreeNode]) -> [RequirementTreeNode] {
    guard treeFilter != .all else { return roots }

    func matches(_ node: RequirementTreeNode) -> Bool {
      let status = node.activity?.status ?? statusFromRecord(node.record)
      let selfMatches: Bool = {
        switch treeFilter {
        case .all: return true
        case .running: return node.activity?.actuallyRunning == true || status == .running
        case .attention:
          return status == .waitingDecision || status == .blocked || status == .failed
        case .delivered: return status == .delivered
        }
      }()
      return selfMatches || node.childRequirements.contains(where: matches)
    }

    return roots.filter(matches)
  }

  var body: some View {
    let activityMap = activityByRequirementId
    let treeRoots = buildRequirementTree(activityMap: activityMap)
    let visibleRoots = filterRoots(treeRoots)
    ForgePageShell(
      title: "",
      showHeaderDivider: false,
      leadingExtra: {
      },
      trailing: {
        ForgeFlatIconButton(
          systemName: "arrow.clockwise",
          helpText: "刷新",
          isLoading: model.projectsLoading
        ) {
          Task { await model.refresh() }
        }
      }
    ) {
      ForgeScrollView {
        VStack(alignment: .leading, spacing: 28) {
          // Clean Figure-4 Hero Header
          HStack(spacing: 12) {
            Text(model.semanticProject?.displayName ?? model.project?.displayName ?? "工作区")
              .font(.system(size: 22, weight: .semibold))
              .foregroundStyle(theme.ink.primary.color)
              .lineLimit(1)

            Spacer()

            if model.projects.count > 2 {
              ForgeSearchField(placeholder: "搜索工作区、项目或标签", text: $searchQuery)
                .frame(width: 210)
            }

            Button("添加工作区", action: onAddLocalProject)
              .buttonStyle(.forgePrimary)
          }

          // Requirement Tree Section (open, zero SaaS KPI cards, zero filler prose)
          VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 12) {
              Text("需求")
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(theme.ink.primary.color)

              if !treeRoots.isEmpty {
                ForgeInlineTabBar(
                  options: RequirementTreeFilter.allCases,
                  selection: $treeFilter,
                  title: { $0.rawValue }
                )
              }

              Spacer()

              ForgeSegmentedControl(
                options: RequirementViewMode.allCases,
                selection: viewModeBinding,
                title: { $0.rawValue }
              )

              Button("新建任务") {
                onContinueInBot("")
              }
              .buttonStyle(.forgeGhost)
            }

            if visibleRoots.isEmpty {
              HStack(spacing: 10) {
                if let loadError = model.error, !loadError.isEmpty, treeRoots.isEmpty {
                  Text("需求加载失败：\(loadError)")
                    .font(.system(size: 12.5))
                    .foregroundStyle(theme.semantic.decision.color)
                    .lineLimit(2)
                  Spacer()
                  Button("重试") {
                    Task { await model.loadPage() }
                  }
                  .buttonStyle(.forgeSecondary)
                } else {
                  Text(treeRoots.isEmpty ? "暂无需求" : "当前筛选下无需求")
                    .font(.system(size: 13))
                    .foregroundStyle(theme.ink.tertiary.color)
                  Spacer()
                }
              }
              .padding(.vertical, 8)
            } else {
              switch viewMode {
              case .tree:
                VStack(alignment: .leading, spacing: 4) {
                  ForEach(visibleRoots) { root in
                    requirementTreeBranch(node: root, depth: 0)
                  }
                }
              case .board:
                RequirementKanbanBoardView(
                  items: requirementDisplayItems,
                  onInspect: { inspectingRequirement = $0 },
                  onOpenActivity: { id in
                    ForgeWindowRouter.shared.openActivityItem(id)
                  },
                  onContinueInBot: { item in
                    onContinueInBot(
                      "继续推进工作区任务：\(item.record.title) (\(item.activity?.taskRef ?? item.record.recordId))"
                    )
                  }
                )
              case .canvas:
                RequirementSpatialCanvasView(
                  records: filteredRequirementRecords,
                  activityByRequirementId: activityMap,
                  statusResolver: statusFromRecord,
                  onInspect: { inspectingRequirement = $0 },
                  onOpenActivity: { id in
                    ForgeWindowRouter.shared.openActivityItem(id)
                  },
                  onContinueInBot: { item in
                    onContinueInBot(
                      "继续推进工作区任务：\(item.record.title) (\(item.activity?.taskRef ?? item.record.recordId))"
                    )
                  }
                )
              }
            }
          }

          WorkspaceGroupsSection(
            projects: model.projects,
            searchQuery: searchQuery,
            onOpenProject: { repoId in model.openProject(repoId) },
            onRemoveProject: { repoId in model.removeProjectFromList(repoId) }
          )
        }
        .frame(maxWidth: 960, alignment: .leading)
        .padding(.horizontal, 36)
        .padding(.vertical, 18)
        .frame(maxWidth: .infinity, alignment: .center)
      }
    }
    .task {
      if model.records.isEmpty && model.repoId != nil {
        await model.loadPage()
        await model.refreshPlanningAutopilotStatuses()
      }
    }
    .sheet(item: $inspectingRequirement) { item in
      RequirementDetailSheet(
        item: item,
        onOpenActivity: { ForgeWindowRouter.shared.openActivityItem($0) },
        onContinueInBot: { target in
          onContinueInBot("继续推进工作区任务：\(target.record.title) (\(target.activity?.taskRef ?? target.record.recordId))")
        },
        loadDetail: { try await model.readGlobalRequirementDetail(item.record.recordId) },
        onRevise: { rev, title, outcome, criteria, priority, remaining in
          let ok = await model.reviseRequirement(id: item.record.recordId, expectedRevision: rev, title: title, outcome: outcome, acceptanceCriteria: criteria, priority: priority, remainingWork: remaining)
          if ok { await model.loadPage(); return nil }
          return model.error ?? "修改需求失败，请刷新后重试。"
        },
        onTransition: { rev, title, outcome, criteria, state, refs, remaining in
          let ok = await model.transitionRequirement(id: item.record.recordId, expectedRevision: rev, title: title, outcome: outcome, acceptanceCriteria: criteria, state: state, acceptedEvidenceRefs: refs, remainingWork: remaining)
          if ok { await model.loadPage(); return nil }
          return model.error ?? "更新需求状态失败，请刷新后重试。"
        }
      )
    }
  }

  private var requirementDisplayItems: [RequirementDisplayItem] {
    let requirements = model.records.filter { $0.kind == .requirement }
    let plans = model.records.filter { $0.kind == .plan }
    let childrenByParent = Dictionary(grouping: requirements) { $0.parentRequirementId ?? "" }
    let plansByReq = Dictionary(grouping: plans) { $0.requirementId ?? "" }

    return requirements.compactMap { rec in
      let activity = activityByRequirementId[rec.recordId]
      let status = activity?.status ?? statusFromRecord(rec)
      let matchesFilter: Bool = {
        switch treeFilter {
        case .all: return true
        case .running: return activity?.actuallyRunning == true || status == .running
        case .attention:
          return status == .waitingDecision || status == .blocked || status == .failed
        case .delivered: return status == .delivered
        }
      }()
      guard matchesFilter else { return nil }
      return RequirementDisplayItem(
        id: rec.recordId,
        record: rec,
        activity: activity,
        status: status,
        childCount: (childrenByParent[rec.recordId] ?? []).count,
        planCount: (plansByReq[rec.recordId] ?? []).count
      )
    }
  }

  private var filteredRequirementRecords: [ForgeRecord] {
    let validIds = Set(requirementDisplayItems.map(\.id))
    return model.records.filter { rec in
      rec.kind == .plan || validIds.contains(rec.recordId)
    }
  }

  private func requirementTreeBranch(node: RequirementTreeNode, depth: Int) -> AnyView {
    let status = node.activity?.status ?? statusFromRecord(node.record)
    let hasChildren = node.totalDescendants > 0
    let isExpanded = !collapsedNodeIds.contains(node.id)
    let summary =
      node.activity?.blocker ?? node.activity?.stageSummary ?? node.record.progressSummary ?? ""

    return AnyView(
      VStack(alignment: .leading, spacing: 2) {
        HStack(alignment: .center, spacing: 0) {
          if depth > 0 {
            treeConnectorRail(depth: depth)
          }

          HStack(spacing: 10) {
            if hasChildren {
              Button {
                withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
                  if collapsedNodeIds.contains(node.id) {
                    collapsedNodeIds.remove(node.id)
                  } else {
                    collapsedNodeIds.insert(node.id)
                  }
                }
              } label: {
                ForgeIcon(isExpanded ? .chevronDown : .chevronRight, size: ForgeRhythm.chevronSize)
                  .foregroundStyle(theme.ink.tertiary.color)
                  .frame(width: 20, height: 20)
                  .forgeHoverFill(cornerRadius: 10)
              }
              .buttonStyle(.plain)
            } else {
              ForgeStatusDot(status: status, size: 7)
                .frame(width: 20, height: 20)
            }

            VStack(alignment: .leading, spacing: 2) {
              HStack(spacing: 6) {
                Text(node.record.title)
                  .font(
                    .system(
                      size: depth == 0 ? 13.5 : 12.5, weight: depth == 0 ? .semibold : .medium)
                  )
                  .foregroundStyle(theme.ink.primary.color)
                  .lineLimit(1)
                if !node.childRequirements.isEmpty {
                  Text("\(node.childRequirements.count)")
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(theme.ink.tertiary.color)
                }
              }
              if !summary.isEmpty {
                Text(summary)
                  .font(.system(size: 11.5))
                  .foregroundStyle(
                    node.activity?.blocker != nil
                      ? theme.semantic.decision.color : theme.ink.secondary.color
                  )
                  .lineLimit(1)
              }
            }

            Spacer(minLength: 8)

            ForgeStatusPill(status: status)

            ForgeFlatIconButton(systemName: "waveform.path.ecg", helpText: "查看活动") {
              ForgeWindowRouter.shared.openActivityItem(node.activity?.id ?? node.record.recordId)
            }
            ForgeFlatIconButton(systemName: "arrow.up.right", helpText: "在对话中推进") {
              onContinueInBot(
                "继续推进工作区任务：\(node.record.title) (\(node.activity?.taskRef ?? node.record.recordId))"
              )
            }
          }
          .padding(.horizontal, 10)
          .padding(.vertical, 9)
          .forgeHoverFill(cornerRadius: 12)
        }

        if hasChildren && isExpanded {
          ForEach(node.childRequirements) { child in
            requirementTreeBranch(node: child, depth: depth + 1)
          }
          ForEach(node.linkedPlans) { plan in
            HStack(spacing: 0) {
              treeConnectorRail(depth: depth + 1)
              HStack(alignment: .center, spacing: 8) {
                ForgeIcon(.fileText, size: ForgeRhythm.compactIconSize)
                  .foregroundStyle(theme.ink.tertiary.color)
                Text(plan.title)
                  .font(.system(size: 12.5))
                  .foregroundStyle(theme.ink.secondary.color)
                  .lineLimit(1)
                Spacer()
              }
              .padding(.horizontal, 10)
              .padding(.vertical, 6)
            }
          }
        }
      }
    )
  }

  private func treeConnectorRail(depth: Int) -> some View {
    HStack(spacing: 0) {
      Spacer().frame(width: CGFloat(max(0, depth - 1)) * 22 + 9)
      VStack(spacing: 0) {
        Rectangle()
          .fill(theme.strokes.hairline.color)
          .frame(width: 1, height: 14)
        Rectangle()
          .fill(theme.strokes.hairline.color)
          .frame(width: 12, height: 1)
      }
      .frame(width: 14, alignment: .leading)
      Spacer().frame(width: 4)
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
