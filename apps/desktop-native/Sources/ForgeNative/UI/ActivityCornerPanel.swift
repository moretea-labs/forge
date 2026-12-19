import ForgeBrowserHost
import SwiftUI

enum ActivityRightRailTab: String, CaseIterable, Identifiable {
  case activity, artifacts
  var id: String { rawValue }
  var title: String { L10n.t("artifacts.tab.\(rawValue)") }
}

enum ActivityFilterTab: String, CaseIterable, Identifiable {
  case all, running, needsMe, ended
  var id: String { rawValue }
  var title: String { L10n.t("enum.activityFilterTab.\(rawValue)") }
}

/// Compact floating task list shown on hovering the global top-right Activity icon.
struct ActivityHoverTaskPopover: View {
  let items: [DetaillessActivityItem]
  var isBusy: Bool = false
  var liveActivityTitle: String? = nil
  let onSelectItem: (DetaillessActivityItem) -> Void
  let onOpenPanel: () -> Void
  @Environment(\.forgeTheme) private var theme

  private var activeCount: Int {
    items.count + (isBusy ? 1 : 0)
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 6) {
        Text(L10n.t("activity.executingTitle"))
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
        if activeCount > 0 {
          Text("\(activeCount)")
            .font(.system(size: 10.5, weight: .medium, design: .monospaced))
            .foregroundStyle(theme.ink.tertiary.color)
        }
        Spacer()
        Button(L10n.t("activityCorner.allPanels")) {
          onOpenPanel()
        }
        .buttonStyle(.forgeGhost)
      }
      .padding(.horizontal, 12)
      .padding(.vertical, 9)

      Rectangle()
        .fill(theme.strokes.hairline.color)
        .frame(height: 0.5)

      if !isBusy && items.isEmpty {
        ForgeCard(style: .inset, horizontalPadding: 10, verticalPadding: 9) {
          HStack(spacing: 7) {
            ForgeIcon(systemName: "checkmark.circle", size: 11.5)
              .foregroundStyle(theme.ink.tertiary.color)
            Text(L10n.t("activity.emptyRunning"))
              .font(.system(size: 11.5))
              .foregroundStyle(theme.ink.secondary.color)
          }
        }
        .padding(10)
      } else {
        ForgeScrollView {
          LazyVStack(alignment: .leading, spacing: 2) {
            if isBusy {
              Button {
                onOpenPanel()
              } label: {
                HStack(alignment: .center, spacing: 8) {
                  ProgressView().controlSize(.mini)
                  Text(liveActivityTitle ?? L10n.t("activity.currentChatRunning"))
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(theme.ink.primary.color)
                    .lineLimit(1)
                  Spacer(minLength: 4)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .forgeHoverFill(cornerRadius: 7)
                .contentShape(Rectangle())
              }
              .buttonStyle(.plain)
            }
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
  let conversationActivities: [BotLiveFeedbackProjection.ConversationActivityEntry]
  let artifacts: [ForgeCollectedArtifact]
  let liveActivity: AgentLiveActivity?
  let isBusy: Bool
  @Binding var selectedItemId: String?
  let onRefreshAutopilot: () async -> Void
  let onClose: () -> Void
  var onReturnToMessage: (() -> Void)? = nil
  var onLocateMessage: ((String) -> Void)? = nil
  var onFollowUpActivity: ((String) -> Void)? = nil
  let onContinueInBot: (String) -> Void

  init(
    globalActivityStore: GlobalActivityStore,
    automationStore: AutomationWorkspaceStore,
    scopedActivityItems: [DetaillessActivityItem],
    globalActivityItems: [DetaillessActivityItem],
    conversationActivities: [BotLiveFeedbackProjection.ConversationActivityEntry] = [],
    artifacts: [ForgeCollectedArtifact] = [],
    liveActivity: AgentLiveActivity?,
    isBusy: Bool,
    selectedItemId: Binding<String?>,
    onRefreshAutopilot: @escaping () async -> Void,
    onClose: @escaping () -> Void,
    onReturnToMessage: (() -> Void)? = nil,
    onLocateMessage: ((String) -> Void)? = nil,
    onFollowUpActivity: ((String) -> Void)? = nil,
    onContinueInBot: @escaping (String) -> Void
  ) {
    self._globalActivityStore = ObservedObject(wrappedValue: globalActivityStore)
    self._automationStore = ObservedObject(wrappedValue: automationStore)
    self.scopedActivityItems = scopedActivityItems
    self.globalActivityItems = globalActivityItems
    self.conversationActivities = conversationActivities
    self.artifacts = artifacts
    self.liveActivity = liveActivity
    self.isBusy = isBusy
    self._selectedItemId = selectedItemId
    self.onRefreshAutopilot = onRefreshAutopilot
    self.onClose = onClose
    self.onReturnToMessage = onReturnToMessage
    self.onLocateMessage = onLocateMessage
    self.onFollowUpActivity = onFollowUpActivity
    self.onContinueInBot = onContinueInBot
  }

  @State private var panelTab: ActivityRightRailTab = .activity
  @State private var filter: ActivityFilterTab = .all
  @State private var searchQuery = ""
  @State private var debouncedSearchQuery = ""
  @Environment(\.forgeTheme) private var theme

  private var filteredConversationActivities: [BotLiveFeedbackProjection.ConversationActivityEntry] {
    let byTab: [BotLiveFeedbackProjection.ConversationActivityEntry] = {
      switch filter {
      case .all: return conversationActivities
      case .running: return conversationActivities.filter { $0.state == .running }
      case .needsMe: return conversationActivities.filter { $0.state == .needsReview }
      case .ended: return conversationActivities.filter { $0.state == .completed }
      }
    }()
    let q = debouncedSearchQuery
    guard !q.isEmpty else { return byTab }
    return byTab.filter {
      $0.title.localizedCaseInsensitiveContains(q) || $0.summary.localizedCaseInsensitiveContains(q)
    }
  }

  private var allItems: [DetaillessActivityItem] {
    let scoped = scopedActivityItems
    let global = globalActivityItems
    if global.isEmpty { return scoped }
    if scoped.isEmpty { return global }
    let scopedIds = Set(scoped.map(\.id))
    let globalExtra = global.filter { !scopedIds.contains($0.id) }
    return globalExtra.isEmpty ? scoped : scoped + globalExtra
  }

  private func isExecuting(_ item: DetaillessActivityItem) -> Bool {
    item.actuallyRunning || item.status == .running || item.status == .queued
  }

  private func filteredItems(from all: [DetaillessActivityItem]) -> [DetaillessActivityItem] {
    let base: [DetaillessActivityItem] = {
      switch filter {
      case .all: return all
      case .running: return all.filter { isExecuting($0) }
      case .needsMe: return all.filter { TaskWorkspaceFilter.needsMe.matches($0.dimensions) }
      case .ended: return all.filter { TaskWorkspaceFilter.ended.matches($0.dimensions) }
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
    let visibleConversationActivities = filteredConversationActivities
    let resolvedSelectedId: String? = {
      if let selectedItemId, all.contains(where: { $0.id == selectedItemId }) {
        return selectedItemId
      }
      return filtered.first?.id
    }()
    VStack(spacing: 0) {
      HStack(spacing: 6) {
        HStack(spacing: 2) {
          ForEach(ActivityRightRailTab.allCases) { tab in
            let active = panelTab == tab
            Button { panelTab = tab } label: {
              HStack(spacing: 4) {
                Text(tab.title)
                  .font(.system(size: 12, weight: active ? .semibold : .regular))
                  .lineLimit(1)
                if tab == .artifacts && !artifacts.isEmpty {
                  Text("\(artifacts.count)")
                    .font(.system(size: 10, weight: .medium, design: .monospaced))
                    .foregroundStyle(active ? theme.semantic.accent.color : theme.ink.tertiary.color)
                }
              }
              .fixedSize(horizontal: true, vertical: false)
              .foregroundStyle(active ? theme.ink.primary.color : theme.ink.tertiary.color)
              .padding(.horizontal, 8)
              .padding(.vertical, 4)
              .background(
                active ? theme.surfaces.card.color : Color.clear,
                in: RoundedRectangle(cornerRadius: 6, style: .continuous)
              )
            }
            .buttonStyle(.plain)
          }
        }
        .padding(2)
        .background(theme.surfaces.canvasRecessed.color, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        Spacer(minLength: 4)
        if panelTab == .activity {
          if let onReturnToMessage {
            Button(L10n.t("activityCorner.backToOriginalMessage")) { onReturnToMessage() }
              .buttonStyle(.forgeGhost)
              .fixedSize(horizontal: true, vertical: false)
          }
          Button(L10n.t("activityCorner.allTasks")) {
            onClose()
            ForgeWindowRouter.shared.navigate(to: DetaillessDestination.requirements)
          }
          .buttonStyle(.forgeGhost)
          .fixedSize(horizontal: true, vertical: false)
        }
        ForgeFlatIconButton(systemName: "sidebar.right", helpText: L10n.t("activityCorner.switchToInspector")) {
          ForgeWindowRouter.shared.send(.toggleInspector)
        }
        ForgeFlatIconButton(systemName: "globe", helpText: L10n.t("activityCorner.switchToBrowser")) {
          ForgeWindowRouter.shared.send(.toggleBrowserSplit)
        }
        ForgeFlatIconButton(systemName: "xmark", helpText: L10n.t("activityCorner.closePanel")) { onClose() }
      }
      .padding(.horizontal, 14)
      .frame(height: 44)

      Rectangle().fill(theme.strokes.hairline.color).frame(height: 0.5)

      if panelTab == .artifacts {
        BotArtifactsPanelContent(
          artifacts: artifacts,
          searchQuery: debouncedSearchQuery,
          onOpenWorkspace: { ForgeWindowRouter.shared.send(.openDocumentWorkspace($0)) },
          onOpenBrowserURL: { ForgeWindowRouter.shared.openBrowserPane(ForgeBrowserPaneRequest(action: .open, url: $0)) },
          onLocateMessage: { onLocateMessage?($0) },
          onFollowUpPrompt: { prompt in
            if let onFollowUpActivity { onFollowUpActivity(prompt) } else { onContinueInBot(prompt) }
          }
        )
      } else {
      VStack(alignment: .leading, spacing: 10) {
        ForgeSearchField(placeholder: L10n.t("activityCorner.filterPlaceholder"), text: $searchQuery)
        ScrollView(.horizontal, showsIndicators: false) {
          HStack(spacing: 4) {
            ForEach(ActivityFilterTab.allCases, id: \.self) { tab in
              let active = filter == tab
              Button { filter = tab } label: {
                Text(tab.title).font(.system(size: 11.5, weight: active ? .medium : .regular))
                  .foregroundStyle(active ? theme.ink.primary.color : theme.ink.tertiary.color)
                  .lineLimit(1).fixedSize(horizontal: true, vertical: false)
                  .padding(.horizontal, 8).padding(.vertical, 4)
                  .background(active ? theme.surfaces.canvasRecessed.color : .clear, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
                  .contentShape(Rectangle())
              }.buttonStyle(.plain)
            }
          }
        }
      }
      .padding(.horizontal, 14)
      .padding(.vertical, 10)

      Rectangle().fill(theme.strokes.hairline.color).frame(height: 0.5)

      ForgeScrollView {
        LazyVStack(alignment: .leading, spacing: 12) {
          if !visibleConversationActivities.isEmpty {
            LazyVStack(alignment: .leading, spacing: 6) {
              Text(L10n.t("activityCorner.currentChatSection"))
                .font(.system(size: 11, weight: .semibold))
                .foregroundStyle(theme.ink.tertiary.color)
                .padding(.horizontal, 2)
              ForEach(visibleConversationActivities) { entry in
                ConversationActivityCardView(
                  entry: entry,
                  onLocateMessage: { onLocateMessage?($0) },
                  onFollowUp: { prompt in
                    if let onFollowUpActivity { onFollowUpActivity(prompt) } else { onContinueInBot(prompt) }
                  }
                )
              }
            }
          }

          if !filtered.isEmpty && !visibleConversationActivities.isEmpty {
            Text(L10n.t("activityCorner.projectTasksSection"))
              .font(.system(size: 11, weight: .semibold))
              .foregroundStyle(theme.ink.tertiary.color)
              .padding(.horizontal, 2)
              .padding(.top, 2)
          }

          if filtered.isEmpty && visibleConversationActivities.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
              Text(filter == .running ? L10n.t("activity.emptyRunningFilter") : L10n.t("activityCorner.noFilteredTasks"))
                .font(.system(size: 12))
                .foregroundStyle(theme.ink.tertiary.color)
              if filter == .running && !all.isEmpty {
                Button(L10n.t("activity.viewAllTasks")) {
                  filter = .all
                }
                .buttonStyle(.forgeGhost)
              }
            }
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
                      let metaParts: [String] = [
                        item.projectName ?? (item.isStandalone ? L10n.t("requirements.action.standaloneTask") : nil),
                        TaskRelativeTimeFormatter.relativeLabel(for: item.updatedAt),
                      ].compactMap { $0 }.filter { !$0.isEmpty }
                      let footerMeta = metaParts.isEmpty
                        ? item.dimensions.detailSummaryLabel
                        : metaParts.joined(separator: " · ")
                      HStack(spacing: 8) {
                        Text(footerMeta)
                          .font(.system(size: 10.5))
                          .foregroundStyle(theme.ink.tertiary.color)
                          .lineLimit(1)
                          .frame(maxWidth: .infinity, alignment: .leading)
                        Button(L10n.t("activityCorner.viewInTasks")) {
                          onClose()
                          ForgeWindowRouter.shared.openTaskItem(item.requirementId)
                        }
                        .buttonStyle(.forgeGhost)
                        .fixedSize(horizontal: true, vertical: false)
                        Button(L10n.t("activityCorner.continueInChat")) {
                          onContinueInBot(item.id)
                        }
                        .buttonStyle(.forgeGhost)
                        .fixedSize(horizontal: true, vertical: false)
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
    .onAppear {
      if let selectedItemId,
        let matched = allItems.first(where: { $0.id == selectedItemId }),
        !isExecuting(matched)
      {
        filter = .all
      }
    }
    .onChange(of: selectedItemId) { nextId in
      if let nextId,
        let matched = allItems.first(where: { $0.id == nextId }),
        !isExecuting(matched)
      {
        filter = .all
      }
    }
    .task {
      await onRefreshAutopilot()
    }
  }
}
