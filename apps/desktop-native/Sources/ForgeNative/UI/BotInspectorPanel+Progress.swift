import SwiftUI

@MainActor
final class BotInspectorUIState: ObservableObject {
  @Published var expandedEventOutputIds: Set<String> = []
  @Published var showAllKnowledgeItems = false
  @Published var promotingWorkflowDraft: WorkflowPromotionDraft? = nil
  @Published var showAllAutopilotItems = false
  @Published var progressDisplayMode: BotProgressDisplayMode = .timeline
}

/// Turn progress tab (timeline & execution tree) inside `BotInspectorPanel`.
extension BotInspectorPanel {
  @ViewBuilder
  var inspectorProgressBody: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 12) {
        HStack(spacing: 4) {
          ForEach(BotProgressDisplayMode.allCases) { mode in
            let active = uiState.progressDisplayMode == mode
            Button {
              uiState.progressDisplayMode = mode
            } label: {
              Text(mode.title)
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
        }
        Spacer()
        Button(L10n.t("botInspector.globalActivity")) {
          ForgeWindowRouter.shared.openActivityPanel()
        }
        .buttonStyle(.forgeGhost)
      }

      if uiState.progressDisplayMode == .tree {
        inspectorProgressTreeView
      } else {
        inspectorProgressTimelineView
      }
    }
  }

  @ViewBuilder
  func expandToggle(_ expanded: Binding<Bool>, count: Int) -> some View {
    HStack {
      Button {
        expanded.wrappedValue.toggle()
      } label: {
        HStack(spacing: 4) {
          Text(
            expanded.wrappedValue
              ? L10n.t("botInspectorCapabilities.showLess")
              : L10n.t("botInspectorCapabilities.showAll", "\(count)")
          )
          .font(.system(size: 11, weight: .medium))
          ForgeIcon(systemName: expanded.wrappedValue ? "chevron.up" : "chevron.down", size: 9.5)
        }.foregroundStyle(theme.semantic.accent.color)
      }.buttonStyle(.plain)
      Spacer()
    }
  }

  func loadInspectorData(for tab: BotInspectorTab) {
    switch tab {
    case .progress:
      Task { await model.refreshPlanningAutopilotStatuses() }
    case .attachments:
      break
    case .changes:
      resetDiffCaches()
      Task { await model.refreshAgentChanges(staged: showStagedChanges) }
    case .knowledge:
      loadInspectorKnowledgeData()
    case .capabilities:
      Task {
        await model.loadAgentCapabilities()
        await model.refreshExtensionCatalog()
      }
    }
  }

  var latestTurnActivityEvents: [AgentLiveActivityEvent] {
    if let liveEvents = model.liveActivity?.events, !liveEvents.isEmpty {
      return liveEvents
    }
    return messages.last(where: { $0.role == "assistant" && !($0.activityEvents ?? []).isEmpty })?
      .activityEvents ?? []
  }

  @ViewBuilder
  func activityEventRow(_ ev: AgentLiveActivityEvent, showDivider: Bool) -> some View {
    ForgeListRow(showDivider: showDivider, verticalPadding: 7) {
      VStack(alignment: .leading, spacing: 2) {
        HStack(alignment: .top, spacing: 8) {
          Circle()
            .fill(
              ev.status == "completed"
                ? theme.semantic.delivered.color
                : (ev.status == "failed"
                  ? theme.semantic.failed.color : theme.semantic.accent.color)
            )
            .frame(width: 6, height: 6)
            .padding(.top, 5)
          VStack(alignment: .leading, spacing: 2) {
            Text(ev.displayTitle)
              .font(.system(size: 11.5, weight: .medium))
              .foregroundStyle(theme.ink.primary.color)
            if let detail = ev.correlationLabel, !detail.isEmpty {
              Text(detail)
                .font(.system(size: 10.5, design: .monospaced))
                .foregroundStyle(theme.ink.tertiary.color)
                .lineLimit(1)
                .truncationMode(.middle)
            }
          }
          Spacer()
          VStack(alignment: .trailing, spacing: 2) {
            Text(ev.statusLabel)
              .font(.system(size: 10.5))
              .foregroundStyle(
                ev.status == "failed" ? theme.semantic.failed.color : theme.ink.secondary.color)
            if let duration = ev.durationLabel {
              Text(duration)
                .font(.system(size: 10, design: .monospaced))
                .foregroundStyle(theme.ink.tertiary.color)
            }
          }
        }
        if let rawOutput = ev.output?.trimmingCharacters(in: .whitespacesAndNewlines),
          !rawOutput.isEmpty
        {
          let outputExpanded = uiState.expandedEventOutputIds.contains(ev.id)
          VStack(alignment: .leading, spacing: 4) {
            Button(
              outputExpanded
                ? L10n.t("botInspector.processHideLogs")
                : L10n.t("botInspector.processViewLogs")
            ) {
              if outputExpanded {
                uiState.expandedEventOutputIds.remove(ev.id)
              } else {
                uiState.expandedEventOutputIds.insert(ev.id)
              }
            }
            .buttonStyle(.forgeGhost)
            if outputExpanded {
              ForgeScrollView {
                Text(rawOutput)
                  .font(.system(size: 10, design: .monospaced))
                  .foregroundStyle(theme.ink.secondary.color)
                  .textSelection(.enabled)
                  .frame(maxWidth: .infinity, alignment: .leading)
              }
              .frame(maxHeight: 140)
              .padding(8)
              .background(
                theme.surfaces.canvasRecessed.color,
                in: RoundedRectangle(cornerRadius: 6, style: .continuous)
              )
            }
          }
          .padding(.leading, 14)
          .padding(.top, 2)
        }
        if let processId = ev.runtimeProcessId {
          BotInspectorProcessControlRow(
            processId: processId,
            repoId: model.selectedProjectId,
            status: ev.status
          )
          .padding(.leading, 14)
        }
      }
    }
  }

  @ViewBuilder
  var inspectorProgressTimelineView: some View {
    let turnEvents = model.liveActivity == nil ? latestTurnActivityEvents : []
    ComputerUseLivePreviewCard(
      events: model.liveActivity?.events ?? turnEvents,
      onStopAndTakeOver: model.isActiveThreadBusy ? { Task { await model.cancel() } } : nil
    )
    if let live = model.liveActivity {
      ForgeSectionHeader(
        L10n.t("activityCorner.currentChatExecution"),
        count: live.events?.count ?? live.toolActivityCount)
      VStack(alignment: .leading, spacing: 8) {
        HStack(spacing: 6) {
          if model.isActiveThreadBusy {
            ProgressView().controlSize(.small)
          } else {
            ForgeStatusDot(status: .delivered)
          }
          Text(live.lastActivity ?? live.phase ?? L10n.t("menubar.status.running"))
            .font(.system(size: 12, weight: .medium))
            .foregroundStyle(theme.ink.primary.color)
        }
        if let events = live.events, !events.isEmpty {
          let recent = Array(events.suffix(12))
          ForgeListContainer {
            ForEach(Array(recent.enumerated()), id: \.element.id) { idx, ev in
              activityEventRow(ev, showDivider: idx < recent.count - 1)
            }
          }
        }
      }
    }

    if !activeAutopilotItems.isEmpty {
      ForgeSectionHeader(L10n.t("botInspector.linkedWorkItems"), count: activeAutopilotItems.count)
      ForgeListContainer {
        ForEach(Array(activeAutopilotItems.enumerated()), id: \.element.id) { idx, item in
          ForgeListRow(showDivider: idx < activeAutopilotItems.count - 1, verticalPadding: 7) {
            HStack(alignment: .top, spacing: 8) {
              ForgeStatusDot(status: item.status)
                .padding(.top, 4)
              VStack(alignment: .leading, spacing: 2) {
                Text(item.title)
                  .font(.system(size: 12, weight: .medium))
                  .foregroundStyle(theme.ink.primary.color)
                Text(item.blocker ?? item.stageSummary)
                  .font(.system(size: 11))
                  .foregroundStyle(
                    item.blocker != nil ? theme.semantic.decision.color : theme.ink.secondary.color
                  )
                  .lineLimit(2)
              }
              Spacer()
              ForgeStatusPill(status: item.status)
            }
          }
        }
      }
    }

    if model.liveActivity == nil && !turnEvents.isEmpty {
      let recentEvents = Array(turnEvents.suffix(12))
      ForgeSectionHeader(L10n.t("botInspector.previousRunLog"), count: turnEvents.count)
      ForgeListContainer {
        ForEach(Array(recentEvents.enumerated()), id: \.element.id) { idx, ev in
          activityEventRow(ev, showDivider: idx < recentEvents.count - 1)
        }
      }
    }

    if model.liveActivity == nil && turnEvents.isEmpty && activeAutopilotItems.isEmpty {
      ForgeInlineEmptyNotice(L10n.t("botInspector.noActiveChatActivity")) {
        Button(L10n.t("common.refresh")) { Task { await model.refreshPlanningAutopilotStatuses() } }
          .buttonStyle(.forgeGhost)
      }
    }
  }

  @ViewBuilder
  var inspectorProgressTreeView: some View {
    let liveEvents = latestTurnActivityEvents
    if liveEvents.isEmpty && activeAutopilotItems.isEmpty {
      ForgeInlineEmptyNotice(L10n.t("botInspector.noExecutionTreeNodes"))
    } else {
      VStack(spacing: 8) {
        progressTreeNode(
          title: model.thread?.sidebarDisplayTitle ?? L10n.t("botInspector.currentSession"),
          subtitle: model.isActiveThreadBusy
            ? L10n.t("botInspector.runningLive") : L10n.t("plugin.service.ready"),
          tone: model.isActiveThreadBusy ? .caution : .accent
        )
        if !liveEvents.isEmpty {
          Rectangle()
            .fill(theme.strokes.hairline.color)
            .frame(width: 1, height: 10)
          VStack(spacing: 6) {
            ForEach(liveEvents.suffix(6)) { ev in
              progressTreeNode(
                title: ev.displayTitle,
                subtitle: [ev.statusLabel, ev.durationLabel].compactMap { $0 }.joined(
                  separator: " · "),
                tone: ev.status == "failed"
                  ? .critical : (ev.status == "completed" ? .positive : .neutral)
              )
            }
          }
        }
        if !activeAutopilotItems.isEmpty {
          Rectangle().fill(theme.strokes.hairline.color).frame(width: 1, height: 10)
          let visibleAutopilot =
            uiState.showAllAutopilotItems
            ? activeAutopilotItems : Array(activeAutopilotItems.prefix(4))
          ForEach(visibleAutopilot) { item in
            progressTreeNode(
              title: item.title, subtitle: item.blocker ?? item.stageSummary,
              tone: item.blocker != nil ? .caution : .positive)
          }
          if activeAutopilotItems.count > 4 {
            expandToggle($uiState.showAllAutopilotItems, count: activeAutopilotItems.count)
          }
        }
      }
      .padding(10)
      .background(
        theme.surfaces.canvasOpaque.color,
        in: RoundedRectangle(cornerRadius: 8, style: .continuous)
      )
    }
  }

  func progressTreeNode(title: String, subtitle: String, tone: ForgeNeutralTone)
    -> some View
  {
    VStack(alignment: .leading, spacing: 2) {
      HStack(spacing: 6) {
        Text(title)
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(theme.ink.primary.color)
          .lineLimit(1)
        Spacer()
        ForgeMetaBadge(text: subtitle, tone: tone)
      }
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 7)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(
      theme.surfaces.canvasRecessed.color,
      in: RoundedRectangle(cornerRadius: 6, style: .continuous)
    )
  }
}
