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
  @ObservedObject var model: NativeWorkspace
  let enabledSubsystems: [ForgeExtensionRegistryEntry]
  @Binding var isPresented: Bool
  @Binding var commandQuery: String
  @Binding var activeSubsystemId: String?
  @Binding var settingsTab: SettingsTab
  @Binding var activityFilter: ActivityFilterTab
  @Binding var extensionsTab: ExtensionsHubTab
  let onSelectDestination: (DetaillessDestination) -> Void

  @EnvironmentObject private var appearanceStore: ForgeAppearanceStore
  @Environment(\.forgeTheme) private var theme
  @FocusState private var commandInputFocused: Bool
  @State private var category: CommandPaletteCategory = .all
  @State private var selectedIndex = 0

  var body: some View {
    let q = commandQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let quickActions = buildQuickActions()
    let matchedActions = quickActions.filter {
      q.isEmpty || $0.title.lowercased().contains(q) || $0.keywords.lowercased().contains(q)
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
        .onChange(of: commandQuery) { _ in selectedIndex = 0 }
        .onChange(of: category) { _ in selectedIndex = 0 }
        .padding(.horizontal, 14)
        .frame(height: 46)

        Rectangle()
          .fill(theme.strokes.hairline.color)
          .frame(height: 0.5)

        ForgeScrollView {
          LazyVStack(alignment: .leading, spacing: 2) {
            if entries.isEmpty {
              HStack(spacing: 8) {
                Text("未找到与「\(commandQuery.trimmingCharacters(in: .whitespacesAndNewlines))」匹配的内容。")
                  .font(.system(size: 12))
                  .foregroundStyle(theme.ink.tertiary.color)
                Spacer()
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
                }
              }
            }
          }
          .padding(.horizontal, 8)
          .padding(.vertical, 8)
        }
        .frame(maxHeight: 356)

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
      let matchingThreads = model.threads.filter { thread in
        let visible = thread.hasMessages || thread.isPinned == true
        if !visible { return false }
        if q.isEmpty { return true }
        return thread.title.lowercased().contains(q)
      }
      let threadLimit = category == .chats ? 12 : (q.isEmpty ? 5 : 6)
      for thread in matchingThreads.prefix(threadLimit) {
        let projectTag = thread.repoId.flatMap { rId in
          model.projects.first(where: { $0.repoId == rId })?.displayName
        }
        items.append(
          CommandPaletteEntry(
            id: "thread.\(thread.id)",
            section: q.isEmpty ? "最近对话" : "匹配对话",
            symbol: "bubble.left",
            title: thread.title.isEmpty ? "新对话" : thread.title,
            trailingTag: projectTag,
            shortcut: nil,
            statusDot: thread.isPinned == true
              || (model.busy && thread.id == model.selectedThreadId),
            run: {
              onSelectDestination(.bot)
              model.selectThread(thread.id)
            }
          )
        )
      }
    }

    if category == .all || category == .projects {
      let matchingProjects = model.projects.filter {
        q.isEmpty || $0.displayName.lowercased().contains(q)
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
    }

    if category == .all || category == .navigation {
      let subsystemMatches = enabledSubsystems.filter {
        q.isEmpty || $0.title.lowercased().contains(q) || $0.id.lowercased().contains(q)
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
        q.isEmpty || $0.title.lowercased().contains(q) || $0.rawValue.contains(q)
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
              shortcut: dest == .settings ? "⌘," : nil,
              statusDot: false,
              run: {
                if dest == .browser {
                  NotificationCenter.default.post(name: .forgeToggleBrowserSplit, object: nil)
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

  private func buildQuickActions() -> [(
    keywords: String, symbol: String, title: String, shortcut: String?, run: () -> Void
  )] {
    [
      (
        "新对话 new chat", "square.and.pencil", "新建对话", "⌘N",
        {
          onSelectDestination(.bot)
          if model.thread?.messages.isEmpty != true || !model.draft.isEmpty { model.newThread() }
        }
      ),
      (
        "浏览器 右侧 分屏 网页 browser web /browser", "globe", "打开 / 收起右侧浏览器栏", "⌘⇧B",
        {
          NotificationCenter.default.post(name: .forgeToggleBrowserSplit, object: nil)
        }
      ),
      (
        "新建 浏览器 标签页 browser new tab", "plus.rectangle.on.rectangle", "右侧浏览器 · 新建标签页", nil,
        {
          NotificationCenter.default.post(
            name: .forgeOpenBrowserPane,
            object: ForgeBrowserPaneRequest(action: .open, newTab: true)
          )
        }
      ),
      (
        "全屏 浏览器 browser fullscreen", "arrow.up.left.and.arrow.down.right", "全屏打开内置浏览器", "⌘⌥B",
        {
          onSelectDestination(.browser)
        }
      ),
      (
        "设置 偏好 settings preferences", "gearshape", "打开应用设置", "⌘,",
        { onSelectDestination(.settings) }
      ),
      (
        "工作区 项目 目录 workspace project", "folder", "管理已注册工作区目录", "⌘5",
        { onSelectDestination(.project) }
      ),
      (
        "外观 主题 亮色 暗色 theme", "circle.lefthalf.filled", "切换亮色 / 暗色主题", nil,
        {
          appearanceStore.mode = appearanceStore.mode == .dark ? .light : .dark
        }
      ),
      (
        "定时任务 调度 schedule automation", "clock.arrow.circlepath", "前往 定时任务调度", nil,
        {
          NotificationCenter.default.post(
            name: .forgeOpenAutomationTab, object: AutomationTab.schedules)
        }
      ),
      (
        "组件库 components", "square.grid.2x2", "前往 扩展 · 组件库", nil,
        {
          extensionsTab = .components
          onSelectDestination(.plugins)
        }
      ),
      (
        "子系统管理 subsystems", "square.stack.3d.up", "前往 扩展 · 子系统目录", nil,
        {
          extensionsTab = .subsystems
          onSelectDestination(.plugins)
        }
      ),
      (
        "bot 实例 管理 新建 隔离 切换", "sparkles", "管理 Bot 实例与多 Bot 隔离设置", nil,
        {
          settingsTab = .bot
          onSelectDestination(.settings)
        }
      ),
      (
        "新建 bot create bot", "plus", "新建独立 Bot 实例", nil,
        {
          _ = model.createBot(name: "Bot \(model.bots.count + 1)", mascotStyle: .auraOrb)
          onSelectDestination(.bot)
        }
      ),
      (
        "模型服务 编排 路由 受管密钥 api key routing", "cpu", "前往 模型与路由设置", nil,
        {
          settingsTab = .models
          onSelectDestination(.settings)
        }
      ),
      (
        "连接 凭据库 密钥 管理 vault connections credentials", "key", "打开凭据管理面板", nil,
        {
          NotificationCenter.default.post(name: .forgeOpenCredentialVault, object: nil)
        }
      ),
      (
        "安全扫描 权限 授权策略矩阵 policy security permissions", "checkmark.shield", "前往 权限与安全 / 运行本地安全扫描",
        nil,
        {
          settingsTab = .security
          onSelectDestination(.settings)
          Task { await model.runLocalSecurityScan() }
        }
      ),
      (
        "用量 预算 费用 额度 token usage budget", "chart.bar", "前往 用量与预算设置", nil,
        {
          settingsTab = .usage
          onSelectDestination(.settings)
        }
      ),
      (
        "数据 备份 恢复 灾备 backup restore data", "externaldrive", "前往 数据与全局备份", nil,
        {
          settingsTab = .backup
          onSelectDestination(.settings)
        }
      ),
      (
        "运行环境 诊断 清理 runtime cleanup advanced", "stethoscope", "前往 高级与运行环境诊断", nil,
        {
          settingsTab = .runtime
          onSelectDestination(.settings)
        }
      ),
    ]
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
