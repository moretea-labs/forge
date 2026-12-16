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

  @State private var searchQuery = ""
  @State private var debouncedSearchQuery = ""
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
              ActivityDetailStageView(
                model: model,
                item: detail,
                showBackToList: true,
                detailViewportWidth: geo.size.width,
                selectedItemId: $selectedItemId,
                narrowDetailPresented: $narrowDetailPresented,
                onContinueTask: onContinueTask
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
                  ActivityDetailStageView(
                    model: model,
                    item: detail,
                    showBackToList: false,
                    detailViewportWidth: max(360, geo.size.width - 371),
                    selectedItemId: $selectedItemId,
                    narrowDetailPresented: $narrowDetailPresented,
                    onContinueTask: onContinueTask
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
        let childCountsByParent = globalActivityStore.childCountsByParentId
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
}
