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
  @State private var expandedDiffPaths: Set<String> = []
  @State private var pendingRevertTarget: AgentGitDiff?
  @State private var revertingPath: String?
  @State private var showRevertAllAlert = false
  @State private var revertingAll = false
  @State private var expandedEventOutputIds: Set<String> = []
  @State private var showAllKnowledgeItems = false
  @State private var showAllAutopilotItems = false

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
    .alert(
      L10n.t("botInspector.revertConfirmTitle"),
      isPresented: Binding(
        get: { pendingRevertTarget != nil },
        set: { if !$0 { pendingRevertTarget = nil } }
      ),
      presenting: pendingRevertTarget
    ) { target in
      Button(L10n.t("botInspector.revertCancel"), role: .cancel) {
        pendingRevertTarget = nil
      }
      Button(L10n.t("botInspector.revertFile"), role: .destructive) {
        pendingRevertTarget = nil
        let targetPath = target.nameOnly.first
        revertingPath = targetPath
        Task {
          _ = await model.restoreAgentChanges(target)
          if revertingPath == targetPath {
            revertingPath = nil
          }
        }
      }
    } message: { target in
      Text(L10n.t("botInspector.revertConfirmMessage", target.nameOnly.joined(separator: ", ")))
    }
    .alert(
      L10n.t("botInspector.revertAllConfirmTitle"),
      isPresented: $showRevertAllAlert
    ) {
      Button(L10n.t("botInspector.revertCancel"), role: .cancel) {}
      Button(L10n.t("botInspector.revertAllButton"), role: .destructive) {
        revertingAll = true
        Task {
          _ = await model.revertAllTrackedAgentChanges()
          revertingAll = false
        }
      }
    } message: {
      Text(
        L10n.t(
          "botInspector.revertAllConfirmMessage",
          "\(model.agentChanges?.nameOnly.count ?? 0)"
        )
      )
    }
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
        if let rawOutput = ev.output?.trimmingCharacters(in: .whitespacesAndNewlines),
           !rawOutput.isEmpty
        {
          let outputExpanded = expandedEventOutputIds.contains(ev.id)
          VStack(alignment: .leading, spacing: 4) {
            Button(
              outputExpanded
                ? L10n.t("botInspector.processHideLogs")
                : L10n.t("botInspector.processViewLogs")
            ) {
              if outputExpanded {
                expandedEventOutputIds.remove(ev.id)
              } else {
                expandedEventOutputIds.insert(ev.id)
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
          Rectangle().fill(theme.strokes.hairline.color).frame(width: 1, height: 10)
          let visibleAutopilot = showAllAutopilotItems ? activeAutopilotItems : Array(activeAutopilotItems.prefix(4))
          ForEach(visibleAutopilot) { item in
            progressTreeNode(title: item.title, subtitle: item.blocker ?? item.stageSummary, tone: item.blocker != nil ? .caution : .positive)
          }
          if activeAutopilotItems.count > 4 { expandToggle($showAllAutopilotItems, count: activeAutopilotItems.count) }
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
    let trackedPaths = model.agentChanges?.nameOnly ?? []
    let untrackedSet = Set(model.agentChanges?.untrackedFiles ?? [])
    let changedPaths = trackedPaths + (model.agentChanges?.untrackedFiles ?? [])
    let sectionsByPath = Self.parseFileDiffSections(from: model.agentChanges?.patch ?? "")
    let totalAdditions = sectionsByPath.values.reduce(0) { $0 + $1.additions }
    let totalDeletions = sectionsByPath.values.reduce(0) { $0 + $1.deletions }

    if model.changesLoading {
      ForgeInlineEmptyNotice(L10n.t("botInspector.loadingWorkspaceChanges"))
    } else if !changedPaths.isEmpty {
      HStack(spacing: 8) {
        if let branch = model.agentChanges?.branch, !branch.isEmpty {
          ForgeMetaBadge(text: L10n.t("botInspector.branchName", "\(branch)"), tone: .neutral)
        }
        if totalAdditions > 0 || totalDeletions > 0 {
          HStack(spacing: 5) {
            if totalAdditions > 0 {
              Text("+\(totalAdditions)")
                .font(.system(size: 11, weight: .semibold, design: .monospaced))
                .foregroundStyle(theme.semantic.delivered.color)
            }
            if totalDeletions > 0 {
              Text("-\(totalDeletions)")
                .font(.system(size: 11, weight: .semibold, design: .monospaced))
                .foregroundStyle(theme.semantic.failed.color)
            }
          }
        }
        Spacer()
      }
      ForgeSectionHeader(L10n.t("botInspector.changedFiles"), count: changedPaths.count)
      ForgeListContainer {
        ForEach(Array(changedPaths.enumerated()), id: \.offset) { idx, path in
          let section = sectionsByPath[path]
          let isUntracked = untrackedSet.contains(path)
          let isExpanded = expandedDiffPaths.contains(path)
          let hasExpandableDiff = section.map { !$0.lines.isEmpty } ?? false
          let canRevertFile = !isUntracked && hasExpandableDiff
            && (model.agentChanges.map { !$0.staged && !$0.truncated } ?? false)

          VStack(alignment: .leading, spacing: 0) {
            ForgeListRow(showDivider: !isExpanded && idx < changedPaths.count - 1, verticalPadding: 7) {
              HStack(spacing: 6) {
                Button {
                  guard hasExpandableDiff else { return }
                  if isExpanded {
                    expandedDiffPaths.remove(path)
                  } else {
                    expandedDiffPaths.insert(path)
                  }
                } label: {
                  HStack(spacing: 6) {
                    if hasExpandableDiff {
                      ForgeIcon(systemName: isExpanded ? "chevron.down" : "chevron.right", size: 9.5)
                        .foregroundStyle(theme.ink.tertiary.color)
                        .frame(width: 10)
                    }
                    Text(path)
                      .font(.system(size: 11.5, design: .monospaced))
                      .foregroundStyle(theme.ink.primary.color)
                      .lineLimit(1)
                      .truncationMode(.middle)
                      .help(path)
                    Spacer(minLength: 4)
                    if isUntracked {
                      ForgeMetaBadge(text: L10n.t("botInspector.untracked"), tone: .neutral)
                    } else if let section {
                      HStack(spacing: 4) {
                        if section.additions > 0 {
                          Text("+\(section.additions)")
                            .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                            .foregroundStyle(theme.semantic.delivered.color)
                        }
                        if section.deletions > 0 {
                          Text("-\(section.deletions)")
                            .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                            .foregroundStyle(theme.semantic.failed.color)
                        }
                      }
                    }
                  }
                  .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                if canRevertFile {
                  if revertingPath == path {
                    ProgressView()
                      .controlSize(.mini)
                      .frame(width: 22, height: 22)
                  } else {
                    ForgeFlatIconButton(
                      systemName: "arrow.uturn.backward",
                      helpText: L10n.t("botInspector.revertFileHelp")
                    ) {
                      revertingPath = path
                      Task {
                        let reviewed = await model.reviewAgentChanges(paths: [path], staged: false)
                        if revertingPath == path {
                          revertingPath = nil
                        }
                        guard let reviewed,
                          NativeWorkspace.reviewedChangesAreRestorable(
                            reviewed, repoId: model.repoId, checkoutId: model.checkoutId
                          )
                        else { return }
                        pendingRevertTarget = reviewed
                      }
                    }
                    .disabled(revertingPath != nil || model.changesLoading)
                  }
                }
              }
            }

            if isExpanded, let section {
              let lang = ForgeSyntaxHighlighter.detectLanguage(filePath: section.path)
              ForgeScrollView(.horizontal, showsIndicators: true) {
                LazyVStack(alignment: .leading, spacing: 0) {
                  ForEach(Array(section.lines.enumerated()), id: \.offset) { _, line in
                    diffLineRow(line, language: lang, hPad: 8)
                  }
                }
              }
              .padding(.bottom, 6)
              .background(theme.surfaces.canvasRecessed.color.opacity(0.6))
              if idx < changedPaths.count - 1 {
                Rectangle().fill(theme.strokes.hairline.color.opacity(0.55)).frame(height: 0.5)
              }
            }
          }
        }
      }
      if sectionsByPath.isEmpty, let patch = model.agentChanges?.patch, !patch.isEmpty {
        ForgeDisclosureRow(showDivider: false) {
          Text(L10n.t("botInspector.viewPatchPreview"))
            .font(.system(size: 11.5, weight: .medium))
            .foregroundStyle(theme.ink.secondary.color)
        } detail: {
          let lines = patch.components(separatedBy: .newlines)
          ForgeScrollView(.horizontal, showsIndicators: true) {
            LazyVStack(alignment: .leading, spacing: 0) {
              ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                diffLineRow(line, language: nil, hPad: 6)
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

  struct FileDiffSection: Equatable {
    let path: String
    let additions: Int
    let deletions: Int
    let lines: [String]
  }

  static func parseDiffHeaderPath(from diffGitLine: String) -> String? {
    guard diffGitLine.hasPrefix("diff --git a/") else { return nil }
    let remainder = diffGitLine.dropFirst("diff --git a/".count)
    guard let splitRange = remainder.range(of: " b/", options: .backwards) else { return nil }
    let bPath = String(remainder[splitRange.upperBound...])
    return bPath.isEmpty ? nil : bPath
  }

  static func parseFileDiffSections(from patch: String) -> [String: FileDiffSection] {
    guard !patch.isEmpty else { return [:] }
    let rawLines = patch.components(separatedBy: .newlines)
    var sections: [String: FileDiffSection] = [:]
    var currentPath: String?
    var fallbackOldPath: String?
    var sawHunk = false
    var currentLines: [String] = []
    var additions = 0
    var deletions = 0

    func flush() {
      guard let path = currentPath ?? fallbackOldPath else { return }
      sections[path] = FileDiffSection(
        path: path,
        additions: additions,
        deletions: deletions,
        lines: currentLines
      )
    }

    for line in rawLines {
      if line.hasPrefix("diff --git ") {
        flush()
        currentPath = parseDiffHeaderPath(from: line)
        fallbackOldPath = nil
        sawHunk = false
        currentLines = []
        additions = 0
        deletions = 0
        continue
      }
      guard currentPath != nil || fallbackOldPath != nil else { continue }
      if !sawHunk {
        if line.hasPrefix("@@") {
          sawHunk = true
        } else if line.hasPrefix("--- a/") {
          fallbackOldPath = String(line.dropFirst("--- a/".count))
        } else if line.hasPrefix("+++ b/") {
          let nextPath = String(line.dropFirst("+++ b/".count))
          if !nextPath.isEmpty { currentPath = nextPath }
        } else if line == "+++ /dev/null", let fallbackOldPath, !fallbackOldPath.isEmpty {
          currentPath = fallbackOldPath
        }
      } else if line.hasPrefix("+") {
        additions += 1
      } else if line.hasPrefix("-") {
        deletions += 1
      }
      currentLines.append(line)
    }
    flush()
    return sections
  }

  private func diffLineRow(_ line: String, language: ForgeSyntaxHighlighter.Language?, hPad: CGFloat) -> some View {
    let kind = ForgeInlineDiffHelper.classifyLine(line)
    let color = diffLineColor(line)
    return Text(ForgeSyntaxHighlighter.diffAttributedLine(
      line, kind: kind, language: language, isDark: theme.isDark,
      baseColor: kind == .added || kind == .removed ? theme.ink.primary.color : color, prefixColor: color
    ))
    .font(.system(size: 10.5, design: .monospaced)).textSelection(.enabled)
    .padding(.horizontal, hPad).padding(.vertical, 1)
    .frame(maxWidth: .infinity, alignment: .leading).background(diffLineBackground(line))
  }

  private func diffLineColor(_ line: String) -> Color {
    switch ForgeInlineDiffHelper.classifyLine(line) {
    case .added: return theme.semantic.delivered.color
    case .removed: return theme.semantic.failed.color
    case .hunkHeader: return theme.semantic.accent.color
    case .metaHeader: return theme.ink.tertiary.color
    case .context: return theme.ink.secondary.color
    }
  }

  private func diffLineBackground(_ line: String) -> Color {
    switch ForgeInlineDiffHelper.classifyLine(line) {
    case .added: return theme.semantic.delivered.color.opacity(theme.isDark ? 0.14 : 0.08)
    case .removed: return theme.semantic.failed.color.opacity(theme.isDark ? 0.14 : 0.08)
    case .hunkHeader: return theme.semantic.accent.color.opacity(theme.isDark ? 0.12 : 0.06)
    case .metaHeader, .context: return .clear
    }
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
      let visibleItems =
        showAllKnowledgeItems ? items : Array(items.prefix(12))
      ForgeListContainer {
        ForEach(Array(visibleItems.enumerated()), id: \.element.id) { idx, item in
          ForgeListRow(showDivider: idx < visibleItems.count - 1, verticalPadding: 7) {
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
      if items.count > 12 { expandToggle($showAllKnowledgeItems, count: items.count).padding(.top, -4) }
    }
  }

  private func expandToggle(_ expanded: Binding<Bool>, count: Int) -> some View {
    HStack {
      Button { expanded.wrappedValue.toggle() } label: {
        HStack(spacing: 4) {
          Text(expanded.wrappedValue ? L10n.t("botInspectorCapabilities.showLess") : L10n.t("botInspectorCapabilities.showAll", "\(count)"))
            .font(.system(size: 11, weight: .medium))
          ForgeIcon(systemName: expanded.wrappedValue ? "chevron.up" : "chevron.down", size: 9.5)
        }.foregroundStyle(theme.semantic.accent.color)
      }.buttonStyle(.plain)
      Spacer()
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
      showAllKnowledgeItems = false
      Task { await model.searchKnowledge(requireKnowledgePage: false, forceCurrentProject: true) }
    case .capabilities:
      Task {
        await model.loadAgentCapabilities()
        await model.refreshExtensionCatalog()
      }
    }
  }
}
