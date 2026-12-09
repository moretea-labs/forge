import SwiftUI

enum ForgeCommandPaletteCategory: String, CaseIterable, Identifiable, Equatable {
  case action = "快捷操作"
  case navigation = "页面导航"
  case settings = "系统设置"
  case thread = "最近会话"
  case project = "项目工作区"

  var id: String { rawValue }
}

enum ForgeCommandPaletteAction: Equatable {
  case navigate(DetaillessDestination)
  case openActivityMode(DetaillessActivityMode)
  case openSettingsTab(ForgeSettingsHubTab)
  case selectThread(String)
  case openProject(String)
  case newThread
  case toggleSidebar
  case toggleInspector
  case refreshWorkspace
  case runSecurityScan
  case setAppearance(ForgeAppearanceMode)
}

struct ForgeCommandPaletteItem: Identifiable, Equatable {
  let id: String
  let title: String
  let subtitle: String
  let symbol: String
  let category: ForgeCommandPaletteCategory
  let shortcut: String?
  let keywords: [String]
  let action: ForgeCommandPaletteAction
}

enum ForgeCommandPaletteEngine {
  static func buildItems(
    threads: [ChatThread],
    projects: [ForgeProject],
    query: String
  ) -> [ForgeCommandPaletteItem] {
    let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
    var catalog: [ForgeCommandPaletteItem] = []

    // 1. Quick Actions
    catalog.append(contentsOf: [
      ForgeCommandPaletteItem(
        id: "action.new-thread",
        title: "新建会话",
        subtitle: "在 Bot 中开启新对话或任务委派",
        symbol: "square.and.pencil",
        category: .action,
        shortcut: "⌘N",
        keywords: ["new", "chat", "thread", "bot", "新建", "对话"],
        action: .newThread
      ),
      ForgeCommandPaletteItem(
        id: "action.toggle-sidebar",
        title: "折叠 / 展开左侧导航栏",
        subtitle: "释放更多中间主画布空间",
        symbol: "sidebar.left",
        category: .action,
        shortcut: "⌘\\",
        keywords: ["sidebar", "collapse", "left", "侧栏", "折叠"],
        action: .toggleSidebar
      ),
      ForgeCommandPaletteItem(
        id: "action.toggle-inspector",
        title: "打开 / 关闭右侧检查栏",
        subtitle: "查看改动审查、附件、规划与能力",
        symbol: "sidebar.right",
        category: .action,
        shortcut: "⌘]",
        keywords: ["inspector", "right", "diff", "changes", "右侧", "检查栏"],
        action: .toggleInspector
      ),
      ForgeCommandPaletteItem(
        id: "action.security-scan",
        title: "运行本地安全配置扫描",
        subtitle: "检查高危策略与敏感配置并跳转至授权与安全",
        symbol: "shield.lefthalf.filled",
        category: .action,
        shortcut: nil,
        keywords: ["security", "scan", "audit", "安全", "扫描", "密钥"],
        action: .runSecurityScan
      ),
      ForgeCommandPaletteItem(
        id: "action.refresh",
        title: "刷新项目与运行态",
        subtitle: "重新拉取已注册项目、工作流与待处理请求",
        symbol: "arrow.clockwise",
        category: .action,
        shortcut: "⌘R",
        keywords: ["refresh", "reload", "sync", "刷新"],
        action: .refreshWorkspace
      ),
      ForgeCommandPaletteItem(
        id: "action.theme.light",
        title: "切换为亮色外观",
        subtitle: "Precision Porcelain 亮色主题",
        symbol: "sun.max",
        category: .action,
        shortcut: nil,
        keywords: ["light", "theme", "appearance", "亮色", "外观"],
        action: .setAppearance(.light)
      ),
      ForgeCommandPaletteItem(
        id: "action.theme.dark",
        title: "切换为暗色外观",
        subtitle: "Precision Graphite 暗色主题",
        symbol: "moon.stars",
        category: .action,
        shortcut: nil,
        keywords: ["dark", "theme", "appearance", "暗色", "深色", "外观"],
        action: .setAppearance(.dark)
      ),
    ])

    // 2. Primary & Library Navigation
    catalog.append(contentsOf: [
      ForgeCommandPaletteItem(
        id: "nav.bot",
        title: "前往 Bot 工作台",
        subtitle: "对话委派、代码改动与实时流式输出",
        symbol: "sparkles",
        category: .navigation,
        shortcut: "⌘1",
        keywords: ["bot", "agent", "chat", "对话"],
        action: .navigate(.bot)
      ),
      ForgeCommandPaletteItem(
        id: "nav.activity",
        title: "前往 Activity 实时活动",
        subtitle: "查看运行中任务、待决策与交付进展",
        symbol: "waveform.path.ecg",
        category: .navigation,
        shortcut: "⌘2",
        keywords: ["activity", "live", "running", "活动", "实时"],
        action: .openActivityMode(.live)
      ),
      ForgeCommandPaletteItem(
        id: "nav.workflows",
        title: "前往 Workflows 自动化工作流",
        subtitle: "管理已注册工作流、生命周期启停与蓝图",
        symbol: "square.stack.3d.up",
        category: .navigation,
        shortcut: nil,
        keywords: ["workflow", "automation", "xiaohongshu", "工作流", "自动化", "小红书"],
        action: .openActivityMode(.workflows)
      ),
      ForgeCommandPaletteItem(
        id: "nav.schedules",
        title: "前往定时任务（Schedules）",
        subtitle: "查看与管理周期性定时触发规则",
        symbol: "calendar.badge.clock",
        category: .navigation,
        shortcut: nil,
        keywords: ["schedule", "cron", "timer", "定时", "周期"],
        action: .openActivityMode(.schedules)
      ),
      ForgeCommandPaletteItem(
        id: "nav.project",
        title: "前往 Project 项目中心",
        subtitle: "管理已注册仓库、Requirement 与 Plan",
        symbol: "folder",
        category: .navigation,
        shortcut: "⌘3",
        keywords: ["project", "repo", "requirement", "plan", "项目", "仓库"],
        action: .navigate(.project)
      ),
      ForgeCommandPaletteItem(
        id: "nav.inbox",
        title: "前往 Inbox 收件箱",
        subtitle: "集中审批、确认交付与处理异常请求",
        symbol: "tray",
        category: .navigation,
        shortcut: "⌘4",
        keywords: ["inbox", "approval", "decision", "收件箱", "审批", "待处理"],
        action: .navigate(.inbox)
      ),
      ForgeCommandPaletteItem(
        id: "nav.knowledge",
        title: "前往 Knowledge 知识与资产",
        subtitle: "浏览本地项目资料与远程资产",
        symbol: "books.vertical",
        category: .navigation,
        shortcut: "⌘5",
        keywords: ["knowledge", "assets", "docs", "知识", "资产"],
        action: .navigate(.knowledge)
      ),
      ForgeCommandPaletteItem(
        id: "nav.plugins",
        title: "前往 Plugins 插件与能力",
        subtitle: "管理 MCP 工具、Skills 与扩展能力",
        symbol: "puzzlepiece.extension",
        category: .navigation,
        shortcut: "⌘6",
        keywords: ["plugins", "mcp", "skills", "插件", "能力"],
        action: .navigate(.plugins)
      ),
      ForgeCommandPaletteItem(
        id: "nav.usage",
        title: "前往 Usage 用量统计",
        subtitle: "查看模型 Token 与成本分布",
        symbol: "chart.bar",
        category: .navigation,
        shortcut: "⌘7",
        keywords: ["usage", "tokens", "cost", "用量", "统计"],
        action: .navigate(.usage)
      ),
    ])

    // 3. Settings Categories (Deep-link directly to any of the 6 categories)
    for tab in ForgeSettingsHubTab.allCases {
      catalog.append(
        ForgeCommandPaletteItem(
          id: "settings.\(tab.rawValue)",
          title: "设置 · \(tab.rawValue)",
          subtitle: "\(tab.group.rawValue) — 直达设置分类",
          symbol: tab.symbol,
          category: .settings,
          shortcut: tab == .routingAndModels ? "⌘8" : nil,
          keywords: settingsKeywords(for: tab),
          action: .openSettingsTab(tab)
        )
      )
    }

    // 4. Recent Threads
    let sortedThreads = threads.sorted { $0.updatedAt > $1.updatedAt }
    let threadPool = trimmed.isEmpty ? Array(sortedThreads.prefix(5)) : Array(sortedThreads.prefix(30))
    for thread in threadPool {
      let projectName = projects.first(where: { $0.repoId == thread.repoId })?.label ?? "未绑定项目"
      catalog.append(
        ForgeCommandPaletteItem(
          id: "thread.\(thread.id)",
          title: thread.title,
          subtitle: "会话 · \(projectName)",
          symbol: "bubble.left",
          category: .thread,
          shortcut: nil,
          keywords: [thread.title, projectName, thread.id],
          action: .selectThread(thread.id)
        )
      )
    }

    // 5. Projects
    let projectPool = trimmed.isEmpty ? Array(projects.prefix(4)) : projects
    for project in projectPool {
      catalog.append(
        ForgeCommandPaletteItem(
          id: "project.\(project.repoId)",
          title: project.label,
          subtitle: project.localRoot ?? project.defaultBranch ?? project.repoId,
          symbol: "folder",
          category: .project,
          shortcut: nil,
          keywords: [project.label, project.displayName, project.localRoot ?? "", project.repoId],
          action: .openProject(project.repoId)
        )
      )
    }

    if trimmed.isEmpty {
      return catalog
    }

    let lowered = trimmed.lowercased()
    return catalog
      .compactMap { item -> (ForgeCommandPaletteItem, Int)? in
        let score = matchScore(item: item, query: lowered)
        return score > 0 ? (item, score) : nil
      }
      .sorted { lhs, rhs in
        if lhs.1 != rhs.1 { return lhs.1 > rhs.1 }
        return lhs.0.title.localizedStandardCompare(rhs.0.title) == .orderedAscending
      }
      .map(\.0)
  }

  private static func matchScore(item: ForgeCommandPaletteItem, query: String) -> Int {
    let title = item.title.lowercased()
    if title == query { return 100 }
    if title.hasPrefix(query) { return 85 }
    if title.contains(query) { return 70 }
    let subtitle = item.subtitle.lowercased()
    if subtitle.contains(query) { return 50 }
    for keyword in item.keywords {
      let kw = keyword.lowercased()
      if kw == query { return 80 }
      if kw.hasPrefix(query) { return 65 }
      if kw.contains(query) { return 45 }
    }
    return 0
  }

  private static func settingsKeywords(for tab: ForgeSettingsHubTab) -> [String] {
    switch tab {
    case .appearanceAndPreferences:
      return ["appearance", "theme", "layout", "shortcut", "外观", "主题", "布局", "快捷键"]
    case .routingAndModels:
      return ["model", "provider", "api", "openai", "anthropic", "模型", "路由"]
    case .computerAndPermissions:
      return ["computer", "accessibility", "screen", "permission", "macos", "辅助功能", "录屏", "权限"]
    case .credentials:
      return ["credential", "vault", "secret", "key", "token", "凭据", "密钥", "托管"]
    case .authorizations:
      return ["authorization", "policy", "autologin", "security", "scan", "授权", "自动登录", "安全"]
    case .runtimeAndConnections:
      return ["runtime", "mcp", "connection", "daemon", "运行时", "连接"]
    }
  }
}

/// Global Command Palette (`⌘K`) overlay styled with Canvas-on-Glass tokens.
struct ForgeCommandPaletteOverlay: View {
  @ObservedObject var model: NativeWorkspace
  @Binding var isPresented: Bool
  let onExecute: (ForgeCommandPaletteAction) -> Void

  @State private var query = ""
  @State private var selectedIndex = 0
  @FocusState private var searchFocused: Bool
  @Environment(\.forgeTheme) private var theme

  private var items: [ForgeCommandPaletteItem] {
    ForgeCommandPaletteEngine.buildItems(
      threads: model.threads,
      projects: model.projects,
      query: query
    )
  }

  var body: some View {
    ZStack {
      Color.black.opacity(0.24)
        .ignoresSafeArea()
        .onTapGesture { dismiss() }

      VStack(spacing: 0) {
        // Search Input Header
        HStack(spacing: 10) {
          Image(systemName: "magnifyingglass")
            .font(.system(size: 13.5, weight: .medium))
            .foregroundStyle(theme.ink.secondary.color)
          TextField("搜索页面、设置分类、会话、项目或快捷操作…", text: $query)
            .focused($searchFocused)
            .textFieldStyle(.plain)
            .font(.system(size: 13.5))
            .foregroundStyle(theme.ink.primary.color)
            .onSubmit { executeSelected() }
            .onExitCommand { dismiss() }
            .onMoveCommand { direction in
              moveSelection(direction)
            }
            .accessibilityIdentifier("forge.command.palette.input")

          if !query.isEmpty {
            Button {
              query = ""
              selectedIndex = 0
            } label: {
              Image(systemName: "xmark.circle.fill")
                .font(.system(size: 12))
                .foregroundStyle(theme.ink.tertiary.color)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("清除搜索词")
          }

          Text("ESC")
            .font(.system(size: 9.5, weight: .medium, design: .monospaced))
            .foregroundStyle(theme.ink.tertiary.color)
            .padding(.horizontal, 6)
            .padding(.vertical, 2.5)
            .background(
              theme.surfaces.cardElevated.color,
              in: RoundedRectangle(cornerRadius: 5, style: .continuous)
            )
        }
        .padding(.horizontal, 16)
        .frame(height: 48)

        Rectangle()
          .fill(theme.strokes.hairline.color)
          .frame(height: 0.5)

        // Results List
        if items.isEmpty {
          VStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
              .font(.system(size: 18))
              .foregroundStyle(theme.ink.tertiary.color)
            Text("没有找到匹配「\(query)」的结果")
              .font(.system(size: 12.5, weight: .medium))
              .foregroundStyle(theme.ink.secondary.color)
          }
          .frame(maxWidth: .infinity)
          .frame(height: 160)
        } else {
          ScrollViewReader { proxy in
            ScrollView {
              LazyVStack(alignment: .leading, spacing: 2) {
                ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                  if index == 0 || items[index - 1].category != item.category {
                    Text(item.category.rawValue)
                      .font(.system(size: 10, weight: .semibold))
                      .foregroundStyle(theme.ink.tertiary.color)
                      .padding(.horizontal, 12)
                      .padding(.top, index == 0 ? 8 : 12)
                      .padding(.bottom, 3)
                  }
                  paletteRow(item: item, index: index)
                    .id(item.id)
                }
              }
              .padding(.horizontal, 8)
              .padding(.bottom, 10)
            }
            .frame(maxHeight: 340)
            .onChange(of: selectedIndex) { newIndex in
              if items.indices.contains(newIndex) {
                proxy.scrollTo(items[newIndex].id, anchor: .center)
              }
            }
          }
        }

        Rectangle()
          .fill(theme.strokes.hairline.color)
          .frame(height: 0.5)

        // Footer Hints
        HStack(spacing: 14) {
          hintPill("↑↓", "选择")
          hintPill("↵", "执行")
          hintPill("ESC", "关闭")
          Spacer()
          Text("\(items.count) 项可用")
            .font(.system(size: 10.5).monospacedDigit())
            .foregroundStyle(theme.ink.tertiary.color)
        }
        .padding(.horizontal, 14)
        .frame(height: 32)
      }
      .frame(width: 540)
      .background(
        theme.surfaces.canvasOpaque.color,
        in: RoundedRectangle(cornerRadius: 14, style: .continuous)
      )
      .overlay {
        RoundedRectangle(cornerRadius: 14, style: .continuous)
          .strokeBorder(theme.strokes.cardBorder.color, lineWidth: 1)
      }
      .shadow(color: Color.black.opacity(0.18), radius: 28, x: 0, y: 12)
      .padding(.top, 56)
      .frame(maxHeight: .infinity, alignment: .top)
    }
    .onAppear {
      query = ""
      selectedIndex = 0
      DispatchQueue.main.async {
        searchFocused = true
      }
    }
    .onChange(of: query) { _ in
      selectedIndex = 0
    }
    .accessibilityIdentifier("forge.command.palette")
  }

  private func paletteRow(item: ForgeCommandPaletteItem, index: Int) -> some View {
    let isSelected = index == selectedIndex
    return Button {
      selectedIndex = index
      execute(item)
    } label: {
      HStack(spacing: 10) {
        Image(systemName: item.symbol)
          .font(.system(size: 12.5, weight: isSelected ? .semibold : .regular))
          .foregroundStyle(isSelected ? theme.semantic.accent.color : theme.ink.secondary.color)
          .frame(width: 20)

        VStack(alignment: .leading, spacing: 1.5) {
          Text(item.title)
            .font(.system(size: 12.5, weight: isSelected ? .semibold : .medium))
            .foregroundStyle(theme.ink.primary.color)
            .lineLimit(1)
          Text(item.subtitle)
            .font(.system(size: 11))
            .foregroundStyle(theme.ink.secondary.color)
            .lineLimit(1)
            .truncationMode(.middle)
        }

        Spacer(minLength: 8)

        if let shortcut = item.shortcut {
          Text(shortcut)
            .font(.system(size: 10, weight: .medium, design: .monospaced))
            .foregroundStyle(theme.ink.secondary.color)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(
              theme.surfaces.cardElevated.color,
              in: RoundedRectangle(cornerRadius: 5, style: .continuous)
            )
        }
      }
      .padding(.horizontal, 10)
      .padding(.vertical, 7)
      .background(
        isSelected ? theme.surfaces.sidebarSelection.color : .clear,
        in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
      )
      .contentShape(RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous))
    }
    .buttonStyle(.plain)
    .onHover { hovering in
      if hovering { selectedIndex = index }
    }
  }

  private func hintPill(_ key: String, _ label: String) -> some View {
    HStack(spacing: 4) {
      Text(key)
        .font(.system(size: 9.5, weight: .medium, design: .monospaced))
        .foregroundStyle(theme.ink.secondary.color)
        .padding(.horizontal, 5)
        .padding(.vertical, 1.5)
        .background(
          theme.surfaces.cardElevated.color,
          in: RoundedRectangle(cornerRadius: 4, style: .continuous)
        )
      Text(label)
        .font(.system(size: 10.5))
        .foregroundStyle(theme.ink.tertiary.color)
    }
  }

  private func moveSelection(_ direction: MoveCommandDirection) {
    guard !items.isEmpty else { return }
    switch direction {
    case .down:
      selectedIndex = (selectedIndex + 1) % items.count
    case .up:
      selectedIndex = (selectedIndex - 1 + items.count) % items.count
    default:
      break
    }
  }

  private func executeSelected() {
    guard items.indices.contains(selectedIndex) else { return }
    execute(items[selectedIndex])
  }

  private func execute(_ item: ForgeCommandPaletteItem) {
    dismiss()
    onExecute(item.action)
  }

  private func dismiss() {
    isPresented = false
  }
}
