import AppKit
import ForgeExtensionHost
import SwiftUI

/// On-demand right-side Inspector for `BotWorkspaceView`:
/// surfaces turn progress (timeline & execution tree), attachments, workspace diff, memory, and capabilities.
struct BotInspectorPanel: View {
  let model: NativeWorkspace
  @ObservedObject private var knowledgeStore: KnowledgeWorkspaceStore
  @ObservedObject private var gitContextStore: GitContextStore
  @ObservedObject private var executionRegistry: ExecutionSessionRegistry
  @ObservedObject var extensionHost: ForgeExtensionHostCoordinator
  @Binding var inspectorVisible: Bool
  @Binding var inspectorTab: BotInspectorTab
  let messages: [ChatMessage]
  let activeAutopilotItems: [DetaillessActivityItem]
  let onChooseImages: () -> Void
  let onChooseContextFiles: () -> Void

  init(
    model: NativeWorkspace,
    extensionHost: ForgeExtensionHostCoordinator,
    inspectorVisible: Binding<Bool>,
    inspectorTab: Binding<BotInspectorTab>,
    messages: [ChatMessage],
    activeAutopilotItems: [DetaillessActivityItem],
    onChooseImages: @escaping () -> Void,
    onChooseContextFiles: @escaping () -> Void
  ) {
    self.model = model
    self._knowledgeStore = ObservedObject(wrappedValue: model.knowledgeStore)
    self._gitContextStore = ObservedObject(wrappedValue: model.gitContextStore)
    self._executionRegistry = ObservedObject(wrappedValue: model.executionRegistry)
    self._extensionHost = ObservedObject(wrappedValue: extensionHost)
    self._inspectorVisible = inspectorVisible
    self._inspectorTab = inspectorTab
    self.messages = messages
    self.activeAutopilotItems = activeAutopilotItems
    self.onChooseImages = onChooseImages
    self.onChooseContextFiles = onChooseContextFiles
  }

  @State private var progressDisplayMode: BotProgressDisplayMode = .timeline
  @State private var existingSentPaths: Set<String> = []
  @Environment(\.forgeTheme) var theme

  var body: some View {
    VStack(spacing: 0) {
      HStack(spacing: 2) {
        ForEach(BotInspectorTab.allCases) { tab in
          let isSelected = inspectorTab == tab
          Button {
            inspectorTab = tab
          } label: {
            Text(tab.title)
              .font(.system(size: 12, weight: isSelected ? .semibold : .regular))
              .foregroundStyle(isSelected ? theme.ink.primary.color : theme.ink.tertiary.color)
              .padding(.horizontal, 9)
              .padding(.vertical, 5)
              .background(
                isSelected ? theme.surfaces.controlSecondary.color.opacity(0.7) : .clear,
                in: RoundedRectangle(cornerRadius: 6, style: .continuous)
              )
              .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
        }
        Spacer()
        ForgeFlatIconButton(systemName: "arrow.clockwise", helpText: L10n.t("botInspector.refreshInspector")) {
          loadInspectorData(for: inspectorTab)
        }
        ForgeFlatIconButton(systemName: "xmark", helpText: L10n.t("botInspector.closeInspector")) {
          inspectorVisible = false
        }
      }
      .padding(.horizontal, 12)
      .frame(height: 44)
      .onChange(of: inspectorTab) { next in
        loadInspectorData(for: next)
      }

      Rectangle()
        .fill(theme.strokes.hairline.color)
        .frame(height: 0.5)

      ForgeScrollView {
        VStack(alignment: .leading, spacing: 14) {
          switch inspectorTab {
          case .progress:
            inspectorProgressBody
          case .attachments:
            inspectorAttachmentsBody(existingSentPaths: $existingSentPaths)
          case .changes:
            inspectorChangesBody
          case .knowledge:
            inspectorKnowledgeBody
          case .capabilities:
            BotInspectorCapabilitiesTab(
              model: model,
              extensionHost: extensionHost,
              selectedSkillIds: model.selectedSkillIds
            )
          }
        }
        .padding(16)
      }
    }
    .background(theme.surfaces.canvasOpaque.color)
  }

  @ViewBuilder
  private var inspectorProgressBody: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 12) {
        HStack(spacing: 4) {
          ForEach(BotProgressDisplayMode.allCases) { mode in
            let active = progressDisplayMode == mode
            Button {
              progressDisplayMode = mode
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

      if progressDisplayMode == .tree {
        inspectorProgressTreeView
      } else {
        inspectorProgressTimelineView
      }
    }
  }

  private var latestTurnActivityEvents: [AgentLiveActivityEvent] {
    if let liveEvents = model.liveActivity?.events, !liveEvents.isEmpty {
      return liveEvents
    }
    return messages.last(where: { $0.role == "assistant" && !($0.activityEvents ?? []).isEmpty })?
      .activityEvents ?? []
  }

  @ViewBuilder
  private func activityEventRow(_ ev: AgentLiveActivityEvent, showDivider: Bool) -> some View {
    ForgeListRow(showDivider: showDivider, verticalPadding: 7) {
      VStack(alignment: .leading, spacing: 2) {
        HStack(alignment: .top, spacing: 8) {
          Circle()
            .fill(
              ev.status == "completed"
                ? theme.semantic.delivered.color
                : (ev.status == "failed"
                  ? theme.semantic.decision.color : theme.semantic.accent.color)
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
                ev.status == "failed" ? theme.semantic.decision.color : theme.ink.secondary.color)
            if let duration = ev.durationLabel {
              Text(duration)
                .font(.system(size: 10, design: .monospaced))
                .foregroundStyle(theme.ink.tertiary.color)
            }
          }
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
  private var inspectorProgressTimelineView: some View {
    let turnEvents = model.liveActivity == nil ? latestTurnActivityEvents : []
    if let live = model.liveActivity {
      ForgeSectionHeader(L10n.t("activityCorner.currentChatExecution"), count: live.events?.count ?? live.toolActivityCount)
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
  private var inspectorProgressTreeView: some View {
    let liveEvents = latestTurnActivityEvents
    if liveEvents.isEmpty && activeAutopilotItems.isEmpty {
      ForgeInlineEmptyNotice(L10n.t("botInspector.noExecutionTreeNodes"))
    } else {
      VStack(spacing: 8) {
        progressTreeNode(
          title: model.thread?.sidebarDisplayTitle ?? L10n.t("botInspector.currentSession"),
          subtitle: model.isActiveThreadBusy ? L10n.t("botInspector.runningLive") : L10n.t("plugin.service.ready"),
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
                  ? .caution : (ev.status == "completed" ? .positive : .neutral)
              )
            }
          }
        }
        if !activeAutopilotItems.isEmpty {
          Rectangle()
            .fill(theme.strokes.hairline.color)
            .frame(width: 1, height: 10)
          ForEach(activeAutopilotItems.prefix(4)) { item in
            progressTreeNode(
              title: item.title,
              subtitle: item.blocker ?? item.stageSummary,
              tone: item.blocker != nil ? .caution : .positive
            )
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

  private func progressTreeNode(title: String, subtitle: String, tone: ForgeNeutralTone)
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

  @ViewBuilder
  private var inspectorChangesBody: some View {
    let changedPaths =
      (model.agentChanges?.nameOnly ?? []) + (model.agentChanges?.untrackedFiles ?? [])
    if model.changesLoading {
      ForgeInlineEmptyNotice(L10n.t("botInspector.loadingWorkspaceChanges"))
    } else if !changedPaths.isEmpty {
      if let branch = model.agentChanges?.branch, !branch.isEmpty {
        ForgeMetaBadge(text: L10n.t("botInspector.branchName", "\(branch)"), tone: .neutral)
      }
      ForgeSectionHeader(L10n.t("botInspector.changedFiles"), count: changedPaths.count)
      ForgeListContainer {
        ForEach(Array(changedPaths.enumerated()), id: \.offset) { idx, path in
          ForgeListRow(showDivider: idx < changedPaths.count - 1, verticalPadding: 7) {
            Text(path)
              .font(.system(size: 11.5, design: .monospaced))
              .foregroundStyle(theme.ink.primary.color)
              .lineLimit(1)
              .truncationMode(.middle)
              .help(path)
          }
        }
      }
      if let patch = model.agentChanges?.patch, !patch.isEmpty {
        ForgeDisclosureRow(showDivider: false) {
          Text(L10n.t("botInspector.viewPatchPreview"))
            .font(.system(size: 11.5, weight: .medium))
            .foregroundStyle(theme.ink.secondary.color)
        } detail: {
          let lines = String(patch.prefix(3500)).components(separatedBy: .newlines)
          ForgeScrollView(.horizontal, showsIndicators: false) {
            LazyVStack(alignment: .leading, spacing: 1) {
              ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                Text(line.isEmpty ? " " : line)
                  .font(.system(size: 10.5, design: .monospaced))
                  .foregroundStyle(diffLineColor(line))
                  .textSelection(.enabled)
              }
            }
          }
        }
      }
    } else {
      ForgeInlineEmptyNotice(L10n.t("botInspector.noUncommittedChanges")) {
        Button(L10n.t("common.refresh")) { Task { await model.refreshAgentChanges() } }
          .buttonStyle(.forgeGhost)
      }
    }
  }

  private func diffLineColor(_ line: String) -> Color {
    if line.hasPrefix("+") && !line.hasPrefix("+++") {
      return theme.semantic.delivered.color
    }
    if line.hasPrefix("-") && !line.hasPrefix("---") {
      return theme.semantic.decision.color
    }
    if line.hasPrefix("@@") {
      return theme.semantic.accent.color
    }
    return theme.ink.secondary.color
  }

  @ViewBuilder
  private var inspectorKnowledgeBody: some View {
    let items = model.knowledgeResult?.items.map(\.memory) ?? []
    if model.knowledgeLoading {
      ForgeInlineEmptyNotice(L10n.t("botInspector.searchingMemories"))
    } else if items.isEmpty {
      ForgeInlineEmptyNotice(L10n.t("botInspector.noLinkedMemories")) {
        Button(L10n.t("botInspector.search")) {
          model.page = .knowledge
          Task { await model.searchKnowledge() }
        }
        .buttonStyle(.forgeGhost)
      }
    } else {
      ForgeSectionHeader(L10n.t("botInspector.projectMemory"), count: items.count)
      ForgeListContainer {
        ForEach(Array(items.prefix(12).enumerated()), id: \.element.id) { idx, item in
          ForgeListRow(showDivider: idx < min(items.count, 12) - 1, verticalPadding: 7) {
            VStack(alignment: .leading, spacing: 4) {
              Text(item.canonicalText)
                .font(.system(size: 11.5))
                .foregroundStyle(theme.ink.primary.color)
                .lineLimit(3)
              Button(L10n.t("botInspector.quoteToInput")) {
                model.useKnowledgeInCurrentConversation(item)
              }
              .buttonStyle(.forgeGhost)
            }
          }
        }
      }
    }
  }

  private func loadInspectorData(for tab: BotInspectorTab) {
    switch tab {
    case .progress:
      Task { await model.refreshPlanningAutopilotStatuses() }
    case .attachments:
      break
    case .changes:
      Task { await model.refreshAgentChanges() }
    case .knowledge:
      Task { await model.searchKnowledge(requireKnowledgePage: false, forceCurrentProject: true) }
    case .capabilities:
      Task {
        await model.loadAgentCapabilities()
        await model.refreshExtensionCatalog()
      }
    }
  }
}
