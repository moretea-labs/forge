import AppKit
import ForgeExtensionHost
import SwiftUI

enum CommandPaletteCategory: String, CaseIterable, Identifiable {
  case all
  case chats
  case actions
  case projects
  case navigation
  var id: String { rawValue }

  var title: String {
    switch self {
    case .all: return L10n.t("palette.category.all")
    case .chats: return L10n.t("palette.category.chats")
    case .actions: return L10n.t("palette.category.actions")
    case .projects: return L10n.t("palette.category.projects")
    case .navigation: return L10n.t("palette.category.navigation")
    }
  }
}

enum ForgeCommandPaletteLogic {
  static func activeFtsHits(
    query: String,
    debouncedQuery: String,
    hits: [ThreadSearchHit]
  ) -> [ThreadSearchHit] {
    let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, trimmed == debouncedQuery else { return [] }
    return hits
  }

  static func nextSelectionIndex(current: Int, delta: Int, count: Int) -> Int {
    guard count > 0 else { return 0 }
    let clamped = min(max(current, 0), count - 1)
    return (clamped + delta + count) % count
  }

  static func clampedSelectionIndex(current: Int, count: Int) -> Int {
    guard count > 0 else { return 0 }
    return min(max(current, 0), count - 1)
  }
}

enum CommandPaletteStatusTone: Equatable {
  case none
  case running
  case pinned
  case current
  case active
}

struct CommandPaletteEntry: Identifiable {
  let id: String
  let section: String
  let symbol: String
  let title: String
  let trailingTag: String?
  let shortcut: String?
  let statusDot: CommandPaletteStatusTone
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
    let q = commandQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    let quickActions = buildQuickActions()
    let matchedActions = quickActions.filter {
      q.isEmpty
        || $0.title.localizedCaseInsensitiveContains(q)
        || $0.keywords.localizedCaseInsensitiveContains(q)
    }
    let entries = buildEntries(query: q, matchedActions: matchedActions)
    let clampedIndex = ForgeCommandPaletteLogic.clampedSelectionIndex(current: selectedIndex, count: entries.count)
    let sections = groupedSections(entries)

    ZStack(alignment: .top) {
      Color.black.opacity(theme.isDark ? 0.45 : 0.18)
        .ignoresSafeArea()
        .onTapGesture { isPresented = false }

      VStack(spacing: 0) {
        HStack(spacing: 8) {
          ForgeIcon(.search, size: 13.5)
            .foregroundStyle(theme.ink.tertiary.color)
          TextField(L10n.t("palette.searchPlaceholder"), text: $commandQuery)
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
                    ForgeBotSummonRequest(prompt: raw, contextTitle: L10n.t("nav.commandPalette")))
                }
              }
            }
          Button {
            isPresented = false
          } label: {
            ForgeIcon(.x, size: 10.5)
              .foregroundStyle(theme.ink.tertiary.color)
              .frame(width: 22, height: 22)
          }
          .buttonStyle(.plain)
        }
        .onAppear {
          selectedIndex = 0
          (NSApp.keyWindow ?? NSApp.mainWindow)?.makeFirstResponder(nil)
          commandInputFocused = true
          DispatchQueue.main.async {
            commandInputFocused = true
          }
        }
        .onChange(of: commandQuery) { nextValue in
          selectedIndex = 0
          let trimmed = nextValue.trimmingCharacters(in: .whitespacesAndNewlines)
          if trimmed != debouncedQuery {
            debouncedQuery = ""
            cachedFtsHits = []
          }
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
          let hits = await model.searchConversationHistoryAsync(trimmed, limit: 8)
          guard !Task.isCancelled else { return }
          debouncedQuery = trimmed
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
                  Text(L10n.t("palette.noMatches", raw))
                    .font(.system(size: 12))
                    .foregroundStyle(theme.ink.tertiary.color)
                  Spacer()
                  if !raw.isEmpty {
                    Button(L10n.t("palette.handOffToBot")) {
                      isPresented = false
                      ForgeWindowRouter.shared.summonBot(
                        ForgeBotSummonRequest(prompt: raw, contextTitle: L10n.t("nav.commandPalette")))
                    }
                    .buttonStyle(.forgePrimary)
                  }
                  Button(L10n.t("common.clearShort")) {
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
              Text(tab.title)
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
          Text(L10n.t("palette.keyboardHint"))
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
            selectedIndex = ForgeCommandPaletteLogic.nextSelectionIndex(current: clampedIndex, delta: -1, count: entries.count)
          }
          .keyboardShortcut(.upArrow, modifiers: [])
          Button("") {
            selectedIndex = ForgeCommandPaletteLogic.nextSelectionIndex(current: clampedIndex, delta: 1, count: entries.count)
          }
          .keyboardShortcut(.downArrow, modifiers: [])
        }
        .focusable(false)
        .frame(width: 0, height: 0)
        .opacity(0.001)
      }
    }
    .onExitCommand { isPresented = false }
  }

  private func paletteSectionLabel(_ text: String) -> some View {
    Text(text)
      .font(.system(size: 10.5, weight: .semibold))
      .foregroundStyle(theme.ink.tertiary.color)
      .padding(.horizontal, 10)
      .padding(.top, 8)
      .padding(.bottom, 2)
  }

  struct IndexedPaletteEntry: Identifiable {
    let index: Int
    let entry: CommandPaletteEntry
    var id: String { entry.id }
  }

  func groupedSections(_ entries: [CommandPaletteEntry]) -> [(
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

  func buildEntries(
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
            section: L10n.t("palette.section.quickActions"),
            symbol: action.symbol,
            title: action.title,
            trailingTag: nil,
            shortcut: action.shortcut,
            statusDot: .none,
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
        let visible =
          (thread.hasMessages || thread.isPinned == true || model.isThreadRunning(thread.id))
          && (thread.isArchived != true || !q.isEmpty)
        if !visible { return false }
        if q.isEmpty { return true }
        let botName = botNameById[thread.botId ?? ForgeBotProfile.defaultId] ?? ""
        return thread.sidebarDisplayTitle.localizedCaseInsensitiveContains(q)
          || thread.title.localizedCaseInsensitiveContains(q)
          || botName.localizedCaseInsensitiveContains(q)
      }.sorted { lhs, rhs in
        if (lhs.isPinned == true) != (rhs.isPinned == true) {
          return lhs.isPinned == true
        }
        return lhs.updatedAt > rhs.updatedAt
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
            section: q.isEmpty ? L10n.t("palette.section.recentChats") : L10n.t("palette.section.matchedChats"),
            symbol: "bubble.left",
            title: thread.sidebarDisplayTitle,
            trailingTag: combinedTag.isEmpty ? nil : combinedTag,
            shortcut: nil,
            statusDot: model.isThreadRunning(thread.id) ? .running : (thread.isPinned == true ? .pinned : .none),
            run: {
              onSelectDestination(.bot)
              model.selectThread(thread.id)
            }
          )
        )
      }

      let activeHits = ForgeCommandPaletteLogic.activeFtsHits(query: q, debouncedQuery: debouncedQuery, hits: cachedFtsHits)
      if !activeHits.isEmpty {
        let threadById = Dictionary(
          model.threads.map { ($0.id, $0) },
          uniquingKeysWith: { first, _ in first }
        )
        for hit in activeHits where !seenThreadIds.contains(hit.threadId) {
          seenThreadIds.insert(hit.threadId)
          let snippet = hit.snippet
            .replacingOccurrences(of: "\n", with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
          let botTag = multiBot
            ? threadById[hit.threadId].flatMap {
              botNameById[$0.botId ?? ForgeBotProfile.defaultId]
            }
            : nil
          let snippetTag: String? =
            snippet.isEmpty
            ? nil
            : (snippet.count > 48 ? String(snippet.prefix(48)) + "…" : snippet)
          let combinedTag = [botTag, snippetTag].compactMap { $0 }.filter { !$0.isEmpty }.joined(
            separator: " · ")
          items.append(
            CommandPaletteEntry(
              id: "fts.\(hit.id)",
              section: L10n.t("palette.section.historyHits"),
              symbol: "text.magnifyingglass",
              title: hit.title.isEmpty ? L10n.t("palette.historyChat") : hit.title,
              trailingTag: combinedTag.isEmpty ? nil : combinedTag,
              shortcut: nil,
              statusDot: model.isThreadRunning(hit.threadId) ? .running : .none,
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
            section: L10n.t("palette.section.workspaces"),
            symbol: "folder",
            title: project.displayName,
            trailingTag: project.defaultBranch,
            shortcut: nil,
            statusDot: project.repoId == model.repoId ? .current : .none,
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
              section: L10n.t("palette.section.tasks"),
              symbol: "checklist",
              title: req.title,
              trailingTag: req.projectName ?? req.dimensions.primaryStatusLabel,
              shortcut: nil,
              statusDot: req.actuallyRunning ? .running : .none,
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
            section: L10n.t("palette.section.subsystems"),
            symbol: "square.stack.3d.up",
            title: L10n.t("palette.openSubsystem", sub.title),
            trailingTag: nil,
            shortcut: nil,
            statusDot: .none,
            run: { activeSubsystemId = sub.id }
          )
        )
      }
      if !q.isEmpty {
        let wfMatches = model.workflowCatalog.filter {
          ($0.title?.localizedCaseInsensitiveContains(q) ?? false)
            || ($0.description?.localizedCaseInsensitiveContains(q) ?? false)
            || $0.workflowId.localizedCaseInsensitiveContains(q)
        }
        for wf in wfMatches.prefix(4) {
          let label = (wf.title?.isEmpty == false ? wf.title! : wf.workflowId)
          items.append(
            CommandPaletteEntry(
              id: "wf.\(wf.workflowId)", section: L10n.t("palette.section.workflows"),
              symbol: "point.3.connected.trianglepath.dotted", title: label,
              trailingTag: wf.status, shortcut: nil, statusDot: wf.status == "active" ? .active : .none,
              run: { ForgeWindowRouter.shared.send(.openWorkflowCanvas(wf.workflowId)) }
            )
          )
        }
        let memoryItems = model.knowledgeResult?.items.compactMap { $0 } ?? []
        let memoryMatches = memoryItems.filter {
          $0.memory.canonicalText.localizedCaseInsensitiveContains(q)
            || $0.memory.concepts.contains(where: { $0.localizedCaseInsensitiveContains(q) })
        }
        for item in memoryMatches.prefix(4) {
          let line = item.memory.canonicalText.replacingOccurrences(of: "\n", with: " ").trimmingCharacters(in: .whitespacesAndNewlines)
          let title = line.count > 64 ? String(line.prefix(64)) + "…" : line
          items.append(
            CommandPaletteEntry(
              id: "mem.\(item.memory.id)", section: L10n.t("palette.section.knowledge"),
              symbol: "book.closed", title: title,
              trailingTag: item.memory.tier, shortcut: nil, statusDot: .none,
              run: { ForgeWindowRouter.shared.send(.openKnowledgeMemory(item.memory.id)) }
            )
          )
        }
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
              section: L10n.t("palette.section.navigation"),
              symbol: dest.systemSymbol,
              title: L10n.t("palette.goTo", dest.title),
              trailingTag: nil,
              shortcut: {
                switch dest {
                case .bot: return "⌘1"
                case .requirements: return "⌘2"
                case .workflows: return "⌘3"
                case .project: return "⌘4"
                case .knowledge: return "⌘5"
                case .plugins: return "⌘6"
                case .browser: return "⌘⌥B"
                case .settings: return "⌘,"
                }
              }(),
              statusDot: .none,
              run: {
                onSelectDestination(dest)
              }
            )
          )
        }
      }
    }

    if (category == .all || category == .navigation) && !model.bots.isEmpty {
      let matchingBots = model.bots.filter {
        q.isEmpty
          || $0.name.localizedCaseInsensitiveContains(q)
          || ($0.roleSummary?.localizedCaseInsensitiveContains(q) ?? false)
      }
      let botLimit = q.isEmpty ? 3 : 6
      for bot in matchingBots.prefix(botLimit) {
        items.append(
          CommandPaletteEntry(
            id: "bot.\(bot.id)",
            section: L10n.t("palette.section.yourAssistants"),
            symbol: "sparkles",
            title: bot.name,
            trailingTag: bot.id == model.selectedBotId ? L10n.t("common.current") : bot.roleSummary,
            shortcut: nil,
            statusDot: model.isBotRunning(bot.id) ? .running : (bot.id == model.selectedBotId ? .current : .none),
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
}
