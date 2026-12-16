import AppKit
import ForgeExtensionHost
import SwiftUI

/// On-demand right-side Inspector for `BotWorkspaceView`:
/// surfaces turn progress (timeline & execution tree), attachments, workspace diff, memory, and capabilities.
struct BotInspectorPanel: View {
  @ObservedObject var model: NativeWorkspace
  @ObservedObject private var knowledgeStore: KnowledgeWorkspaceStore
  @ObservedObject private var gitContextStore: GitContextStore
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
    self._model = ObservedObject(wrappedValue: model)
    self._knowledgeStore = ObservedObject(wrappedValue: model.knowledgeStore)
    self._gitContextStore = ObservedObject(wrappedValue: model.gitContextStore)
    self._extensionHost = ObservedObject(wrappedValue: extensionHost)
    self._inspectorVisible = inspectorVisible
    self._inspectorTab = inspectorTab
    self.messages = messages
    self.activeAutopilotItems = activeAutopilotItems
    self.onChooseImages = onChooseImages
    self.onChooseContextFiles = onChooseContextFiles
  }

  @State private var progressDisplayMode: BotProgressDisplayMode = .timeline
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    VStack(spacing: 0) {
      HStack(spacing: 2) {
        ForEach(BotInspectorTab.allCases) { tab in
          let isSelected = inspectorTab == tab
          Button {
            inspectorTab = tab
          } label: {
            Text(tab.rawValue)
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
        ForgeFlatIconButton(systemName: "waveform.path.ecg", helpText: "切换到活动面板") {
          ForgeWindowRouter.shared.openActivityPanel()
        }
        ForgeFlatIconButton(systemName: "globe", helpText: "切换到浏览器栏 (⌘⇧B)") {
          ForgeWindowRouter.shared.send(.toggleBrowserSplit)
        }
        ForgeFlatIconButton(systemName: "arrow.clockwise", helpText: "刷新检查栏") {
          loadInspectorData(for: inspectorTab)
        }
        ForgeFlatIconButton(systemName: "xmark", helpText: "关闭检查栏") {
          inspectorVisible = false
        }
      }
      .padding(.horizontal, 12)
      .frame(height: 40)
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
            inspectorAttachmentsBody
          case .changes:
            inspectorChangesBody
          case .knowledge:
            inspectorKnowledgeBody
          case .capabilities:
            BotInspectorCapabilitiesTab(model: model, extensionHost: extensionHost)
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
              Text(mode.rawValue)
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
        Button("全局活动") {
          ForgeWindowRouter.shared.navigate(to: DetaillessDestination.activity)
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
  private var inspectorProgressTimelineView: some View {
    let turnEvents = model.liveActivity == nil ? latestTurnActivityEvents : []
    if let live = model.liveActivity {
      ForgeSectionHeader("当前对话执行", count: live.events?.count ?? live.toolActivityCount)
      VStack(alignment: .leading, spacing: 8) {
        HStack(spacing: 6) {
          if model.busy {
            ProgressView().controlSize(.small)
          } else {
            ForgeStatusDot(status: .delivered)
          }
          Text(live.lastActivity ?? live.phase ?? "执行中")
            .font(.system(size: 12, weight: .medium))
            .foregroundStyle(theme.ink.primary.color)
        }
        if let events = live.events, !events.isEmpty {
          ForgeListContainer {
            ForEach(Array(events.suffix(12).enumerated()), id: \.element.id) { idx, ev in
              ForgeListRow(showDivider: idx < min(events.count, 12) - 1, verticalPadding: 7) {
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
                        ev.status == "failed"
                          ? theme.semantic.decision.color : theme.ink.secondary.color
                      )
                    if let duration = ev.durationLabel {
                      Text(duration)
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(theme.ink.tertiary.color)
                    }
                  }
                }
              }
            }
          }
        }
      }
    }

    if !activeAutopilotItems.isEmpty {
      ForgeSectionHeader("关联推进项", count: activeAutopilotItems.count)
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
      ForgeSectionHeader("上一轮执行记录", count: turnEvents.count)
      ForgeListContainer {
        ForEach(Array(recentEvents.enumerated()), id: \.element.id) {
          idx, ev in
          ForgeListRow(
            showDivider: idx < recentEvents.count - 1, verticalPadding: 7
          ) {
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
                    ev.status == "failed"
                      ? theme.semantic.decision.color : theme.ink.secondary.color)
                if let duration = ev.durationLabel {
                  Text(duration)
                    .font(.system(size: 10, design: .monospaced))
                    .foregroundStyle(theme.ink.tertiary.color)
                }
              }
            }
          }
        }
      }
    }

    if model.liveActivity == nil && turnEvents.isEmpty && activeAutopilotItems.isEmpty
    {
      ForgeInlineEmptyNotice("当前对话暂无进行中的活动") {
        Button("刷新") { Task { await model.refreshPlanningAutopilotStatuses() } }
          .buttonStyle(.forgeGhost)
      }
    }
  }

  @ViewBuilder
  private var inspectorProgressTreeView: some View {
    let liveEvents = latestTurnActivityEvents
    if liveEvents.isEmpty && activeAutopilotItems.isEmpty {
      ForgeInlineEmptyNotice("暂无可展示的执行树节点")
    } else {
      VStack(spacing: 8) {
        progressTreeNode(
          title: model.thread?.title.isEmpty == false ? (model.thread?.title ?? "当前会话") : "当前会话",
          subtitle: model.busy ? "实时执行中" : "已就绪",
          tone: model.busy ? .caution : .accent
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
  private var inspectorAttachmentsBody: some View {
    let pendingImages = model.pendingImageURLs
    let pendingContexts = model.pendingContextPaths
    let sentPaths: [String] = {
      var seen = Set<String>()
      var ordered: [String] = []
      for msg in messages {
        guard let paths = msg.contextPaths else { continue }
        for path in paths where seen.insert(path).inserted { ordered.append(path) }
      }
      return ordered
    }()
    VStack(alignment: .leading, spacing: 12) {
      HStack {
        ForgeSectionHeader("待发送图片", count: pendingImages.count)
        Spacer()
        if pendingImages.count > 1 {
          Button("清空") {
            model.pendingImageURLs = []
          }
          .buttonStyle(.forgeGhost)
        }
        Button("添加图片") {
          onChooseImages()
        }
        .buttonStyle(.forgeGhost)
      }

      if pendingImages.isEmpty {
        ForgeInlineEmptyNotice("暂无待发送图片")
      } else {
        ForgeListContainer {
          ForEach(Array(pendingImages.enumerated()), id: \.offset) { idx, url in
            ForgeListRow(showDivider: idx < pendingImages.count - 1, verticalPadding: 7) {
              HStack(spacing: 8) {
                ForgeIcon(systemName: "photo", size: 11)
                  .foregroundStyle(theme.ink.secondary.color)
                Text(url.lastPathComponent)
                  .font(.system(size: 12, weight: .medium))
                  .foregroundStyle(theme.ink.primary.color)
                  .lineLimit(1)
                Spacer()
                Button("移除") {
                  model.removePendingImage(url)
                }
                .buttonStyle(.forgeGhost)
              }
            }
          }
        }
      }

      HStack {
        ForgeSectionHeader("待发送文件", count: pendingContexts.count)
        Spacer()
        if pendingContexts.count > 1 {
          Button("清空") {
            model.pendingContextPaths = []
          }
          .buttonStyle(.forgeGhost)
        }
        Button("添加文件") {
          onChooseContextFiles()
        }
        .buttonStyle(.forgeGhost)
      }

      if pendingContexts.isEmpty {
        ForgeInlineEmptyNotice("暂无待发送文件")
      } else {
        ForgeListContainer {
          ForEach(Array(pendingContexts.enumerated()), id: \.offset) { idx, path in
            ForgeListRow(showDivider: idx < pendingContexts.count - 1, verticalPadding: 7)
            {
              HStack(spacing: 8) {
                ForgeIcon(systemName: "doc.text", size: 11)
                  .foregroundStyle(theme.ink.secondary.color)
                VStack(alignment: .leading, spacing: 1) {
                  Text(URL(fileURLWithPath: path).lastPathComponent)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(theme.ink.primary.color)
                    .lineLimit(1)
                  Text(path)
                    .font(.system(size: 10, design: .monospaced))
                    .foregroundStyle(theme.ink.tertiary.color)
                    .lineLimit(1)
                    .truncationMode(.middle)
                }
                Spacer()
                Button("移除") {
                  model.removePendingContextPath(path)
                }
                .buttonStyle(.forgeGhost)
              }
            }
          }
        }
      }

      if !sentPaths.isEmpty {
        ForgeSectionHeader("本对话已引用文件", count: sentPaths.count)
        ForgeListContainer {
          ForEach(Array(sentPaths.enumerated()), id: \.offset) { idx, path in
            let exists = FileManager.default.fileExists(atPath: path)
            ForgeListRow(showDivider: idx < sentPaths.count - 1, verticalPadding: 7) {
              HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 1) {
                  HStack(spacing: 5) {
                    Text(URL(fileURLWithPath: path).lastPathComponent)
                      .font(.system(size: 12, weight: .medium))
                      .foregroundStyle(theme.ink.primary.color)
                      .lineLimit(1)
                    if !exists {
                      ForgeMetaBadge(text: "已失效", tone: .caution)
                    }
                  }
                  Text(path)
                    .font(.system(size: 10, design: .monospaced))
                    .foregroundStyle(theme.ink.tertiary.color)
                    .lineLimit(1)
                    .truncationMode(.middle)
                }
                Spacer(minLength: 4)
                if exists {
                  Button("Finder") {
                    NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: path)])
                  }
                  .buttonStyle(.forgeGhost)
                  Button("下载") {
                    let src = URL(fileURLWithPath: path)
                    let panel = NSSavePanel()
                    panel.nameFieldStringValue = src.lastPathComponent
                    if panel.runModal() == .OK, let dest = panel.url {
                      try? FileManager.default.copyItem(at: src, to: dest)
                    }
                  }
                  .buttonStyle(.forgeGhost)
                }
              }
            }
          }
        }
      }
    }
  }

  @ViewBuilder
  private var inspectorChangesBody: some View {
    let changedPaths =
      (model.agentChanges?.nameOnly ?? []) + (model.agentChanges?.untrackedFiles ?? [])
    if model.changesLoading {
      ForgeInlineEmptyNotice("正在读取工作区改动…")
    } else if !changedPaths.isEmpty {
      if let branch = model.agentChanges?.branch, !branch.isEmpty {
        ForgeMetaBadge(text: "分支 · \(branch)", tone: .neutral)
      }
      ForgeSectionHeader("变更文件", count: changedPaths.count)
      ForgeListContainer {
        ForEach(Array(changedPaths.enumerated()), id: \.offset) { idx, path in
          ForgeListRow(showDivider: idx < changedPaths.count - 1, verticalPadding: 7) {
            Text(path)
              .font(.system(size: 11.5, design: .monospaced))
              .foregroundStyle(theme.ink.primary.color)
              .lineLimit(1)
              .truncationMode(.middle)
          }
        }
      }
      if let patch = model.agentChanges?.patch, !patch.isEmpty {
        ForgeDisclosureRow(showDivider: false) {
          Text("查看 Patch 预览")
            .font(.system(size: 11.5, weight: .medium))
            .foregroundStyle(theme.ink.secondary.color)
        } detail: {
          let lines = String(patch.prefix(3500)).components(separatedBy: .newlines)
          ScrollView(.horizontal, showsIndicators: false) {
            VStack(alignment: .leading, spacing: 1) {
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
      ForgeInlineEmptyNotice("当前工作区没有未提交改动") {
        Button("刷新") { Task { await model.refreshAgentChanges() } }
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
      ForgeInlineEmptyNotice("正在检索记忆…")
    } else if items.isEmpty {
      ForgeInlineEmptyNotice("暂无关联记忆") {
        Button("检索") {
          model.page = .knowledge
          Task { await model.searchKnowledge() }
        }
        .buttonStyle(.forgeGhost)
      }
    } else {
      ForgeSectionHeader("项目记忆", count: items.count)
      ForgeListContainer {
        ForEach(Array(items.prefix(12).enumerated()), id: \.element.id) { idx, item in
          ForgeListRow(showDivider: idx < min(items.count, 12) - 1, verticalPadding: 7) {
            VStack(alignment: .leading, spacing: 4) {
              Text(item.canonicalText)
                .font(.system(size: 11.5))
                .foregroundStyle(theme.ink.primary.color)
                .lineLimit(3)
              Button("引用到输入框") {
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
      model.page = .knowledge
      Task { await model.searchKnowledge() }
    case .capabilities:
      Task {
        await model.loadAgentCapabilities()
        await model.refreshExtensionCatalog()
      }
    }
  }
}
