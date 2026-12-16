import ForgeExtensionHost
import SwiftUI

enum ActivityFilterTab: String, CaseIterable, Identifiable {
  case all = "全部"
  case running = "推进中"
  case delivered = "已交付"
  var id: String { rawValue }
}

/// Spatial Activity Stage: breathable floating activity cards, hierarchical Requirement lineage strip,
/// with runtime observations and requirement details.
struct ActivityWorkspaceView: View {
  @ObservedObject var model: NativeWorkspace
  @ObservedObject private var globalActivityStore: GlobalActivityStore
  @ObservedObject private var automationStore: AutomationWorkspaceStore
  @Binding var sidebarCollapsed: Bool
  @Binding var filter: ActivityFilterTab
  @Binding var selectedItemId: String?
  let onContinueInBot: (String) -> Void
  let onContinueTask: (String) async -> Bool

  init(
    model: NativeWorkspace,
    sidebarCollapsed: Binding<Bool>,
    filter: Binding<ActivityFilterTab>,
    selectedItemId: Binding<String?>,
    onContinueInBot: @escaping (String) -> Void,
    onContinueTask: @escaping (String) async -> Bool
  ) {
    self._model = ObservedObject(wrappedValue: model)
    self._globalActivityStore = ObservedObject(wrappedValue: model.globalActivityStore)
    self._automationStore = ObservedObject(wrappedValue: model.automationStore)
    self._sidebarCollapsed = sidebarCollapsed
    self._filter = filter
    self._selectedItemId = selectedItemId
    self.onContinueInBot = onContinueInBot
    self.onContinueTask = onContinueTask
  }

  @State private var openingTask = false
  @State private var taskOpenError: String?
  @State private var searchQuery = ""
  @State private var debouncedSearchQuery = ""
  @State private var runtimeObservation: GlobalTaskRuntimeObservation?
  @State private var runtimeRefreshRevision = 0
  @State private var runtimeObservationError: String?
  @State private var runtimeObservationLoading = false
  @State private var canonicalDetail: RequirementRecordDetail?
  @State private var canonicalDetailError: String?
  @State private var narrowDetailPresented = false
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private func filterActivityItems(from allItems: [DetaillessActivityItem])
    -> [DetaillessActivityItem]
  {
    let base: [DetaillessActivityItem] = {
      switch filter {
      case .all:
        return allItems
      case .running:
        return allItems.filter { $0.actuallyRunning }
      case .delivered:
        return allItems.filter { $0.status == .delivered }
      }
    }()
    let q = debouncedSearchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !q.isEmpty else { return base }
    return base.filter {
      $0.title.localizedCaseInsensitiveContains(q)
        || $0.taskRef.localizedCaseInsensitiveContains(q)
        || $0.stageSummary.localizedCaseInsensitiveContains(q)
        || ($0.blocker?.localizedCaseInsensitiveContains(q) ?? false)
    }
  }

  private func resolveSelectedActivityItem(
    in items: [DetaillessActivityItem]
  ) -> DetaillessActivityItem? {
    if let selectedItemId, let match = items.first(where: { $0.id == selectedItemId }) {
      return match
    }
    return items.first
  }

  var body: some View {
    let allItems = model.globalActivityItems
    let runningCount = model.cachedGlobalRunningCount
    let filteredItems = filterActivityItems(from: allItems)
    let selectedItem = resolveSelectedActivityItem(in: filteredItems)
    let selectedId = selectedItem?.id
    ForgePageShell(
      title: "",
      showHeaderDivider: false,
      leadingExtra: {
      },
      trailing: {
        ForgeFlatIconButton(
          systemName: "arrow.clockwise",
          helpText: "刷新",
          isLoading: model.globalActivityLoading
        ) {
          Task { await model.loadGlobalActivity() }
        }
      },
      content: {
        VStack(alignment: .leading, spacing: 0) {
          VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 12) {
              Text("活动")
                .font(.system(size: 22, weight: .semibold))
                .foregroundStyle(theme.ink.primary.color)
              if runningCount > 0 {
                ForgeStatusPill(status: .running, detail: "\(runningCount)")
              }
              Spacer()
              ForgeSearchField(placeholder: "搜索活动", text: $searchQuery)
                .frame(width: 210)
            }

            HStack {
              ForgeInlineTabBar(
                options: ActivityFilterTab.allCases,
                selection: $filter,
                title: { $0.rawValue }
              )
              Spacer()
            }
          }
          .padding(.horizontal, 36)
          .padding(.top, 16)
          .padding(.bottom, 12)

          GeometryReader { geo in
            let isNarrow = geo.size.width < 720
            if isNarrow, narrowDetailPresented, let detail = selectedItem {
              activityDetailStage(
                detail,
                showBackToList: true,
                allItems: allItems,
                detailViewportWidth: geo.size.width
              )
              .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
              HStack(spacing: 0) {
                activitySpatialFeed(
                  isNarrow: isNarrow, filteredItems: filteredItems, selectedId: selectedId
                )
                .frame(maxWidth: isNarrow ? .infinity : 370, maxHeight: .infinity)

                if !isNarrow, let detail = selectedItem {
                  Rectangle()
                    .fill(theme.strokes.hairline.color.opacity(0.6))
                    .frame(width: 0.5)
                  activityDetailStage(
                    detail,
                    showBackToList: false,
                    allItems: allItems,
                    detailViewportWidth: max(360, geo.size.width - 371)
                  )
                  .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
              }
            }
          }
          .task { await model.loadGlobalActivityIfNeeded() }
          .task(id: searchQuery) {
            if searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
              debouncedSearchQuery = ""
              return
            }
            try? await Task.sleep(nanoseconds: 100_000_000)
            guard !Task.isCancelled else { return }
            debouncedSearchQuery = searchQuery
          }
        }
      }
    )
  }

  // MARK: - Left Open Activity Feed

  private func activitySpatialFeed(
    isNarrow: Bool,
    filteredItems: [DetaillessActivityItem],
    selectedId: String?
  ) -> some View {
    let isFirstLoad = !globalActivityStore.hasLoadedOnce && globalActivityStore.loading
    return VStack(alignment: .leading, spacing: 0) {
      DataLoadStatusBanner(
        isLoading: globalActivityStore.loading,
        hasCachedData: !model.globalActivityItems.isEmpty,
        errorMessage: globalActivityStore.error,
        lastLoadedAt: globalActivityStore.lastLoadedAt,
        resourceLabel: "实时活动",
        onRetry: { Task { await model.loadGlobalActivity() } },
        onInspectConnection: { ForgeWindowRouter.shared.send(.openSettingsTab(.runtime)) }
      )
      .padding(.horizontal, 24)
      .padding(.bottom, 8)

      if isFirstLoad {
        ForgeTruthfulLoadingView(title: "正在加载活动…")
        Spacer()
      } else if filteredItems.isEmpty {
        let trimmed = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        let hasAny = !model.globalActivityItems.isEmpty
        if globalActivityStore.error != nil && !hasAny {
          ForgeTruthfulEmptyStateView(
            icon: .alertTriangle,
            title: "暂时无法读取活动流",
            message: "请重试或检查连接状态。",
            primaryActionTitle: "重试",
            primaryAction: { Task { await model.loadGlobalActivity() } }
          )
        } else if hasAny && (!trimmed.isEmpty || filter != .all) {
          ForgeTruthfulEmptyStateView(
            icon: .search,
            title: trimmed.isEmpty ? "当前筛选下暂无活动" : "未找到「\(trimmed)」",
            message: "可以清除筛选查看全部实时活动。",
            primaryActionTitle: "清除筛选",
            primaryAction: {
              searchQuery = ""
              filter = .all
            }
          )
        } else {
          ForgeTruthfulEmptyStateView(
            icon: .activity,
            title: "暂无实时活动",
            message: "当任务开始执行或产生运行记录时，会在这里实时展示。"
          )
        }
        Spacer()
      } else {
        let childCountsByParent = Dictionary(grouping: model.globalActivityRecords) {
          $0.parentRequirementId ?? ""
        }.mapValues(\.count)
        ForgeScrollView {
          LazyVStack(spacing: 4) {
            ForEach(filteredItems) { item in
              let isSelected = selectedId == item.id
              let childCount = childCountsByParent[item.requirementId] ?? 0

              Button {
                withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
                  selectedItemId = item.id
                  if isNarrow { narrowDetailPresented = true }
                }
              } label: {
                VStack(alignment: .leading, spacing: 5) {
                  HStack(alignment: .center, spacing: 8) {
                    ForgeStatusDot(status: item.status, size: 7)
                    Text(item.title)
                      .font(.system(size: 13, weight: isSelected ? .semibold : .medium))
                      .foregroundStyle(theme.ink.primary.color)
                      .lineLimit(1)
                    Spacer(minLength: 4)
                    if childCount > 0 {
                      Text("\(childCount) 子项")
                        .font(.system(size: 10.5))
                        .foregroundStyle(theme.ink.tertiary.color)
                    }
                  }

                  Text(item.blocker ?? item.stageSummary)
                    .font(.system(size: 11.5))
                    .foregroundStyle(
                      item.blocker != nil
                        ? theme.semantic.decision.color : theme.ink.secondary.color
                    )
                    .lineLimit(1)
                    .padding(.leading, 15)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                  isSelected ? theme.surfaces.controlSecondary.color : .clear,
                  in: RoundedRectangle(cornerRadius: 12, style: .continuous)
                )
                .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
              }
              .buttonStyle(.plain)
            }
          }
          .padding(.horizontal, 24)
          .padding(.vertical, 6)
        }
      }
    }
  }

  // MARK: - Right Spatial Detail Stage

  private func activityDetailStage(
    _ item: DetaillessActivityItem,
    showBackToList: Bool,
    allItems: [DetaillessActivityItem],
    detailViewportWidth: CGFloat
  ) -> some View {
    let allRecords = model.globalActivityRecords
    var recordById: [String: ForgeRecord] = [:]
    recordById.reserveCapacity(allRecords.count)
    var childRecords: [ForgeRecord] = []
    for rec in allRecords {
      recordById[rec.recordId] = rec
      if rec.parentRequirementId == item.requirementId { childRecords.append(rec) }
    }
    let record = recordById[item.requirementId]
    let parentRecord = record?.parentRequirementId.flatMap { recordById[$0] }

    return VStack(spacing: 0) {
      ForgeScrollView {
        VStack(alignment: .leading, spacing: 16) {
          if showBackToList {
            Button {
              narrowDetailPresented = false
            } label: {
              HStack(spacing: 5) {
                ForgeIcon(.chevronLeft, size: 12)
                Text("返回活动流")
              }
            }
            .buttonStyle(.forgeGhost)
          }

          // 1. Hero Outcome Spatial Card
          ForgeSpatialTile(
            selected: false, cornerRadius: 18, horizontalPadding: 20, verticalPadding: 18
          ) {
            VStack(alignment: .leading, spacing: 12) {
              HStack(alignment: .top, spacing: 10) {
                VStack(alignment: .leading, spacing: 6) {
                  HStack(spacing: 6) {
                    ForgeMetaBadge(text: item.projectName ?? "独立任务", tone: .neutral)
                    if let detail = canonicalDetail, detail.requirementId == item.requirementId {
                      ForgeMetaBadge(text: "r\(detail.revision)", tone: .neutral)
                    }
                  }
                  Text(item.title)
                    .font(.system(size: 16, weight: .semibold))
                    .foregroundStyle(theme.ink.primary.color)
                    .fixedSize(horizontal: false, vertical: true)
                }
                Spacer(minLength: 8)
                HStack(spacing: 8) {
                  Button("在任务中查看") {
                    ForgeWindowRouter.shared.openTaskItem(item.requirementId)
                  }
                  .buttonStyle(.forgeSecondary(size: .sm))
                  ForgeStatusPill(status: item.status)
                }
              }

              if let detail = canonicalDetail, detail.requirementId == item.requirementId {
                if !detail.outcomeStatement.isEmpty {
                  Text(detail.outcomeStatement)
                    .font(.system(size: 13))
                    .lineSpacing(3)
                    .foregroundStyle(theme.ink.secondary.color)
                    .fixedSize(horizontal: false, vertical: true)
                }
                if !detail.progressSummary.isEmpty {
                  Text(detail.progressSummary)
                    .font(.system(size: 12))
                    .foregroundStyle(theme.ink.primary.color)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 9)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(
                      theme.surfaces.canvasRecessed.color,
                      in: RoundedRectangle(cornerRadius: 11, style: .continuous)
                    )
                }
              } else if let canonicalDetailError {
                Text(canonicalDetailError)
                  .font(.system(size: 12))
                  .foregroundStyle(theme.ink.secondary.color)
              } else {
                Text(item.stageSummary)
                  .font(.system(size: 12.5))
                  .foregroundStyle(theme.ink.secondary.color)
              }

              if let blocker = item.blocker {
                HStack(spacing: 8) {
                  ForgeIcon(systemName: "exclamationmark.triangle.fill", size: 11.5)
                    .foregroundStyle(theme.semantic.decision.color)
                  Text(blocker)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(theme.ink.primary.color)
                    .fixedSize(horizontal: false, vertical: true)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                  theme.semantic.decision.color.opacity(theme.isDark ? 0.14 : 0.09),
                  in: RoundedRectangle(cornerRadius: 11, style: .continuous)
                )
              }
            }
          }

          let taskPendingRequests = model.relevantUserRequests.filter {
            $0.status == "pending" && $0.targetRequirementId == item.requirementId
          }
          if !taskPendingRequests.isEmpty {
            ForgeSpatialTile(cornerRadius: 16, horizontalPadding: 18, verticalPadding: 14) {
              HStack(spacing: 10) {
                ForgeStatusDot(status: .waitingDecision, size: 7)
                VStack(alignment: .leading, spacing: 2) {
                  Text("有 \(taskPendingRequests.count) 项待确认决策")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(theme.ink.primary.color)
                  if let first = taskPendingRequests.first {
                    Text(first.title)
                      .font(.system(size: 12))
                      .foregroundStyle(theme.ink.secondary.color)
                      .lineLimit(1)
                  }
                }
                Spacer()
                Button("前往收件箱处理") {
                  ForgeWindowRouter.shared.navigate(to: .inbox)
                }
                .buttonStyle(.forgeSecondary)
              }
            }
          }

          // 2. Execution Topology Swimlane / Rail
          let topologySnapshot = ActivityTopologySnapshot.build(primary: item, allItems: allItems)
          ForgeSpatialTile(cornerRadius: 16, horizontalPadding: 18, verticalPadding: 16) {
            ActivityExecutionTopologyView(
              snapshot: topologySnapshot,
              selectedBranchId: item.id,
              availableWidth: max(320, detailViewportWidth - 88),
              onSelectBranch: { branchId in
                selectedItemId = branchId
              }
            )
          }

          // 2b. Requirement Lineage Tree Strip (Parent -> Current -> Children)
          if parentRecord != nil || !childRecords.isEmpty {
            ForgeSpatialTile(
              recessed: true, cornerRadius: 16, horizontalPadding: 18, verticalPadding: 14
            ) {
              VStack(alignment: .leading, spacing: 10) {
                Text("需求层级关系")
                  .font(.system(size: 11.5, weight: .semibold))
                  .foregroundStyle(theme.ink.tertiary.color)

                let itemIdByReqId = Dictionary(
                  allItems.map { ($0.requirementId, $0.id) },
                  uniquingKeysWith: { first, _ in first }
                )
                if let parent = parentRecord {
                  HStack(spacing: 8) {
                    ForgeIcon(systemName: "arrow.turn.left.up", size: 10.5)
                      .foregroundStyle(theme.ink.tertiary.color)
                    Text("父需求")
                      .font(.system(size: 11, weight: .medium))
                      .foregroundStyle(theme.ink.tertiary.color)
                    Button(parent.title) {
                      if let matchId = itemIdByReqId[parent.recordId] {
                        selectedItemId = matchId
                      }
                    }
                    .buttonStyle(.forgeSecondary)
                  }
                }

                if !childRecords.isEmpty {
                  VStack(alignment: .leading, spacing: 6) {
                    Text("子需求（\(childRecords.count)）")
                      .font(.system(size: 11, weight: .medium))
                      .foregroundStyle(theme.ink.tertiary.color)
                    LazyVGrid(
                      columns: [GridItem(.adaptive(minimum: 180, maximum: 320), spacing: 8)],
                      spacing: 8
                    ) {
                      ForEach(childRecords) { child in
                        Button {
                          if let matchId = itemIdByReqId[child.recordId] {
                            selectedItemId = matchId
                          }
                        } label: {
                          HStack(spacing: 6) {
                            ForgeIcon(systemName: "arrow.turn.down.right", size: 9.5)
                              .foregroundStyle(theme.semantic.accent.color)
                            Text(child.title)
                              .font(.system(size: 11.5, weight: .medium))
                              .foregroundStyle(theme.ink.primary.color)
                              .lineLimit(1)
                            Spacer(minLength: 2)
                          }
                          .padding(.horizontal, 10)
                          .padding(.vertical, 7)
                          .background(
                            theme.surfaces.card.color,
                            in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                          )
                        }
                        .buttonStyle(.plain)
                      }
                    }
                  }
                }
              }
            }
          }

          // 3. Live Runtime Observation Block
          ForgeSpatialTile(cornerRadius: 16, horizontalPadding: 18, verticalPadding: 16) {
            VStack(alignment: .leading, spacing: 10) {
              HStack {
                HStack(spacing: 7) {
                  ForgeIconBadge(systemName: "waveform.path.ecg", tone: .accent, size: 24)
                  Text("实时执行观测")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(theme.ink.primary.color)
                }
                Spacer()
                Button(runtimeObservationLoading ? "核对中…" : "核对状态") {
                  runtimeRefreshRevision += 1
                }
                .buttonStyle(.forgeSecondary)
                .disabled(runtimeObservationLoading)
              }

              if runtimeObservationLoading {
                HStack(spacing: 8) {
                  ProgressView().controlSize(.small)
                  Text("正在核对原任务的 Runtime 状态…")
                    .font(.system(size: 12))
                    .foregroundStyle(theme.ink.secondary.color)
                }
              } else if let observation = runtimeObservation,
                observation.requirementId == item.requirementId
              {
                Text(observation.summary)
                  .font(.system(size: 12.5))
                  .foregroundStyle(theme.ink.primary.color)
                Text("核对时间：\(observation.observedAt.formatted(date: .omitted, time: .standard))")
                  .font(.system(size: 10.5, design: .monospaced))
                  .foregroundStyle(theme.ink.tertiary.color)
              } else if let runtimeObservationError {
                Text("执行状态未确认：\(runtimeObservationError)")
                  .font(.system(size: 12))
                  .foregroundStyle(theme.ink.secondary.color)
              } else {
                Text("尚未核对实时执行状态")
                  .font(.system(size: 12))
                  .foregroundStyle(theme.ink.tertiary.color)
              }

              ForgeDisclosureRow(showDivider: false) {
                HStack(spacing: 6) {
                  Text("执行与证据详情")
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(theme.ink.secondary.color)
                  Spacer()
                  if item.evidenceCount > 0 {
                    ForgeMetaBadge(text: "\(item.evidenceCount) 条证据", tone: .neutral)
                  }
                }
              } detail: {
                let observation =
                  runtimeObservation?.requirementId == item.requirementId
                  ? runtimeObservation : nil
                let autopilot =
                  observation?.status ?? model.planningAutopilotStatuses[item.requirementId]
                let updatedText =
                  (autopilot?.updatedAt ?? item.updatedAt).flatMap { $0.isEmpty ? nil : $0 }
                  ?? "未知 (Stale)"
                VStack(alignment: .leading, spacing: 5) {
                  detailLine(
                    "来源",
                    autopilot != nil
                      ? "Forge Autopilot" : (observation != nil ? "Forge 原生任务与 Runtime 回读" : "任务快照")
                  )
                  detailLine("更新", updatedText)
                  if let repo = observation?.repoId { detailLine("仓库", repo) }
                  if let checkout = observation?.checkoutId { detailLine("Checkout", checkout) }
                  if let runId = autopilot?.runId { detailLine("Run", runId) }
                  if let planId = autopilot?.currentPlanId { detailLine("计划", planId) }
                  if let opId = autopilot?.pendingProcessId ?? autopilot?.pendingCommandRequestId
                    ?? item.runId
                  {
                    detailLine("待核对", opId)
                  }
                  if let modelName = autopilot?.model { detailLine("模型", modelName) }
                  if let status = autopilot?.runStatus { detailLine("记录", status) }
                  if let reason = autopilot?.stopReason, !reason.isEmpty {
                    detailLine("原因", reason)
                  }
                  if let summary = autopilot?.lastSummary, !summary.isEmpty {
                    Text(summary).font(.system(size: 11.5))
                  }
                  if let autopilot, !autopilot.evidenceRefs.isEmpty {
                    detailLine("证据", "\(autopilot.evidenceRefs.count) 条")
                    ForEach(autopilot.evidenceRefs, id: \.self) { ref in
                      Text(ref)
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundStyle(theme.ink.tertiary.color)
                        .textSelection(.enabled)
                    }
                  }
                }
              }
            }
          }

          // 4. Remaining Work & Acceptance Criteria
          if let detail = canonicalDetail, detail.requirementId == item.requirementId,
            !detail.remainingWork.isEmpty || !detail.acceptanceCriteria.isEmpty
          {
            ForgeSpatialTile(
              recessed: true, cornerRadius: 16, horizontalPadding: 18, verticalPadding: 14
            ) {
              VStack(alignment: .leading, spacing: 10) {
                if !detail.remainingWork.isEmpty {
                  ForgeDisclosureRow(showDivider: !detail.acceptanceCriteria.isEmpty) {
                    Text("剩余工作（\(detail.remainingWork.count)）")
                      .font(.system(size: 12, weight: .semibold))
                      .foregroundStyle(theme.ink.primary.color)
                  } detail: {
                    VStack(alignment: .leading, spacing: 6) {
                      ForEach(Array(detail.remainingWork.enumerated()), id: \.offset) { _, work in
                        Text("• \(work)")
                          .font(.system(size: 11.5))
                          .foregroundStyle(theme.ink.secondary.color)
                      }
                    }
                  }
                }
                if !detail.acceptanceCriteria.isEmpty {
                  ForgeDisclosureRow(showDivider: false) {
                    Text("验收标准与证据（\(detail.acceptanceCriteria.count)）")
                      .font(.system(size: 12, weight: .semibold))
                      .foregroundStyle(theme.ink.primary.color)
                  } detail: {
                    VStack(alignment: .leading, spacing: 6) {
                      ForEach(Array(detail.acceptanceCriteria.enumerated()), id: \.offset) {
                        _, criterion in
                        Text("• \(criterion)")
                          .font(.system(size: 11.5))
                          .foregroundStyle(theme.ink.secondary.color)
                      }
                    }
                  }
                }
              }
            }
          }

          Text("回读不授予执行权限；需求交付以原生验收记录为准。")
            .font(.system(size: 11))
            .foregroundStyle(theme.ink.tertiary.color)
            .padding(.horizontal, 4)
        }
        .padding(.horizontal, 22)
        .padding(.vertical, 18)
      }

      // Floating bottom action bar
      HStack(spacing: 10) {
        if let taskOpenError {
          Text(taskOpenError)
            .font(.system(size: 11.5))
            .foregroundStyle(theme.semantic.decision.color)
            .lineLimit(1)
        }
        Spacer()
        if !model.autopilotOutcomeUnknown(for: item.requirementId),
          let ap = model.planningAutopilotStatuses[item.requirementId],
          ap.runStatus == "paused" || ap.runStatus == "running"
        {
          let op = ap.runStatus == "running" ? "pause" : "resume"
          Button(ap.runStatus == "running" ? "暂停 Autopilot" : "恢复 Autopilot") {
            Task {
              _ = await model.controlAutopilot(requirementId: item.requirementId, operation: op)
            }
          }
          .buttonStyle(.forgeSecondary)
        }
        Button(openingTask ? "核对任务…" : "继续任务 →") {
          openingTask = true
          taskOpenError = nil
          Task {
            let opened = await onContinueTask(item.requirementId)
            if !opened { taskOpenError = model.error ?? "任务上下文未确认。" }
            openingTask = false
          }
        }
        .buttonStyle(.forgePrimary(size: .md))
        .disabled(openingTask || model.busy || !item.requirementActive)
      }
      .padding(.horizontal, 22)
      .padding(.vertical, 12)
      .background(theme.surfaces.canvasOpaque.color.opacity(0.92))
    }
    .background(theme.surfaces.canvasRecessed.color.opacity(0.45))
    .task(id: "\(item.requirementId):\(runtimeRefreshRevision)") {
      canonicalDetail = nil
      canonicalDetailError = nil
      runtimeObservation = nil
      runtimeObservationError = nil
      runtimeObservationLoading = true
      defer { runtimeObservationLoading = false }
      do {
        let observation = try await model.readGlobalTaskRuntimeObservation(item.requirementId)
        guard !Task.isCancelled else { return }
        runtimeObservation = observation
        canonicalDetail = observation.detail
      } catch {
        guard !Task.isCancelled else { return }
        runtimeObservationError = error.localizedDescription
        do {
          let detail = try await model.readGlobalRequirementDetail(item.requirementId)
          guard !Task.isCancelled else { return }
          canonicalDetail = detail
        } catch {
          guard !Task.isCancelled else { return }
          canonicalDetailError = error.localizedDescription
        }
      }
    }
  }

  private func detailLine(_ label: String, _ value: String) -> some View {
    HStack(alignment: .firstTextBaseline, spacing: 8) {
      Text(label)
        .font(.system(size: 11, weight: .medium))
        .foregroundStyle(theme.ink.tertiary.color)
        .frame(width: 48, alignment: .leading)
      Text(value)
        .font(.system(size: 11.5))
        .foregroundStyle(theme.ink.secondary.color)
        .textSelection(.enabled)
    }
  }
}
