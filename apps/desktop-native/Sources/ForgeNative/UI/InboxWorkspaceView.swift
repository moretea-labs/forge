import ForgeExtensionHost
import SwiftUI

enum InboxFilterTab: String, CaseIterable, Identifiable {
  case pending = "待处理"
  case all = "全部"
  var id: String { rawValue }
}

/// Spatial Decision Stage for Inbox (#743):
/// Bento triage filter tiles + Master-Detail spatial decision canvas (zero SaaS ticket tables).
struct InboxWorkspaceView: View {
  @ObservedObject var model: NativeWorkspace
  @ObservedObject private var userRequestsStatusStore: UserRequestsStatusStore
  @Binding var sidebarCollapsed: Bool
  let onContinueInBot: (String) -> Void

  init(
    model: NativeWorkspace,
    sidebarCollapsed: Binding<Bool>,
    onContinueInBot: @escaping (String) -> Void
  ) {
    self._model = ObservedObject(wrappedValue: model)
    self._userRequestsStatusStore = ObservedObject(wrappedValue: model.userRequestsStatusStore)
    self._sidebarCollapsed = sidebarCollapsed
    self.onContinueInBot = onContinueInBot
  }

  @State private var filter: InboxFilterTab = .pending
  @State private var selectedCategory: DetaillessInboxCategory? = nil
  @State private var selectedItemId: String? = nil
  @State private var searchQuery = ""
  @State private var debouncedSearchQuery = ""
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private func computeAllItems() -> [DetaillessInboxDedupeItem] {
    let includeResolved = filter == .all
    let key = (model.projectionRevision, includeResolved)
    if let cachedKey = userRequestsStatusStore.cachedInboxProjectionKey, cachedKey == key {
      return userRequestsStatusStore.cachedInboxProjection
    }
    let base = includeResolved ? model.userRequests : model.relevantUserRequests
    let built = DetaillessInboxProjectionEngine.build(from: base, includeResolved: includeResolved)
    userRequestsStatusStore.cachedInboxProjection = built
    userRequestsStatusStore.cachedInboxProjectionKey = key
    return built
  }

  private func filterItems(from allItems: [DetaillessInboxDedupeItem])
    -> [DetaillessInboxDedupeItem]
  {
    let categoryFiltered: [DetaillessInboxDedupeItem] = {
      guard let selectedCategory else { return allItems }
      return allItems.filter { $0.category == selectedCategory }
    }()
    let q = debouncedSearchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !q.isEmpty else { return categoryFiltered }
    return categoryFiltered.filter { item in
      let req = item.primaryRequest
      return req.title.localizedCaseInsensitiveContains(q)
        || req.summary.localizedCaseInsensitiveContains(q)
        || req.actionRequired.localizedCaseInsensitiveContains(q)
        || (req.targetRepoId?.localizedCaseInsensitiveContains(q) ?? false)
        || item.category.label.localizedCaseInsensitiveContains(q)
    }
  }

  private func resolveSelectedItem(in items: [DetaillessInboxDedupeItem])
    -> DetaillessInboxDedupeItem?
  {
    if let selectedItemId, let match = items.first(where: { $0.id == selectedItemId }) {
      return match
    }
    return items.first
  }

  var body: some View {
    let allItems = computeAllItems()
    let items = filterItems(from: allItems)
    let selectedItem = resolveSelectedItem(in: items)
    let selectedId = selectedItem?.id
    let categoryCounts: (decision: Int, delivery: Int, failure: Int) = {
      var decision = 0
      var delivery = 0
      var failure = 0
      for item in allItems {
        switch item.category {
        case .decision: decision += 1
        case .delivery: delivery += 1
        case .failure: failure += 1
        }
      }
      return (decision, delivery, failure)
    }()
    ForgePageShell(
      title: "",
      showHeaderDivider: false,
      leadingExtra: {
      },
      trailing: {
        ForgeFlatIconButton(
          systemName: "arrow.clockwise",
          helpText: "刷新",
          isLoading: model.userRequestsLoading
        ) {
          Task { await model.loadUserRequests() }
        }
      },
      content: {
        VStack(alignment: .leading, spacing: 0) {
          VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 12) {
              Text("收件箱")
                .font(.system(size: 22, weight: .semibold))
                .foregroundStyle(theme.ink.primary.color)
              Spacer()
              ForgeSearchField(placeholder: "搜索", text: $searchQuery)
                .frame(width: 210)
            }

            HStack(spacing: 10) {
              ForgeInlineTabBar(
                options: InboxFilterTab.allCases,
                selection: $filter,
                title: { $0.rawValue }
              )
              if !allItems.isEmpty || selectedCategory != nil {
                if categoryCounts.decision > 0 || selectedCategory == .decision {
                  categoryFilterPill("需拍板 \(categoryCounts.decision)", category: .decision)
                }
                if categoryCounts.delivery > 0 || selectedCategory == .delivery {
                  categoryFilterPill("待验收 \(categoryCounts.delivery)", category: .delivery)
                }
                if categoryCounts.failure > 0 || selectedCategory == .failure {
                  categoryFilterPill("阻断 \(categoryCounts.failure)", category: .failure)
                }
              }
              Spacer()
            }
          }
          .padding(.horizontal, 36)
          .padding(.top, 16)
          .padding(.bottom, 14)

          DataLoadStatusBanner(
            isLoading: userRequestsStatusStore.loading,
            hasCachedData: !allItems.isEmpty,
            errorMessage: model.userRequestsError,
            lastLoadedAt: userRequestsStatusStore.lastLoadedAt,
            resourceLabel: "待确认事项",
            onRetry: { Task { await model.loadUserRequests() } },
            onInspectConnection: { ForgeWindowRouter.shared.send(.openSettingsTab(.runtime)) }
          )
          .padding(.horizontal, 22)
          .padding(.bottom, 10)

          if !userRequestsStatusStore.hasLoadedOnce && userRequestsStatusStore.loading {
            ForgeTruthfulLoadingView(title: "正在加载待确认事项…")
            Spacer()
          } else if items.isEmpty {
            emptyStateStage
              .padding(.horizontal, 22)
              .padding(.top, 8)
              .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
          } else {
            GeometryReader { geo in
              let isSplit = geo.size.width >= 760
              if isSplit {
                HStack(spacing: 0) {
                  ForgeScrollView {
                    LazyVStack(spacing: 10) {
                      ForEach(items) { item in
                        inboxQueueCard(item, selected: selectedId == item.id)
                      }
                    }
                    .padding(.horizontal, 22)
                    .padding(.vertical, 6)
                    .padding(.bottom, 18)
                  }
                  .frame(width: min(max(geo.size.width * 0.42, 320), 420))

                  if let active = selectedItem {
                    ForgeScrollView {
                      decisionFocusCanvas(active)
                        .padding(.horizontal, 22)
                        .padding(.vertical, 6)
                        .padding(.bottom, 24)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                  }
                }
              } else {
                ForgeScrollView {
                  LazyVStack(spacing: 14) {
                    ForEach(items) { item in
                      decisionFocusCanvas(item)
                    }
                  }
                  .padding(.horizontal, 22)
                  .padding(.vertical, 6)
                  .padding(.bottom, 22)
                }
              }
            }
          }
        }
      }
    )
    .onChange(of: filter) { _ in
      selectedCategory = nil
    }
    .onChange(of: allItems.count) { _ in
      if let cat = selectedCategory,
        !allItems.isEmpty,
        !allItems.contains(where: { $0.category == cat })
      {
        selectedCategory = nil
      }
    }
    .task {
      if model.userRequests.isEmpty && !model.userRequestsLoading {
        await model.loadUserRequests()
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
  }

  private func categoryFilterPill(_ title: String, category: DetaillessInboxCategory) -> some View {
    let isSelected = selectedCategory == category
    return Button(title) {
      withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
        selectedCategory = isSelected ? nil : category
      }
    }
    .buttonStyle(isSelected ? .forgePrimary : .forgeGhost)
  }

  @ViewBuilder
  private var emptyStateStage: some View {
    let trimmed = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    if model.userRequestsError != nil && model.userRequests.isEmpty {
      ForgeTruthfulEmptyStateView(
        icon: .alertTriangle,
        title: "暂时无法读取待确认事项",
        message: "请重试或检查连接状态；连接恢复后会自动同步待决策项。",
        primaryActionTitle: "重试",
        primaryAction: { Task { await model.loadUserRequests() } }
      )
    } else if !trimmed.isEmpty || selectedCategory != nil {
      ForgeTruthfulEmptyStateView(
        icon: .search,
        title: trimmed.isEmpty ? "该分类下暂无事项" : "未找到「\(trimmed)」",
        message: "可以清除筛选条件查看全部待确认事项。",
        primaryActionTitle: "清空筛选",
        primaryAction: {
          searchQuery = ""
          selectedCategory = nil
        }
      )
    } else {
      ForgeTruthfulEmptyStateView(
        icon: .inbox,
        title: "当前没有需要你处理的决策",
        message: "当任务需要你拍板、授权或验收时，会第一时间出现在这里。"
      )
    }
  }

  private func inboxQueueCard(_ item: DetaillessInboxDedupeItem, selected: Bool) -> some View {
    let req = item.primaryRequest
    let tone = categoryTone(item.category)
    return Button {
      withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
        selectedItemId = item.id
      }
    } label: {
      VStack(alignment: .leading, spacing: 5) {
        HStack(spacing: 6) {
          Circle()
            .fill(tone.color(in: theme))
            .frame(width: 6, height: 6)
          let ownerBot = model.bot(for: req)
          Text(item.category.label)
            .font(.system(size: 11, weight: .medium))
            .foregroundStyle(theme.ink.tertiary.color)
          HStack(spacing: 4) {
            ForgeBotMascotView(overrideStyle: ownerBot.mascotStyle, scale: 0.14)
              .frame(width: 13, height: 13)
            Text(ownerBot.name)
              .font(.system(size: 10.5, weight: .medium))
              .foregroundStyle(theme.ink.secondary.color)
          }
          if item.occurrenceCount > 1 {
            Text("×\(item.occurrenceCount)")
              .font(.system(size: 10.5, design: .monospaced))
              .foregroundStyle(theme.ink.tertiary.color)
          }
          Spacer()
        }
        Text(req.title)
          .font(.system(size: 13, weight: selected ? .semibold : .medium))
          .foregroundStyle(theme.ink.primary.color)
          .lineLimit(2)
          .multilineTextAlignment(.leading)
        if !req.actionRequired.isEmpty {
          Text(localizedActionRequired(req.actionRequired))
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.secondary.color)
            .lineLimit(1)
        }
      }
      .padding(.horizontal, 14)
      .padding(.vertical, 11)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(
        selected ? theme.surfaces.controlSecondary.color : .clear,
        in: RoundedRectangle(cornerRadius: 12, style: .continuous)
      )
      .contentShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
    }
    .buttonStyle(.plain)
  }

  private func decisionFocusCanvas(_ item: DetaillessInboxDedupeItem) -> some View {
    let req = item.primaryRequest
    let tone = categoryTone(item.category)
    let accentColor = tone.color(in: theme)

    return ForgeSpatialTile(
      selected: false, cornerRadius: 20, horizontalPadding: 22, verticalPadding: 20
    ) {
      VStack(alignment: .leading, spacing: 14) {
        HStack(alignment: .top, spacing: 10) {
          VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
              let ownerBot = model.bot(for: req)
              ForgeMetaBadge(text: item.category.label, tone: tone, showDot: true)
              HStack(spacing: 4) {
                ForgeBotMascotView(overrideStyle: ownerBot.mascotStyle, scale: 0.16)
                  .frame(width: 15, height: 15)
                Text(ownerBot.name)
                  .font(.system(size: 11, weight: .medium))
                  .foregroundStyle(theme.ink.secondary.color)
              }
              .padding(.horizontal, 7)
              .padding(.vertical, 2)
              .background(theme.surfaces.controlSecondary.color.opacity(0.65), in: Capsule())
              if item.occurrenceCount > 1 {
                ForgeMetaBadge(text: "合并 ×\(item.occurrenceCount)", tone: .neutral)
              }
              if req.status != "pending" {
                ForgeMetaBadge(text: localizedRequestStatus(req.status), tone: .neutral)
              }
            }
            Text(req.title)
              .font(.system(size: 16, weight: .semibold))
              .foregroundStyle(theme.ink.primary.color)
              .fixedSize(horizontal: false, vertical: true)
          }
          Spacer()
        }

        if !req.summary.isEmpty {
          ForgeContentRenderView(
            text: req.summary,
            style: .from(theme, compact: false),
            componentResolver: { componentId in
              model.extensionHost.resolveActiveComponent(id: componentId)
            },
            onComponentAction: { action, payload in
              model.handleExtensionAction(action: action, payload: payload)
            },
            onComponentInvoke: { action, payload in
              try await model.invokeExtensionHostBridge(actionName: action, params: payload)
            }
          )
        }

        if !req.actionRequired.isEmpty {
          let actionKey = req.actionRequired.trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
          HStack(alignment: .center, spacing: 8) {
            ForgeIcon(.arrowRight, size: 13).foregroundStyle(accentColor)
            Text(localizedActionRequired(req.actionRequired))
              .font(.system(size: 12.5, weight: .medium)).foregroundStyle(theme.ink.primary.color)
              .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 4)
            if actionKey == "login" {
              Button("前往登录") { ForgeWindowRouter.shared.openSettings(.credentials) }.buttonStyle(
                .forgeSecondary(size: .sm))
            } else if actionKey == "grant_permission" {
              Button("前往授权") { ForgeWindowRouter.shared.openSettings(.security) }.buttonStyle(
                .forgeSecondary(size: .sm))
            }
          }
          .padding(.horizontal, 14).padding(.vertical, 10)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(
            accentColor.opacity(theme.isDark ? 0.14 : 0.085),
            in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        }

        HStack(spacing: 8) {
          UserRequestDecisionActions(
            request: req, isBusy: model.userRequestsLoading
          ) { decision in
            Task { await model.resolveUserRequest(req, decision: decision, source: .inbox) }
          }
          Spacer(minLength: 6)
          if let requirementId = req.targetRequirementId, !requirementId.isEmpty {
            Button("查看关联任务") {
              ForgeWindowRouter.shared.openTaskItem(requirementId)
            }
            .buttonStyle(.forgeSecondary(size: .sm))
          }
          let ownerBot = model.bot(for: req)
          Button {
            model.selectBot(ownerBot.id)
            onContinueInBot("跟进通知事项「\(req.title)」：\(req.summary)")
          } label: {
            HStack(spacing: 5) {
              ForgeBotMascotView(overrideStyle: ownerBot.mascotStyle, scale: 0.15)
                .frame(width: 14, height: 14)
              Text("让 \(ownerBot.name) 处理")
            }
          }
          .buttonStyle(.forgeGhost)
        }
        .padding(.top, 2)

        ForgeDisclosureRow(showDivider: false) {
          Text("来源与证据详情")
            .font(.system(size: 11.5, weight: .medium))
            .foregroundStyle(theme.ink.tertiary.color)
        } detail: {
          VStack(alignment: .leading, spacing: 4) {
            Text("请求 ID：\(req.requestId)")
              .font(.system(size: 10.5, design: .monospaced))
              .foregroundStyle(theme.ink.secondary.color)
              .textSelection(.enabled)
            Text("类型：\(req.kind) · 状态：\(req.status)")
              .font(.system(size: 10.5, design: .monospaced))
              .foregroundStyle(theme.ink.tertiary.color)
            if let targetRepo = req.targetRepoId, !targetRepo.isEmpty {
              Text("工作区：\(targetRepo)")
                .font(.system(size: 10.5, design: .monospaced))
                .foregroundStyle(theme.ink.tertiary.color)
            }
            if let scopeId = req.targetScopeId, !scopeId.isEmpty {
              Text("目标范围：\(req.targetScopeKind ?? "unknown") · \(scopeId)")
                .font(.system(size: 10.5, design: .monospaced))
                .foregroundStyle(theme.ink.secondary.color)
                .textSelection(.enabled)
            }
            if let requirementId = req.targetRequirementId, !requirementId.isEmpty {
              Text("关联任务：\(requirementId)")
                .font(.system(size: 10.5, design: .monospaced))
                .foregroundStyle(theme.ink.secondary.color)
                .textSelection(.enabled)
            }
            if let updatedAt = req.updatedAt, !updatedAt.isEmpty {
              Text("更新时间：\(updatedAt)")
                .font(.system(size: 10.5, design: .monospaced))
                .foregroundStyle(theme.ink.tertiary.color)
            }
          }
        }
      }
    }
  }

  private func categoryTone(_ category: DetaillessInboxCategory) -> ForgeNeutralTone {
    switch category {
    case .delivery: return .positive
    case .decision: return .caution
    case .failure: return .critical
    }
  }

  private func localizedActionRequired(_ raw: String) -> String {
    switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
    case "login": return "需前往连接设置完成登录"
    case "grant_permission": return "需前往权限设置授予对应权限"
    case "confirm_destructive": return "请在原操作中核对影响并确认"
    default: return raw
    }
  }

  private func localizedRequestStatus(_ raw: String) -> String {
    switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
    case "approved": return "已同意"
    case "rejected": return "已拒绝"
    case "resolved": return "已处理"
    case "cancelled": return "已取消"
    case "expired": return "已过期"
    default: return raw
    }
  }
}
