import ForgeExtensionHost
import SwiftUI

extension ForgeCommandPaletteOverlay {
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
        let visible = thread.hasMessages || thread.isPinned == true || model.isThreadRunning(thread.id)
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
            statusDot: thread.isPinned == true || model.isThreadRunning(thread.id),
            run: {
              onSelectDestination(.bot)
              model.selectThread(thread.id)
            }
          )
        )
      }

      if !q.isEmpty, debouncedQuery == q {
        for hit in cachedFtsHits where !seenThreadIds.contains(hit.threadId) {
          seenThreadIds.insert(hit.threadId)
          let snippet = hit.snippet
            .replacingOccurrences(of: "\n", with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
          items.append(
            CommandPaletteEntry(
              id: "fts.\(hit.id)",
              section: L10n.t("palette.section.historyHits"),
              symbol: "text.magnifyingglass",
              title: hit.title.isEmpty ? L10n.t("palette.historyChat") : hit.title,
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
            section: L10n.t("palette.section.workspaces"),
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
              section: L10n.t("palette.section.tasks"),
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
            section: L10n.t("palette.section.subsystems"),
            symbol: "square.stack.3d.up",
            title: L10n.t("palette.openSubsystem", sub.title),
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
                case .browser: return "⌘⇧B"
                case .settings: return "⌘,"
                }
              }(),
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
            statusDot: bot.id == model.selectedBotId || model.isBotRunning(bot.id),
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
