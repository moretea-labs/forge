import ForgeExtensionHost
import SwiftUI

private enum CommandPaletteCategory: String, CaseIterable, Identifiable {
  case all = "全部"
  case chats = "对话"
  case actions = "操作"
  case projects = "工作区"
  case navigation = "导航"
  var id: String { rawValue }
}

struct CommandPaletteEntry: Identifiable {
  let id: String
  let section: String
  let symbol: String
  let title: String
  let trailingTag: String?
  let shortcut: String?
  let statusDot: Bool
  let run: () -> Void
}

/// Desktop Command Palette (⌘K) overlay (Codex-style):
/// quick actions with shortcut caps, recent/matching chats, active Bots, workspaces,
/// keyboard ↑/↓ navigation, and bottom category filter tabs.
struct ForgeCommandPaletteOverlay: View {
  let model: NativeWorkspace
  @ObservedObject private var globalActivityStore: GlobalActivityStore
  @ObservedObject private var executionRegistry: ExecutionSessionRegistry
  let enabledSubsystems: [ForgeExtensionRegistryEntry]
  @Binding var isPresented: Bool
  @Binding var activeSubsystemId: String?
  @Binding var settingsTab: SettingsTab
  @Binding var extensionsTab: ExtensionsHubTab
  let onSelectDestination: (DetaillessDestination) -> Void

  init(
    model: NativeWorkspace, enabledSubsystems: [ForgeExtensionRegistryEntry],
    isPresented: Binding<Bool>, activeSubsystemId: Binding<String?>,
    settingsTab: Binding<SettingsTab>,
    extensionsTab: Binding<ExtensionsHubTab>, onSelectDestination: @escaping (DetaillessDestination) -> Void
  ) {
    self.model = model; self.enabledSubsystems = enabledSubsystems
    self._globalActivityStore = ObservedObject(wrappedValue: model.globalActivityStore)
    self._executionRegistry = ObservedObject(wrappedValue: model.executionRegistry)
    self._isPresented = isPresented; self._activeSubsystemId = activeSubsystemId
    self._settingsTab = settingsTab
    self._extensionsTab = extensionsTab; self.onSelectDestination = onSelectDestination
  }

  @EnvironmentObject var appearanceStore: ForgeAppearanceStore
  @Environment(\.forgeTheme) private var theme
  @FocusState private var commandInputFocused: Bool
  @State private var commandQuery = ""
  @State private var debouncedQuery = ""
  @State private var category: CommandPaletteCategory = .all
  @State private var selectedIndex = 0
  @State private var cachedFtsHits: [ThreadSearchHit] = []

  var body: some View {
    let q = debouncedQuery
    let quickActions = buildQuickActions()
    let matchedActions = quickActions.filter {
      q.isEmpty
        || $0.title.localizedCaseInsensitiveContains(q)
        || $0.keywords.localizedCaseInsensitiveContains(q)
    }
    let entries = buildEntries(query: q, matchedActions: matchedActions)
    let clampedIndex = entries.isEmpty ? 0 : min(max(selectedIndex, 0), entries.count - 1)
    let sections = groupedSections(entries)

    ZStack(alignment: .top) {
      Color.black.opacity(theme.isDark ? 0.45 : 0.18)
        .ignoresSafeArea()
        .onTapGesture { isPresented = false }

      VStack(spacing: 0) {
        HStack(spacing: 8) {
          ForgeIcon(systemName: "magnifyingglass", size: 13.5)
            .foregroundStyle(theme.ink.tertiary.color)
          TextField("搜索对话、快捷操作、工作区或页面…", text: $commandQuery)
            .textFieldStyle(.plain)
            .font(.system(size: 13.5))
            .foregroundStyle(theme.ink.primary.color)
            .focused($commandInputFocused)
            .onExitCommand { isPresented = false }
            .onSubmit {
              if !entries.isEmpty {
                entries[clampedIndex].run()
                isPresented = false
              } else if let firstAction = matchedActions.first {
                firstAction.run()
                isPresented = false
              } else {
                let raw = commandQuery.trimmingCharacters(in: .whitespacesAndNewlines)
                if !raw.isEmpty {
                  isPresented = false
                  ForgeWindowRouter.shared.summonBot(
                    ForgeBotSummonRequest(prompt: raw, contextTitle: "命令面板"))
                }
              }
            }
          Button {
            isPresented = false
          } label: {
            ForgeIcon(systemName: "xmark", size: 10.5)
              .foregroundStyle(theme.ink.tertiary.color)
              .frame(width: 22, height: 22)
          }
          .buttonStyle(.plain)
        }
        .onAppear {
          commandInputFocused = true
          selectedIndex = 0
        }
        .onChange(of: commandQuery) { _ in
          selectedIndex = 0
        }
        .task(id: commandQuery) {
          let trimmed = commandQuery.trimmingCharacters(in: .whitespacesAndNewlines)
          guard !trimmed.isEmpty else {
            debouncedQuery = ""
            cachedFtsHits = []
            return
          }
          try? await Task.sleep(for: .milliseconds(90))
          guard !Task.isCancelled else { return }
          debouncedQuery = trimmed
          let hits = await model.searchConversationHistoryAsync(trimmed, limit: 8)
          guard !Task.isCancelled else { return }
          cachedFtsHits = hits
        }
        .onChange(of: category) { _ in selectedIndex = 0 }
        .padding(.horizontal, 14)
        .frame(height: 46)

        Rectangle()
          .fill(theme.strokes.hairline.color)
          .frame(height: 0.5)

        ScrollViewReader { scrollProxy in
          ForgeScrollView {
            LazyVStack(alignment: .leading, spacing: 2) {
              if entries.isEmpty {
                let raw = commandQuery.trimmingCharacters(in: .whitespacesAndNewlines)
                HStack(spacing: 8) {
                  Text("未找到与「\(raw)」匹配的入口")
                    .font(.system(size: 12))
                    .foregroundStyle(theme.ink.tertiary.color)
                  Spacer()
                  if !raw.isEmpty {
                    Button("交给 Bot 处理 ↩") {
                      isPresented = false
                      ForgeWindowRouter.shared.summonBot(
                        ForgeBotSummonRequest(prompt: raw, contextTitle: "命令面板"))
                    }
                    .buttonStyle(.forgePrimary)
                  }
                  Button("清空") {
                    commandQuery = ""
                    category = .all
                  }
                  .buttonStyle(.forgeSecondary)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 16)
              } else {
                ForEach(sections, id: \.title) { group in
                  paletteSectionLabel(group.title)
                  ForEach(group.items) { indexed in
                    let isActive = indexed.index == clampedIndex
                    CommandPaletteRow(entry: indexed.entry, isActive: isActive) {
                      indexed.entry.run()
                      isPresented = false
                    }
                    .id(indexed.id)
                  }
                }
              }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 8)
          }
          .frame(maxHeight: 356)
          .onChange(of: clampedIndex) { nextIdx in
            guard entries.indices.contains(nextIdx) else { return }
            withAnimation(.easeOut(duration: 0.12)) {
              scrollProxy.scrollTo(entries[nextIdx].id, anchor: .center)
            }
          }
        }

        Rectangle()
          .fill(theme.strokes.hairline.color)
          .frame(height: 0.5)

        // Codex-style bottom category filter bar
        HStack(spacing: 4) {
          ForEach(CommandPaletteCategory.allCases) { tab in
            let isSelected = category == tab
            Button {
              category = tab
            } label: {
              Text(tab.rawValue)
                .font(.system(size: 11.5, weight: isSelected ? .semibold : .regular))
                .foregroundStyle(isSelected ? theme.ink.primary.color : theme.ink.secondary.color)
                .padding(.horizontal, 10)
                .frame(height: 24)
                .background(
                  isSelected ? theme.surfaces.controlSecondary.color : .clear,
                  in: Capsule()
                )
                .contentShape(Capsule())
            }
            .buttonStyle(.plain)
          }
          Spacer()
          Text("↑↓ 选择 · ⏎ 打开")
            .font(.system(size: 10.5))
            .foregroundStyle(theme.ink.tertiary.color)
        }
        .padding(.horizontal, 12)
        .frame(height: 38)
      }
      .frame(width: 560)
      .forgeGlassOverlay(cornerRadius: 16, material: .hudWindow)
      .padding(.top, 72)
      .background {
        Group {
          Button("") {
            guard !entries.isEmpty else { return }
            selectedIndex = (clampedIndex - 1 + entries.count) % entries.count
          }
          .keyboardShortcut(.upArrow, modifiers: [])
          Button("") {
            guard !entries.isEmpty else { return }
            selectedIndex = (clampedIndex + 1) % entries.count
          }
          .keyboardShortcut(.downArrow, modifiers: [])
        }
        .frame(width: 0, height: 0)
        .opacity(0.001)
      }
    }
  }

  private struct IndexedPaletteEntry: Identifiable {
    let index: Int
    let entry: CommandPaletteEntry
    var id: String { entry.id }
  }

  private func groupedSections(_ entries: [CommandPaletteEntry]) -> [(
    title: String, items: [IndexedPaletteEntry]
  )] {
    var order: [String] = []
    var map: [String: [IndexedPaletteEntry]] = [:]
    for (idx, entry) in entries.enumerated() {
      if map[entry.section] == nil {
        order.append(entry.section)
      }
      map[entry.section, default: []].append(IndexedPaletteEntry(index: idx, entry: entry))
    }
    return order.map { ($0, map[$0] ?? []) }
  }

  private func buildEntries(
    query q: String,
    matchedActions: [(
      keywords: String, symbol: String, title: String, shortcut: String?, run: () -> Void
    )]
  ) -> [CommandPaletteEntry] {
    var items: [CommandPaletteEntry] = []

    if category == .all || category == .actions {
      let actionSlice =
        (category == .all && q.isEmpty) ? Array(matchedActions.prefix(4)) : matchedActions
      for (idx, action) in actionSlice.enumerated() {
        items.append(
          CommandPaletteEntry(
            id: "action.\(idx).\(action.title)",
            section: "快捷操作",
            symbol: action.symbol,
            title: action.title,
            trailingTag: nil,
            shortcut: action.shortcut,
            statusDot: false,
            run: action.run
          )
        )
      }
    }

    if category == .all || category == .chats {
      let multiBot = model.bots.count > 1
      let botNameById = Dictionary(
        model.bots.map { ($0.id, $0.name) },
        uniquingKeysWith: { first, _ in first }
      )
      let projectNameByRepoId = Dictionary(
        model.projects.map { ($0.repoId, $0.displayName) },
        uniquingKeysWith: { first, _ in first }
      )
      let matchingThreads = model.threads.filter { thread in
        let visible = thread.hasMessages || thread.isPinned == true
        if !visible { return false }
        if q.isEmpty { return true }
        let botName = botNameById[thread.botId ?? ForgeBotProfile.defaultId] ?? ""
        return thread.title.localizedCaseInsensitiveContains(q)
          || botName.localizedCaseInsensitiveContains(q)
      }
      let threadLimit = category == .chats ? 12 : (q.isEmpty ? 5 : 6)
      var seenThreadIds = Set<String>()
      for thread in matchingThreads.prefix(threadLimit) {
        seenThreadIds.insert(thread.id)
        let projectTag = thread.repoId.flatMap { projectNameByRepoId[$0] }
        let botTag = multiBot ? botNameById[thread.botId ?? ForgeBotProfile.defaultId] : nil
        let combinedTag = [botTag, projectTag].compactMap { $0 }.filter { !$0.isEmpty }.joined(
          separator: " · ")
        items.append(
          CommandPaletteEntry(
            id: "thread.\(thread.id)",
            section: q.isEmpty ? "最近对话" : "匹配对话",
            symbol: "bubble.left",
            title: thread.title.isEmpty ? "新对话" : thread.title,
            trailingTag: combinedTag.isEmpty ? nil : combinedTag,
            shortcut: nil,
            statusDot: thread.isPinned == true || model.isThreadRunning(thread.id),
            run: {
              onSelectDestination(.bot)
              model.selectThread(thread.id)
            }
          )
        )
      }

      if !q.isEmpty {
        for hit in cachedFtsHits where !seenThreadIds.contains(hit.threadId) {
          seenThreadIds.insert(hit.threadId)
          let snippet = hit.snippet
            .replacingOccurrences(of: "\n", with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
          items.append(
            CommandPaletteEntry(
              id: "fts.\(hit.id)",
              section: "历史消息命中",
              symbol: "text.magnifyingglass",
              title: hit.title.isEmpty ? "历史对话" : hit.title,
              trailingTag: snippet.isEmpty ? nil : String(snippet.prefix(48)),
              shortcut: nil,
              statusDot: model.isThreadRunning(hit.threadId),
              run: {
                onSelectDestination(.bot)
                model.selectThread(hit.threadId)
                if let msgId = hit.messageId, !msgId.isEmpty {
                  Task { @MainActor in
                    try? await Task.sleep(for: .milliseconds(50))
                    ForgeWindowRouter.shared.send(.returnToMessage(msgId))
                  }
                }
              }
            )
          )
        }
      }
    }

    if category == .all || category == .projects {
      let matchingProjects = model.projects.filter {
        q.isEmpty || $0.displayName.localizedCaseInsensitiveContains(q)
      }
      let projLimit = category == .projects ? 12 : (q.isEmpty ? 3 : 5)
      for project in matchingProjects.prefix(projLimit) {
        items.append(
          CommandPaletteEntry(
            id: "project.\(project.repoId)",
            section: "工作区",
            symbol: "folder",
            title: project.displayName,
            trailingTag: project.defaultBranch,
            shortcut: nil,
            statusDot: project.repoId == model.repoId,
            run: {
              model.openProject(project.repoId)
              onSelectDestination(.project)
            }
          )
        )
      }

      if !q.isEmpty {
        let matchingReqs = model.globalActivityItems.filter { item in
          item.title.localizedCaseInsensitiveContains(q)
            || item.requirementId.localizedCaseInsensitiveContains(q)
            || (item.projectName?.localizedCaseInsensitiveContains(q) ?? false)
        }
        for req in matchingReqs.prefix(6) {
          items.append(
            CommandPaletteEntry(
              id: "req.\(req.id)",
              section: "任务",
              symbol: "checklist",
              title: req.title,
              trailingTag: req.projectName ?? req.dimensions.primaryStatusLabel,
              shortcut: nil,
              statusDot: req.actuallyRunning,
              run: { ForgeWindowRouter.shared.openTaskItem(req.requirementId) }
            )
          )
        }
      }
    }

    if category == .all || category == .navigation {
      let subsystemMatches = enabledSubsystems.filter {
        q.isEmpty
          || $0.title.localizedCaseInsensitiveContains(q)
          || $0.id.localizedCaseInsensitiveContains(q)
      }
      for sub in subsystemMatches {
        items.append(
          CommandPaletteEntry(
            id: "sub.\(sub.id)",
            section: "子系统",
            symbol: "square.stack.3d.up",
            title: "打开子系统 · \(sub.title)",
            trailingTag: nil,
            shortcut: nil,
            statusDot: false,
            run: { activeSubsystemId = sub.id }
          )
        )
      }

      let navMatches = DetaillessDestination.allCases.filter {
        q.isEmpty
          || $0.title.localizedCaseInsensitiveContains(q)
          || $0.rawValue.localizedCaseInsensitiveContains(q)
      }
      if !(category == .all && q.isEmpty) {
        for dest in navMatches {
          items.append(
            CommandPaletteEntry(
              id: "nav.\(dest.rawValue)",
              section: "导航",
              symbol: dest.systemSymbol,
              title: "前往 \(dest.title)",
              trailingTag: nil,
              shortcut: dest == .settings ? "⌘," : (dest == .requirements ? "⇧⌘R" : nil),
              statusDot: false,
              run: {
                if dest == .browser {
                  ForgeWindowRouter.shared.send(.toggleBrowserSplit)
                } else {
                  onSelectDestination(dest)
                }
              }
            )
          )
        }
      }
    }

    if category == .all && q.isEmpty && !model.bots.isEmpty {
      for bot in model.bots.prefix(3) {
        items.append(
          CommandPaletteEntry(
            id: "bot.\(bot.id)",
            section: "你的助手",
            symbol: "sparkles",
            title: bot.name,
            trailingTag: bot.id == model.selectedBotId ? "当前" : bot.roleSummary,
            shortcut: nil,
            statusDot: bot.id == model.selectedBotId,
            run: {
              model.selectBot(bot.id)
              onSelectDestination(.bot)
            }
          )
        )
      }
    }

    return items
  }

  private func paletteSectionLabel(_ text: String) -> some View {
    Text(text)
      .font(.system(size: 10.5, weight: .semibold))
      .foregroundStyle(theme.ink.tertiary.color)
      .padding(.horizontal, 10)
      .padding(.top, 8)
      .padding(.bottom, 2)
  }

}
