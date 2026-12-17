import SwiftUI

enum ActivityFilterTab: String, CaseIterable, Identifiable {
  case all = "全部"
  case running = "推进中"
  case delivered = "已交付"
  var id: String { rawValue }
}

/// Compact floating task list shown on hovering the global top-right Activity icon.
struct ActivityHoverTaskPopover: View {
  let items: [DetaillessActivityItem]
  let onSelectItem: (DetaillessActivityItem) -> Void
  let onOpenPanel: () -> Void
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 6) {
        Text("活动任务")
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        if !items.isEmpty {
          Text("\(items.count)")
            .font(.system(size: 10.5, weight: .medium, design: .monospaced))
            .foregroundStyle(theme.ink.tertiary.color)
        }
        Spacer()
        Button("全部面板") {
          onOpenPanel()
        }
        .buttonStyle(.forgeGhost)
      }
      .padding(.horizontal, 12)
      .padding(.vertical, 9)

      Rectangle()
        .fill(theme.strokes.hairline.color)
        .frame(height: 0.5)

      if items.isEmpty {
        ForgeCard(style: .inset, horizontalPadding: 10, verticalPadding: 9) {
          HStack(spacing: 7) {
            ForgeIcon(systemName: "checkmark.circle", size: 11.5)
              .foregroundStyle(theme.ink.tertiary.color)
            Text("当前暂无推进中或待确认的任务")
              .font(.system(size: 11.5))
              .foregroundStyle(theme.ink.secondary.color)
          }
        }
        .padding(10)
      } else {
        ForgeScrollView {
          LazyVStack(alignment: .leading, spacing: 2) {
            ForEach(items.prefix(12)) { item in
              Button {
                onSelectItem(item)
              } label: {
                HStack(alignment: .top, spacing: 8) {
                  ForgeStatusDot(status: item.status, size: 6)
                    .padding(.top, 5)
                  VStack(alignment: .leading, spacing: 2) {
                    Text(item.title)
                      .font(.system(size: 12, weight: .medium))
                      .foregroundStyle(theme.ink.primary.color)
                      .lineLimit(1)
                    Text(item.blocker ?? item.stageSummary)
                      .font(.system(size: 11))
                      .foregroundStyle(
                        item.blocker != nil
                          ? theme.semantic.decision.color : theme.ink.secondary.color
                      )
                      .lineLimit(1)
                  }
                  Spacer(minLength: 4)
                  Text(item.dimensions.primaryStatusLabel)
                    .font(.system(size: 10.5))
                    .foregroundStyle(theme.ink.tertiary.color)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .forgeHoverFill(cornerRadius: 7)
                .contentShape(Rectangle())
              }
              .buttonStyle(.plain)
            }
          }
          .padding(6)
        }
        .frame(maxHeight: 300)
      }
    }
    .frame(width: 292)
    .background(
      theme.surfaces.card.color,
      in: RoundedRectangle(cornerRadius: 12, style: .continuous)
    )
    .overlay(
      RoundedRectangle(cornerRadius: 12, style: .continuous)
        .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
    )
    .shadow(
      color: Color.black.opacity(theme.isDark ? 0.28 : 0.08),
      radius: 16,
      x: 0,
      y: 6
    )
  }
}

/// Global slide-over Activity panel opened by clicking the top-right Activity icon,
/// clicking a task in the hover list, or clicking activity inside a Bot message.
struct ActivityCornerPanelView: View {
  @ObservedObject private var globalActivityStore: GlobalActivityStore
  @ObservedObject private var automationStore: AutomationWorkspaceStore
  let scopedActivityItems: [DetaillessActivityItem]
  let globalActivityItems: [DetaillessActivityItem]
  let liveActivity: AgentLiveActivity?
  let isBusy: Bool
  @Binding var selectedItemId: String?
  let onRefreshAutopilot: () async -> Void
  let onClose: () -> Void
  var onReturnToMessage: (() -> Void)? = nil
  let onContinueInBot: (String) -> Void

  init(
    globalActivityStore: GlobalActivityStore,
    automationStore: AutomationWorkspaceStore,
    scopedActivityItems: [DetaillessActivityItem],
    globalActivityItems: [DetaillessActivityItem],
    liveActivity: AgentLiveActivity?,
    isBusy: Bool,
    selectedItemId: Binding<String?>,
    onRefreshAutopilot: @escaping () async -> Void,
    onClose: @escaping () -> Void,
    onReturnToMessage: (() -> Void)? = nil,
    onContinueInBot: @escaping (String) -> Void
  ) {
    self._globalActivityStore = ObservedObject(wrappedValue: globalActivityStore)
    self._automationStore = ObservedObject(wrappedValue: automationStore)
    self.scopedActivityItems = scopedActivityItems
    self.globalActivityItems = globalActivityItems
    self.liveActivity = liveActivity
    self.isBusy = isBusy
    self._selectedItemId = selectedItemId
    self.onRefreshAutopilot = onRefreshAutopilot
    self.onClose = onClose
    self.onReturnToMessage = onReturnToMessage
    self.onContinueInBot = onContinueInBot
  }

  @State private var filter: ActivityFilterTab = .all
  @State private var searchQuery = ""
  @State private var debouncedSearchQuery = ""
  @Environment(\.forgeTheme) private var theme

  private var allItems: [DetaillessActivityItem] {
    let scoped = scopedActivityItems
    let global = globalActivityItems
    if global.isEmpty { return scoped }
    if scoped.isEmpty { return global }
    let scopedIds = Set(scoped.map(\.id))
    let globalExtra = global.filter { !scopedIds.contains($0.id) }
    return globalExtra.isEmpty ? scoped : scoped + globalExtra
  }

  private func filteredItems(from all: [DetaillessActivityItem]) -> [DetaillessActivityItem] {
    let base: [DetaillessActivityItem] = {
      switch filter {
      case .all:
        return all
      case .running:
        return all.filter { $0.actuallyRunning }
      case .delivered:
        return all.filter { $0.status == .delivered }
      }
    }()
    let q = debouncedSearchQuery
    guard !q.isEmpty else { return base }
    return base.filter {
      $0.title.localizedCaseInsensitiveContains(q)
        || $0.taskRef.localizedCaseInsensitiveContains(q)
        || $0.stageSummary.localizedCaseInsensitiveContains(q)
        || ($0.blocker?.localizedCaseInsensitiveContains(q) ?? false)
    }
  }

  var body: some View {
    let all = allItems
    let filtered = filteredItems(from: all)
    let resolvedSelectedId: String? = {
      if let selectedItemId, all.contains(where: { $0.id == selectedItemId }) {
        return selectedItemId
      }
      return filtered.first?.id
    }()
    VStack(spacing: 0) {
      HStack(spacing: 6) {
        Text("活动")
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        Spacer()
        if let onReturnToMessage {
          Button("返回原消息") {
            onReturnToMessage()
          }
          .buttonStyle(.forgeGhost)
        }
        Button("全部任务") {
          onClose()
          ForgeWindowRouter.shared.navigate(to: DetaillessDestination.requirements)
        }
        .buttonStyle(.forgeGhost)
        ForgeFlatIconButton(systemName: "sidebar.right", helpText: "切换到检查栏 (⌘⌥I)") {
          ForgeWindowRouter.shared.send(.toggleInspector)
        }
        ForgeFlatIconButton(systemName: "globe", helpText: "切换到浏览器栏 (⌘⇧B)") {
          ForgeWindowRouter.shared.send(.toggleBrowserSplit)
        }
        ForgeFlatIconButton(systemName: "xmark", helpText: "关闭活动面板") {
          onClose()
        }
      }
      .padding(.horizontal, 14)
      .frame(height: 44)

      Rectangle()
        .fill(theme.strokes.hairline.color)
        .frame(height: 0.5)

      VStack(alignment: .leading, spacing: 10) {
        ForgeSearchField(placeholder: "筛选任务标题、编号或阻塞…", text: $searchQuery)

        HStack(spacing: 4) {
          ForEach(ActivityFilterTab.allCases, id: \.self) { tab in
            let active = filter == tab
            Button {
              filter = tab
            } label: {
              Text(tab.rawValue)
                .font(.system(size: 11.5, weight: active ? .medium : .regular))
                .foregroundStyle(active ? theme.ink.primary.color : theme.ink.tertiary.color)
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(
                  active ? theme.surfaces.canvasRecessed.color : .clear,
                  in: RoundedRectangle(cornerRadius: 6, style: .continuous)
                )
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
          }
          Spacer()
        }
      }
      .padding(.horizontal, 14)
      .padding(.vertical, 10)

      Rectangle()
        .fill(theme.strokes.hairline.color)
        .frame(height: 0.5)

      ForgeScrollView {
        VStack(alignment: .leading, spacing: 12) {
          if let live = liveActivity {
            VStack(alignment: .leading, spacing: 6) {
              HStack(spacing: 6) {
                if isBusy {
                  ProgressView().controlSize(.small)
                } else {
                  ForgeStatusDot(status: .delivered)
                }
                Text(live.lastActivity ?? live.phase ?? "当前对话执行")
                  .font(.system(size: 12, weight: .medium))
                  .foregroundStyle(theme.ink.primary.color)
                Spacer()
              }
              if let events = live.events, !events.isEmpty {
                ForEach(events.suffix(6)) { ev in
                  HStack(spacing: 8) {
                    Circle()
                      .fill(
                        ev.status == "completed"
                          ? theme.semantic.delivered.color
                          : (ev.status == "failed"
                            ? theme.semantic.decision.color : theme.semantic.accent.color)
                      )
                      .frame(width: 5, height: 5)
                    Text(ev.displayTitle)
                      .font(.system(size: 11.5))
                      .foregroundStyle(theme.ink.primary.color)
                      .lineLimit(1)
                    Spacer()
                    Text(ev.statusLabel)
                      .font(.system(size: 10.5))
                      .foregroundStyle(theme.ink.tertiary.color)
                  }
                }
              }
            }
            .padding(12)
            .background(
              theme.surfaces.canvasRecessed.color,
              in: RoundedRectangle(cornerRadius: 10, style: .continuous)
            )
          }

          if filtered.isEmpty {
            Text("当前筛选下暂无任务记录")
              .font(.system(size: 12))
              .foregroundStyle(theme.ink.tertiary.color)
              .padding(.vertical, 16)
          } else {
            LazyVStack(alignment: .leading, spacing: 6) {
              ForEach(filtered) { item in
                let isSelected = resolvedSelectedId == item.id
                Button {
                  selectedItemId = item.id
                } label: {
                  VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 6) {
                      ForgeStatusDot(status: item.status, size: 6)
                      Text(item.title)
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(theme.ink.primary.color)
                        .lineLimit(1)
                      Spacer()
                      Text(item.dimensions.primaryStatusLabel)
                        .font(.system(size: 10.5))
                        .foregroundStyle(theme.ink.tertiary.color)
                    }
                    Text(item.blocker ?? item.stageSummary)
                      .font(.system(size: 11.5))
                      .foregroundStyle(
                        item.blocker != nil
                          ? theme.semantic.decision.color : theme.ink.secondary.color
                      )
                      .lineLimit(isSelected ? 4 : 2)
                      .frame(maxWidth: .infinity, alignment: .leading)

                    if isSelected {
                      HStack(spacing: 8) {
                        Text(item.taskRef)
                          .font(.system(size: 10.5, design: .monospaced))
                          .foregroundStyle(theme.ink.tertiary.color)
                        Spacer()
                        Button("在任务中查看") {
                          onClose()
                          ForgeWindowRouter.shared.openTaskItem(item.requirementId)
                        }
                        .buttonStyle(.forgeGhost)
                        Button("在对话中继续") {
                          onContinueInBot(item.id)
                        }
                        .buttonStyle(.forgeGhost)
                      }
                      .padding(.top, 2)
                    }
                  }
                  .padding(11)
                  .background(
                    isSelected ? theme.surfaces.canvasRecessed.color : theme.surfaces.card.color,
                    in: RoundedRectangle(cornerRadius: 10, style: .continuous)
                  )
                  .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                      .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
                  )
                  .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
              }
            }
          }
        }
        .padding(14)
      }
    }
    .background(theme.surfaces.canvasOpaque.color)
    .task(id: searchQuery) {
      let trimmed = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
      if trimmed.isEmpty {
        debouncedSearchQuery = ""
        return
      }
      try? await Task.sleep(for: .milliseconds(100))
      guard !Task.isCancelled else { return }
      debouncedSearchQuery = trimmed
    }
    .task {
      await onRefreshAutopilot()
    }
  }
}
