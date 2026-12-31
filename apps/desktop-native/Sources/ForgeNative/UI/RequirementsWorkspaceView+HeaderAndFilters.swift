import SwiftUI

extension RequirementsWorkspaceView {
  static func resolveHeaderCount(
    scope: TaskScope,
    statusFilter: TaskWorkspaceFilter,
    priorityFilter: String = "all",
    funnelFilter: RequirementFunnelFilter = .all,
    journeyTagFilter: String = "all",
    searchQuery: String,
    currentItemsCount: Int,
    globalTotalCount: Int,
    globalStatusCounts: [String: Int]
  ) -> Int {
    if scope == .allTasks
      && priorityFilter == "all"
      && funnelFilter == .all
      && journeyTagFilter == "all"
      && searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    {
      if statusFilter == .all {
        return max(currentItemsCount, globalTotalCount)
      }
      return globalStatusCounts[statusFilter.rawValue] ?? currentItemsCount
    }
    return currentItemsCount
  }

  static func shouldShowGlobalPagination(scope: TaskScope, hasMore: Bool) -> Bool {
    guard hasMore else { return false }
    if case .project = scope { return false }
    return true
  }

  func scopePickerMenu(
    scope: Binding<TaskScope>,
    onSelectProjectScope:
      @escaping (_ projectId: String, _ repoId: String?, _ label: String) -> Void,
    onRefreshScope: @escaping () -> Void
  ) -> some View {
    ForgeFlatMenuTrigger(
      systemName: "folder",
      helpText: L10n.t("requirements.filter.switchScope"),
      title: scopeLabel(for: scope.wrappedValue)
    ) {
      Button {
        scope.wrappedValue = .allTasks
        onRefreshScope()
      } label: {
        Text(
          scope.wrappedValue == .allTasks
            ? L10n.t("requirements.filter.allTasksChecked") : L10n.t("activityCorner.allTasks"))
      }
      Button {
        scope.wrappedValue = .standalone
        onRefreshScope()
      } label: {
        Text(
          scope.wrappedValue == .standalone
            ? L10n.t("requirements.filter.standaloneTasksChecked")
            : L10n.t("requirements.action.standaloneTask"))
      }
      if !projectOptions.isEmpty {
        Divider()
        ForEach(projectOptions) { option in
          let isSelected: Bool = {
            if case .project(let pid, _, _) = scope.wrappedValue { return pid == option.id }
            return false
          }()
          Button {
            onSelectProjectScope(option.id, option.repoId, option.label)
          } label: {
            Text(isSelected ? "✓ \(option.label)" : option.label)
          }
        }
      }
    }
  }

  private func priorityFilterLabel(_ key: String) -> String {
    switch key {
    case "urgent": return L10n.t("projectAutopilot.priorityUrgent")
    case "high": return L10n.t("projectAutopilot.priorityHigh")
    default: return L10n.t("projectAutopilot.priorityAll")
    }
  }

  func filterRow(
    counts: [TaskWorkspaceFilter: Int],
    funnelCounts: [RequirementFunnelFilter: Int] = [:],
    availableJourneyTags: [String] = [],
    scope: TaskScope,
    debouncedSearchQuery: String,
    statusFilter: Binding<TaskWorkspaceFilter>,
    priorityFilter: Binding<String> = .constant("all"),
    funnelFilter: Binding<RequirementFunnelFilter> = .constant(.all),
    journeyTagFilter: Binding<String> = .constant("all")
  ) -> some View {
    let useGlobalCounts =
      scope == .allTasks && debouncedSearchQuery.isEmpty && priorityFilter.wrappedValue == "all"
      && funnelFilter.wrappedValue == .all && journeyTagFilter.wrappedValue == "all"
    return HStack(spacing: 10) {
      ForgeInlineTabBar(
        options: TaskWorkspaceFilter.allCases,
        selection: statusFilter,
        title: { filter in
          switch filter {
          case .needsMe, .running, .ended:
            let count =
              useGlobalCounts
              ? (globalActivityStore.statusCounts[filter.rawValue] ?? counts[filter] ?? 0)
              : (counts[filter] ?? 0)
            return count > 0 ? "\(filter.title) \(count)" : filter.title
          default:
            return filter.title
          }
        }
      )
      Spacer(minLength: 8)
      ForgeFlatMenuTrigger(
        systemName: "tray",
        helpText: L10n.t("requirements.filter.funnelHelp"),
        title: {
          let active = funnelFilter.wrappedValue
          if active == .all { return L10n.t("requirements.filter.funnel") }
          let c = funnelCounts[active] ?? 0
          return c > 0 ? "\(active.title) \(c)" : active.title
        }()
      ) {
        ForEach(RequirementFunnelFilter.allCases) { option in
          Button {
            funnelFilter.wrappedValue = option
          } label: {
            let c = funnelCounts[option] ?? 0
            let label = option == .all ? option.title : "\(option.title) (\(c))"
            Text(funnelFilter.wrappedValue == option ? "✓ \(label)" : label)
          }
        }
      }
      if !availableJourneyTags.isEmpty {
        ForgeFlatMenuTrigger(
          systemName: "tag",
          helpText: L10n.t("requirements.filter.journeyHelp"),
          title: journeyTagFilter.wrappedValue == "all"
            ? L10n.t("requirements.filter.journey") : journeyTagFilter.wrappedValue
        ) {
          Button {
            journeyTagFilter.wrappedValue = "all"
          } label: {
            let allLabel = L10n.t("requirements.filter.allJourneys")
            Text(journeyTagFilter.wrappedValue == "all" ? "✓ \(allLabel)" : allLabel)
          }
          Divider()
          ForEach(availableJourneyTags, id: \.self) { tag in
            Button {
              journeyTagFilter.wrappedValue = tag
            } label: {
              Text(journeyTagFilter.wrappedValue == tag ? "✓ \(tag)" : tag)
            }
          }
        }
      }
      ForgeFlatMenuTrigger(
        systemName: "flag",
        helpText: L10n.t("createRequirement.priorityLabel"),
        title: priorityFilterLabel(priorityFilter.wrappedValue)
      ) {
        ForEach(["all", "high", "urgent"], id: \.self) { option in
          Button {
            priorityFilter.wrappedValue = option
          } label: {
            let label = priorityFilterLabel(option)
            Text(priorityFilter.wrappedValue == option ? "✓ \(label)" : label)
          }
        }
      }
      ForgeFlatMenuTrigger(
        systemName: "square.grid.2x2",
        helpText: L10n.t("requirements.filter.switchViewMode"),
        title: viewMode.title
      ) {
        ForEach(RequirementViewMode.allCases) { mode in
          Button {
            viewModeRaw = mode.rawValue
          } label: {
            Text(viewMode == mode ? "✓ \(mode.title)" : mode.title)
          }
        }
      }
    }
  }

  @ViewBuilder
  func emptyStateView(
    hasAnyInScope: Bool,
    scope: TaskScope,
    statusFilter: Binding<TaskWorkspaceFilter>,
    priorityFilter: Binding<String> = .constant("all"),
    funnelFilter: Binding<RequirementFunnelFilter> = .constant(.all),
    journeyTagFilter: Binding<String> = .constant("all"),
    searchQuery: Binding<String>,
    createSheetShown: Binding<Bool>,
    onRefreshScope: @escaping () -> Void
  ) -> some View {
    if activeErrorMessage != nil && !hasAnyInScope {
      ForgeTruthfulEmptyStateView(
        icon: .alertTriangle,
        title: L10n.t("requirements.filter.loadListFailed"),
        message: L10n.t("requirements.filter.retryConnectionHint"),
        primaryActionTitle: L10n.t("task.action.retry"),
        primaryAction: { onRefreshScope() }
      )
    } else if hasAnyInScope
      && (statusFilter.wrappedValue != .all
        || priorityFilter.wrappedValue != "all"
        || funnelFilter.wrappedValue != .all
        || journeyTagFilter.wrappedValue != "all"
        || !searchQuery.wrappedValue.isEmpty)
    {
      ForgeTruthfulEmptyStateView(
        icon: .search,
        title: L10n.t("requirements.filter.noMatchingTasks"),
        message: L10n.t("requirements.filter.clearOrChangeKeywords"),
        primaryActionTitle: L10n.t("requirements.filter.clearFilters"),
        primaryAction: {
          statusFilter.wrappedValue = .all
          priorityFilter.wrappedValue = "all"
          funnelFilter.wrappedValue = .all
          journeyTagFilter.wrappedValue = "all"
          searchQuery.wrappedValue = ""
        }
      )
    } else {
      ForgeTruthfulEmptyStateView(
        icon: .layers,
        title: scope == .standalone
          ? L10n.t("requirements.filter.noStandaloneTasks") : L10n.t("requirements.filter.noTasks"),
        message: L10n.t("requirements.filter.standaloneGoalHint"),
        primaryActionTitle: L10n.t("createRequirement.sheetTitle"),
        primaryAction: { createSheetShown.wrappedValue = true }
      )
    }
  }

  func fullSizeTaskCanvas(
    snapshot: TaskWorkspaceSnapshot,
    canvasFocusRequirementId: Binding<String?>
  ) -> some View {
    let sourceRecords: [ForgeRecord] = {
      var byId: [String: ForgeRecord] = [:]
      for item in snapshot.currentItems {
        byId[item.record.recordId] = item.record
      }
      for rec in model.globalActivityRecords where rec.kind == .plan {
        byId[rec.recordId] = rec
      }
      for rec in model.records where rec.kind == .plan {
        byId[rec.recordId] = rec
      }
      if let focusId = canvasFocusRequirementId.wrappedValue, byId[focusId] == nil {
        for rec in model.globalActivityRecords where rec.recordId == focusId {
          byId[rec.recordId] = rec
        }
        for rec in model.records where rec.recordId == focusId {
          byId[rec.recordId] = rec
        }
      }
      return Array(byId.values)
    }()
    let activityByReq: [String: DetaillessActivityItem] = {
      var map: [String: DetaillessActivityItem] = [:]
      for item in model.globalActivityItems { map[item.requirementId] = item }
      for item in model.cachedScopedActivityItems { map[item.requirementId] = item }
      for item in snapshot.currentItems {
        if let act = item.activity { map[item.id] = act }
      }
      return map
    }()
    return RequirementSpatialCanvasView(
      records: sourceRecords,
      activityByRequirementId: activityByReq,
      focusRequirementId: canvasFocusRequirementId.wrappedValue,
      onClearFocus: { canvasFocusRequirementId.wrappedValue = nil },
      statusResolver: statusFromRecord,
      onInspect: { picked in
        selectedTaskId = picked.id
        viewModeRaw = RequirementViewMode.tree.rawValue
      },
      onOpenActivity: { activityId in
        ForgeWindowRouter.shared.openActivityPanel(itemId: activityId)
      },
      onContinueInBot: { picked in
        summonBotForRequirement(picked)
      }
    )
  }

  func taskTreeCanvasSheet(
    for focusItem: RequirementDisplayItem,
    canvasFocusItem: Binding<RequirementDisplayItem?>
  ) -> some View {
    let sourceRecords: [ForgeRecord] = {
      var byId: [String: ForgeRecord] = [:]
      for rec in model.globalActivityRecords { byId[rec.recordId] = rec }
      for rec in model.records { byId[rec.recordId] = rec }
      if byId[focusItem.record.recordId] == nil {
        byId[focusItem.record.recordId] = focusItem.record
      }
      return Array(byId.values)
    }()
    let activityByReq: [String: DetaillessActivityItem] = {
      var map: [String: DetaillessActivityItem] = [:]
      for item in model.globalActivityItems { map[item.requirementId] = item }
      for item in model.cachedScopedActivityItems { map[item.requirementId] = item }
      if let act = focusItem.activity { map[focusItem.id] = act }
      return map
    }()
    return VStack(spacing: 0) {
      HStack(spacing: 10) {
        ForgeIcon(systemName: "point.3.connected.trianglepath.dotted", size: 14)
          .foregroundStyle(theme.semantic.accent.color)
        Text(focusItem.record.title)
          .font(.system(size: 14, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)
          .lineLimit(1)
        ForgeMetaBadge(text: L10n.t("requirements.filter.taskDependencyTree"), tone: .neutral)
        Spacer()
        Button(L10n.t("botComposerRouting.close")) {
          canvasFocusItem.wrappedValue = nil
        }
        .buttonStyle(.forgeSecondary(size: .sm))
        .keyboardShortcut(.cancelAction)
      }
      .padding(.horizontal, 18)
      .padding(.vertical, 12)

      Divider().opacity(0.4)

      RequirementSpatialCanvasView(
        records: sourceRecords,
        activityByRequirementId: activityByReq,
        focusRequirementId: focusItem.id,
        statusResolver: statusFromRecord,
        onInspect: { picked in
          selectedTaskId = picked.id
          canvasFocusItem.wrappedValue = nil
        },
        onOpenActivity: { activityId in
          canvasFocusItem.wrappedValue = nil
          ForgeWindowRouter.shared.openActivityPanel(itemId: activityId)
        },
        onContinueInBot: { picked in
          canvasFocusItem.wrappedValue = nil
          summonBotForRequirement(picked)
        }
      )
      .frame(maxWidth: .infinity, maxHeight: .infinity)
      .padding(14)
    }
    .frame(minWidth: 760, minHeight: 540)
    .background(theme.surfaces.canvasOpaque.color)
  }

  func summonBotForRequirement(_ picked: RequirementDisplayItem) {
    let prompt = L10n.t(
      "requirements.action.continueTask", "\(picked.record.title)",
      "\(picked.activity?.taskRef ?? picked.record.recordId)")
    let repoKey: String? = {
      if let pid = picked.activity?.projectId,
        let matched = projectOptions.first(where: { $0.id == pid })?.repoId,
        !matched.isEmpty
      {
        return matched
      }
      return model.repoId
    }()
    let originBotId: String? = {
      guard let repoKey, !repoKey.isEmpty else { return nil }
      return model.threads
        .filter { $0.botId != nil && $0.repoId == repoKey }
        .sorted { $0.updatedAt > $1.updatedAt }
        .first?
        .botId
    }()
    if let onSummonBot,
      let originBotId,
      originBotId != model.selectedBotId,
      let originBot = model.bots.first(where: { $0.id == originBotId })
    {
      onSummonBot(
        ForgeBotSummonRequest(
          prompt: prompt,
          contextTitle: L10n.t("requirements.handoff.contextTag", originBot.name),
          preferredBotId: originBot.id,
          assistantPrompt: L10n.t(
            "requirements.handoff.assistantPrompt",
            originBot.name, model.activeBot.name, originBot.name)
        )
      )
    } else {
      onContinueInBot(prompt)
    }
  }

  var availableAutopilotModelNames: [String] {
    var seen = Set<String>()
    var ordered: [String] = []
    for profile in model.localApiSettings?.profiles ?? [] {
      for candidate in [profile.model] + profile.availableModels {
        let trimmed = candidate.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty, seen.insert(trimmed).inserted {
          ordered.append(trimmed)
        }
      }
    }
    return ordered
  }
}
