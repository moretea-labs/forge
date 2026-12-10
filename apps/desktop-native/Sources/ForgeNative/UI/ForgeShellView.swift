import AppKit
import ForgeExtensionHost
import SwiftUI
import UniformTypeIdentifiers

/// Single-router Canvas-on-Glass desktop shell.
/// One navigation state (`destination`), optional direct Subsystem host (`activeSubsystemId`),
/// one translucent sidebar, one 44pt unified canvas surface.
struct ForgeShellView: View {
  @ObservedObject var model: NativeWorkspace
  @ObservedObject private var extensionHost: ForgeExtensionHostCoordinator
  @EnvironmentObject private var appearanceStore: ForgeAppearanceStore
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  @SceneStorage("forge.v3.destination") private var destinationRaw = DetaillessDestination.bot
    .rawValue
  @SceneStorage("forge.v3.libraryExpanded") private var libraryExpanded = false
  @State private var activeSubsystemId: String?
  @State private var settingsTab: SettingsTab = .general
  @State private var activityFilter: ActivityFilterTab = .all
  @State private var selectedActivityItemId: String?
  @State private var extensionsTab: ExtensionsHubTab = .plugins
  @State private var sidebarCollapsed = false
  @State private var inspectorVisible = false
  @State private var commandPaletteShown = false
  @State private var commandQuery = ""
  @FocusState private var commandInputFocused: Bool
  @State private var renamingThreadId: String?
  @State private var renameDraft = ""
  @State private var noticePopoverShown = false

  init(model: NativeWorkspace) {
    self._model = ObservedObject(wrappedValue: model)
    self._extensionHost = ObservedObject(wrappedValue: model.extensionHost)
  }

  private var destination: DetaillessDestination {
    DetaillessDestination(rawValue: destinationRaw) ?? .bot
  }

  private var runningCount: Int {
    model.planningAutopilotStatuses.values.filter { $0.runtimeActive }.count
  }

  private var pendingInboxCount: Int {
    DetaillessInboxProjectionEngine.build(from: model.relevantUserRequests).count
  }

  private var enabledSubsystems: [ForgeExtensionRegistryEntry] {
    extensionHost.entries.filter { $0.kind == .subsystem && $0.enabled }
  }

  var body: some View {
    HStack(spacing: 0) {
      if !sidebarCollapsed {
        sidebarColumn
          .frame(width: 244)
          .forgeSidebarGlass(theme: theme)
          .transition(reduceMotion ? .identity : .move(edge: .leading).combined(with: .opacity))
      }

      destinationSurface
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }
    .forgeWindowMaterial(theme: theme)
    .toolbarBackground(.hidden, for: .windowToolbar)
    .toolbar(.hidden, for: .windowToolbar)
    .task {
      await model.refreshExtensionCatalog()
    }
    .onReceive(NotificationCenter.default.publisher(for: .forgeNavigateDestination)) { note in
      guard let next = note.object as? DetaillessDestination else { return }
      selectDestination(next)
    }
    .onReceive(NotificationCenter.default.publisher(for: .forgeOpenSettingsTab)) { note in
      if let target = note.object as? SettingsTab {
        settingsTab = target
      }
      selectDestination(.settings)
    }
    .onReceive(NotificationCenter.default.publisher(for: .forgeOpenActivityMode)) { note in
      if let target = note.object as? ActivityFilterTab {
        activityFilter = target
      }
      selectDestination(.activity)
    }
    .onReceive(NotificationCenter.default.publisher(for: .forgeOpenActivityItem)) { note in
      if let itemId = note.object as? String, !itemId.isEmpty {
        activityFilter = .all
        selectedActivityItemId = itemId
      }
      selectDestination(.activity)
    }
    .onReceive(NotificationCenter.default.publisher(for: .forgeOpenExtensionsTab)) { note in
      if let target = note.object as? ExtensionsHubTab {
        extensionsTab = target
      }
      selectDestination(.plugins)
    }
    .onReceive(NotificationCenter.default.publisher(for: .forgeOpenSubsystem)) { note in
      guard let id = note.object as? String else { return }
      activeSubsystemId = id
    }
    .onReceive(NotificationCenter.default.publisher(for: .forgeToggleSidebar)) { _ in
      withAnimation(reduceMotion ? nil : .easeOut(duration: 0.14)) {
        sidebarCollapsed.toggle()
      }
    }
    .onReceive(NotificationCenter.default.publisher(for: .forgeToggleInspector)) { _ in
      if destination != .bot || activeSubsystemId != nil {
        selectDestination(.bot)
      }
      withAnimation(reduceMotion ? nil : .easeOut(duration: 0.14)) {
        inspectorVisible.toggle()
      }
    }
    .onReceive(NotificationCenter.default.publisher(for: .forgeToggleCommandPalette)) { _ in
      withAnimation(reduceMotion ? nil : .easeOut(duration: 0.12)) {
        commandPaletteShown.toggle()
        if commandPaletteShown { commandQuery = "" }
      }
    }
    .overlay {
      if commandPaletteShown {
        commandPaletteOverlay
      }
    }
  }

  private func selectDestination(_ next: DetaillessDestination) {
    activeSubsystemId = nil
    destinationRaw = next.rawValue
    switch next {
    case .bot:
      if model.page != .agent { model.page = .agent }
    case .activity:
      if model.page != .requirement { model.page = .requirement }
      Task {
        await model.loadPage()
        await model.refreshPlanningAutopilotStatuses()
      }
    case .project:
      if model.page != .requirement { model.page = .requirement }
      Task {
        await model.loadPage()
        await model.refreshPlanningAutopilotStatuses()
      }
    case .inbox:
      Task { await model.loadUserRequests() }
    case .workflows:
      Task { await model.loadWorkflowGovernance() }
    case .knowledge:
      if model.page != .knowledge { model.page = .knowledge }
      Task { await model.searchKnowledge() }
    case .plugins:
      if model.page != .plugins { model.page = .plugins }
      Task {
        await model.loadPluginsPage()
        await model.refreshExtensionCatalog()
      }
    case .usage:
      if model.page != .usage { model.page = .usage }
    case .settings:
      if model.page != .settings { model.page = .settings }
    }
  }

  @ViewBuilder
  private var destinationSurface: some View {
    if let subsystemId = activeSubsystemId {
      SubsystemDirectWorkspaceView(
        model: model,
        subsystemId: subsystemId,
        sidebarCollapsed: $sidebarCollapsed,
        onClose: {
          activeSubsystemId = nil
          extensionsTab = .subsystems
          selectDestination(.plugins)
        }
      )
    } else {
      switch destination {
      case .bot:
        BotWorkspaceView(
          model: model,
          sidebarCollapsed: $sidebarCollapsed,
          inspectorVisible: $inspectorVisible
        )
      case .activity:
        ActivityWorkspaceView(
          model: model,
          sidebarCollapsed: $sidebarCollapsed,
          filter: $activityFilter,
          selectedItemId: $selectedActivityItemId,
          onContinueInBot: { prompt in
            selectDestination(.bot)
            model.draft = prompt
          }
        )
      case .project:
        ProjectWorkspaceView(
          model: model,
          sidebarCollapsed: $sidebarCollapsed,
          onAddLocalProject: chooseLocalProjectFolder,
          onContinueInBot: { prompt in
            selectDestination(.bot)
            model.draft = prompt
          }
        )
      case .inbox:
        InboxWorkspaceView(
          model: model,
          sidebarCollapsed: $sidebarCollapsed,
          onContinueInBot: { prompt in
            selectDestination(.bot)
            if !prompt.isEmpty { model.draft = prompt }
          }
        )
      case .workflows:
        WorkflowsWorkspaceView(
          model: model,
          sidebarCollapsed: $sidebarCollapsed,
          onContinueInBot: { prompt in
            selectDestination(.bot)
            model.draft = prompt
          }
        )
      case .knowledge:
        KnowledgeWorkspaceView(
          model: model,
          sidebarCollapsed: $sidebarCollapsed,
          onUseInBot: { memory in
            model.useKnowledgeInCurrentConversation(memory)
            selectDestination(.bot)
          }
        )
      case .plugins:
        ExtensionsWorkspaceView(
          model: model,
          sidebarCollapsed: $sidebarCollapsed,
          tab: $extensionsTab
        )
      case .usage:
        UsageWorkspaceView(model: model, sidebarCollapsed: $sidebarCollapsed)
      case .settings:
        SettingsWorkspaceView(
          model: model,
          sidebarCollapsed: $sidebarCollapsed,
          tab: $settingsTab
        )
      }
    }
  }

  // MARK: - Sidebar

  private var sidebarColumn: some View {
    VStack(alignment: .leading, spacing: 0) {
      // Top spacing clears macOS traffic lights cleanly
      HStack(spacing: 8) {
        Spacer(minLength: 62)
        Button {
          withAnimation(reduceMotion ? nil : .easeOut(duration: 0.12)) {
            commandQuery = ""
            commandPaletteShown = true
          }
        } label: {
          HStack(spacing: 4) {
            Image(systemName: "magnifyingglass")
              .font(.system(size: 10.5, weight: .medium))
            Text("⌘K")
              .font(.system(size: 10, weight: .medium, design: .monospaced))
          }
          .foregroundStyle(theme.ink.secondary.color)
          .padding(.horizontal, 7)
          .frame(height: 24)
          .background(
            theme.surfaces.sidebarHover.color,
            in: RoundedRectangle(cornerRadius: 6, style: .continuous)
          )
        }
        .buttonStyle(.plain)
        .help("打开命令面板 (⌘K)")

        ForgeFlatIconButton(
          systemName: "square.and.pencil",
          helpText: "新对话 (⌘N)"
        ) {
          selectDestination(.bot)
          model.newThread()
        }
      }
      .padding(.horizontal, 10)
      .frame(height: 44)

      // Core daily workspace (5) + active Subsystems + collapsible Library (3)
      let showLibrary = libraryExpanded || DetaillessDestination.libraryCases.contains(destination)
      VStack(alignment: .leading, spacing: 2) {
        ForEach(DetaillessDestination.primaryCases) { item in
          DetaillessSidebarRow(
            destination: item,
            selected: activeSubsystemId == nil && destination == item,
            badgeCount: item == .inbox ? pendingInboxCount : 0,
            activeDot: item == .activity && runningCount > 0
          ) {
            selectDestination(item)
          }
        }

        if !enabledSubsystems.isEmpty {
          HStack {
            Text("子系统")
              .font(.system(size: 10.5, weight: .semibold))
              .foregroundStyle(theme.ink.tertiary.color)
            Spacer()
            if enabledSubsystems.count > 4 {
              Button("全部") {
                extensionsTab = .subsystems
                selectDestination(.plugins)
              }
              .buttonStyle(.forgeGhost)
            }
          }
          .padding(.horizontal, 10)
          .padding(.top, 10)
          .padding(.bottom, 2)

          ForEach(enabledSubsystems.prefix(4), id: \.id) { sub in
            let isSelected = activeSubsystemId == sub.id
            Button {
              activeSubsystemId = sub.id
            } label: {
              HStack(spacing: 9) {
                Image(systemName: "square.stack.3d.up")
                  .font(.system(size: 12, weight: isSelected ? .semibold : .regular))
                  .foregroundStyle(
                    isSelected ? theme.semantic.accent.color : theme.ink.secondary.color
                  )
                  .frame(width: 18)
                Text(sub.title)
                  .font(.system(size: 12.5, weight: isSelected ? .semibold : .regular))
                  .foregroundStyle(isSelected ? theme.ink.primary.color : theme.ink.secondary.color)
                  .lineLimit(1)
                Spacer(minLength: 4)
              }
              .padding(.horizontal, 10)
              .frame(height: 28)
              .background(
                isSelected ? theme.surfaces.sidebarSelection.color : .clear,
                in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
              )
              .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .forgeHoverFill(cornerRadius: theme.radii.control)
          }
        }

        Button {
          withAnimation(reduceMotion ? nil : .easeOut(duration: 0.14)) {
            libraryExpanded.toggle()
          }
        } label: {
          HStack(spacing: 4) {
            Image(systemName: showLibrary ? "chevron.down" : "chevron.right")
              .font(.system(size: 8.5, weight: .semibold))
              .foregroundStyle(theme.ink.tertiary.color)
              .frame(width: 10)
            Text("更多资源")
              .font(.system(size: 10.5, weight: .semibold))
              .foregroundStyle(theme.ink.tertiary.color)
            Spacer()
          }
          .padding(.horizontal, 10)
          .padding(.top, 10)
          .padding(.bottom, 2)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)

        if showLibrary {
          ForEach(DetaillessDestination.libraryCases) { item in
            DetaillessSidebarRow(
              destination: item,
              selected: activeSubsystemId == nil && destination == item
            ) {
              selectDestination(item)
            }
          }
        }
      }
      .padding(.horizontal, 8)
      .padding(.bottom, 8)

      Rectangle()
        .fill(theme.strokes.hairline.color)
        .frame(height: 0.5)
        .padding(.horizontal, 10)

      // Contextual middle section: projects on 项目, recent threads otherwise
      sidebarContextList
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)

      Rectangle()
        .fill(theme.strokes.hairline.color)
        .frame(height: 0.5)
        .padding(.horizontal, 10)

      // Pinned Settings footer + optional error dot
      HStack(spacing: 6) {
        DetaillessSidebarRow(
          destination: .settings,
          selected: activeSubsystemId == nil && destination == .settings
        ) {
          selectDestination(.settings)
        }
        if model.error != nil {
          Button {
            noticePopoverShown.toggle()
          } label: {
            Circle()
              .fill(theme.semantic.decision.color)
              .frame(width: 8, height: 8)
              .frame(width: 24, height: 24)
              .forgeHoverFill(cornerRadius: 6)
          }
          .buttonStyle(.plain)
          .help("查看提醒")
          .popover(isPresented: $noticePopoverShown, arrowEdge: .trailing) {
            VStack(alignment: .leading, spacing: 8) {
              Text("工作区提醒")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(theme.ink.primary.color)
              Text(model.error ?? "")
                .font(.system(size: 11.5))
                .foregroundStyle(theme.ink.secondary.color)
                .fixedSize(horizontal: false, vertical: true)
              HStack {
                Spacer()
                Button("清除") {
                  model.error = nil
                  noticePopoverShown = false
                }
                .buttonStyle(.forgeGhost)
              }
            }
            .padding(12)
            .frame(width: 260)
          }
        }
      }
      .padding(.horizontal, 8)
      .padding(.vertical, 8)
    }
    .accessibilityIdentifier("forge.shell.sidebar")
  }

  @ViewBuilder
  private var sidebarContextList: some View {
    if destination == .project && activeSubsystemId == nil {
      VStack(alignment: .leading, spacing: 4) {
        HStack {
          Text("已注册工作区")
            .font(.system(size: 10.5, weight: .semibold))
            .foregroundStyle(theme.ink.tertiary.color)
          Spacer()
          Button {
            chooseLocalProjectFolder()
          } label: {
            Image(systemName: "plus")
              .font(.system(size: 10.5, weight: .medium))
              .foregroundStyle(theme.ink.secondary.color)
              .frame(width: 22, height: 22)
              .forgeHoverFill(cornerRadius: 5)
          }
          .buttonStyle(.plain)
          .help("添加本地工作区")
        }
        .padding(.horizontal, 12)
        .padding(.top, 8)

        ScrollView {
          LazyVStack(spacing: 2) {
            ForEach(model.projects) { project in
              let isSelected = project.repoId == model.repoId
              Button {
                model.openProject(project.repoId)
              } label: {
                HStack(spacing: 7) {
                  Image(systemName: isSelected ? "folder.fill" : "folder")
                    .font(.system(size: 11))
                    .foregroundStyle(
                      isSelected ? theme.semantic.accent.color : theme.ink.secondary.color
                    )
                    .frame(width: 14)
                  Text(project.displayName)
                    .font(.system(size: 12, weight: isSelected ? .medium : .regular))
                    .foregroundStyle(
                      isSelected ? theme.ink.primary.color : theme.ink.secondary.color
                    )
                    .lineLimit(1)
                  Spacer(minLength: 0)
                }
                .padding(.horizontal, 10)
                .frame(height: 28)
                .background(
                  isSelected ? theme.surfaces.sidebarSelection.color : .clear,
                  in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                )
                .contentShape(Rectangle())
              }
              .buttonStyle(.plain)
              .forgeHoverFill(cornerRadius: 7)
            }
          }
          .padding(.horizontal, 8)
          .padding(.vertical, 4)
        }
      }
    } else {
      VStack(alignment: .leading, spacing: 4) {
        HStack {
          Text("最近对话")
            .font(.system(size: 10.5, weight: .semibold))
            .foregroundStyle(theme.ink.tertiary.color)
          Spacer()
        }
        .padding(.horizontal, 12)
        .padding(.top, 8)

        ScrollView {
          LazyVStack(spacing: 2) {
            if model.threads.isEmpty {
              Text("暂无历史对话")
                .font(.system(size: 11.5))
                .foregroundStyle(theme.ink.tertiary.color)
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            ForEach(model.threads.prefix(24)) { item in
              let isSelected =
                activeSubsystemId == nil && destination == .bot && item.id == model.selectedThreadId
              let isThreadBusy = model.busy && item.id == model.selectedThreadId
              if renamingThreadId == item.id {
                TextField("输入对话标题…", text: $renameDraft)
                  .textFieldStyle(.plain)
                  .font(.system(size: 12))
                  .foregroundStyle(theme.ink.primary.color)
                  .padding(.horizontal, 10)
                  .frame(height: 28)
                  .background(
                    theme.surfaces.input.color,
                    in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                  )
                  .onSubmit {
                    model.renameThread(item.id, to: renameDraft)
                    renamingThreadId = nil
                  }
                  .onExitCommand {
                    renamingThreadId = nil
                  }
              } else {
                Button {
                  selectDestination(.bot)
                  model.selectThread(item.id)
                } label: {
                  HStack(spacing: 6) {
                    if isThreadBusy {
                      ForgeStatusDot(status: .running, size: 6)
                    }
                    Text(item.title.isEmpty ? "新对话" : item.title)
                      .font(.system(size: 12, weight: isSelected ? .medium : .regular))
                      .foregroundStyle(
                        isSelected ? theme.ink.primary.color : theme.ink.secondary.color
                      )
                      .lineLimit(1)
                    Spacer(minLength: 4)
                    if !item.messages.isEmpty {
                      Text("\(item.messages.count)")
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundStyle(theme.ink.tertiary.color)
                    }
                  }
                  .padding(.horizontal, 10)
                  .frame(height: 28)
                  .background(
                    isSelected ? theme.surfaces.sidebarSelection.color : .clear,
                    in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                  )
                  .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .forgeHoverFill(cornerRadius: 7)
                .contextMenu {
                  Button("重命名对话") {
                    renameDraft = item.title
                    renamingThreadId = item.id
                  }
                  Button("导出 Markdown…") {
                    exportThreadMarkdown(item)
                  }
                  Divider()
                  Button("删除对话", role: .destructive) {
                    model.deleteThread(item.id)
                  }
                }
              }
            }
          }
          .padding(.horizontal, 8)
          .padding(.vertical, 4)
        }
      }
    }
  }

  // MARK: - Command Palette (⌘K)

  private var commandPaletteOverlay: some View {
    let q = commandQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let navMatches = DetaillessDestination.allCases.filter {
      q.isEmpty || $0.title.lowercased().contains(q) || $0.rawValue.contains(q)
    }
    let subsystemMatches = enabledSubsystems.filter {
      q.isEmpty || $0.title.lowercased().contains(q) || $0.id.lowercased().contains(q)
    }
    let threadMatches = model.threads.filter {
      !q.isEmpty && $0.title.lowercased().contains(q)
    }.prefix(6)
    let projectMatches = model.projects.filter {
      !q.isEmpty && $0.displayName.lowercased().contains(q)
    }.prefix(5)
    let quickActions: [(keywords: String, symbol: String, title: String, run: () -> Void)] = [
      (
        "新对话 new chat", "square.and.pencil", "新建对话",
        {
          selectDestination(.bot)
          model.newThread()
        }
      ),
      (
        "定时任务 调度 schedule", "clock.arrow.circlepath", "前往 定时任务调度",
        {
          activityFilter = .schedules
          selectDestination(.activity)
        }
      ),
      (
        "组件库 components", "square.grid.2x2", "前往 扩展 · 组件库",
        {
          extensionsTab = .components
          selectDestination(.plugins)
        }
      ),
      (
        "子系统管理 subsystems", "square.stack.3d.up", "前往 扩展 · 子系统目录",
        {
          extensionsTab = .subsystems
          selectDestination(.plugins)
        }
      ),
      (
        "工作区 项目 目录 workspace project", "folder", "管理已注册工作区目录",
        {
          selectDestination(.project)
        }
      ),
      (
        "模型服务 编排 路由 受管密钥 api key routing", "cpu", "前往 模型服务、编排路由与受管密钥",
        {
          settingsTab = .models
          selectDestination(.settings)
        }
      ),
      (
        "凭据库 密钥 vault", "key", "前往 代理凭据与密钥库",
        {
          settingsTab = .credentials
          selectDestination(.settings)
        }
      ),
      (
        "安全扫描 授权策略矩阵 policy security", "shield.lefthalf.filled", "前往 授权策略矩阵 / 运行本地安全扫描",
        {
          settingsTab = .security
          selectDestination(.settings)
          Task { await model.runLocalSecurityScan() }
        }
      ),
      (
        "运行环境 诊断 清理 runtime cleanup", "stethoscope", "前往 运行环境、诊断与清理",
        {
          settingsTab = .runtime
          selectDestination(.settings)
        }
      ),
      (
        "外观 主题 亮色 暗色 theme", "circle.lefthalf.filled", "切换亮色 / 暗色主题",
        {
          appearanceStore.mode = appearanceStore.mode == .dark ? .light : .dark
        }
      ),
    ]
    let matchedActions = quickActions.filter {
      q.isEmpty || $0.title.lowercased().contains(q) || $0.keywords.lowercased().contains(q)
    }
    let hasAnyMatch =
      !subsystemMatches.isEmpty || !navMatches.isEmpty || !threadMatches.isEmpty
      || !projectMatches.isEmpty || !matchedActions.isEmpty

    return ZStack(alignment: .top) {
      Color.black.opacity(theme.isDark ? 0.45 : 0.18)
        .ignoresSafeArea()
        .onTapGesture { commandPaletteShown = false }

      VStack(spacing: 0) {
        HStack(spacing: 8) {
          Image(systemName: "magnifyingglass")
            .font(.system(size: 13))
            .foregroundStyle(theme.ink.tertiary.color)
          TextField("跳转页面、子系统、对话、工作区或快捷操作…", text: $commandQuery)
            .textFieldStyle(.plain)
            .font(.system(size: 13))
            .foregroundStyle(theme.ink.primary.color)
            .focused($commandInputFocused)
            .onExitCommand { commandPaletteShown = false }
            .onSubmit {
              if let firstSub = subsystemMatches.first {
                activeSubsystemId = firstSub.id
                commandPaletteShown = false
              } else if let firstNav = navMatches.first {
                selectDestination(firstNav)
                commandPaletteShown = false
              } else if let firstThread = threadMatches.first {
                selectDestination(.bot)
                model.selectThread(firstThread.id)
                commandPaletteShown = false
              } else if let firstProj = projectMatches.first {
                model.openProject(firstProj.repoId)
                selectDestination(.project)
                commandPaletteShown = false
              } else if let firstAction = matchedActions.first {
                firstAction.run()
                commandPaletteShown = false
              }
            }
          Button {
            commandPaletteShown = false
          } label: {
            Image(systemName: "xmark")
              .font(.system(size: 10.5, weight: .medium))
              .foregroundStyle(theme.ink.tertiary.color)
              .frame(width: 22, height: 22)
          }
          .buttonStyle(.plain)
        }
        .onAppear {
          commandInputFocused = true
        }
        .padding(.horizontal, 14)
        .frame(height: 44)

        Rectangle()
          .fill(theme.strokes.hairline.color)
          .frame(height: 0.5)

        ScrollView {
          VStack(alignment: .leading, spacing: 6) {
            if !subsystemMatches.isEmpty {
              paletteSectionLabel("子系统")
              ForEach(subsystemMatches, id: \.id) { sub in
                paletteRow(symbol: "square.stack.3d.up", title: "打开子系统 · \(sub.title)") {
                  activeSubsystemId = sub.id
                  commandPaletteShown = false
                }
              }
            }

            if !navMatches.isEmpty {
              paletteSectionLabel("导航")
              ForEach(navMatches) { dest in
                paletteRow(symbol: dest.systemSymbol, title: "前往 \(dest.title)") {
                  selectDestination(dest)
                  commandPaletteShown = false
                }
              }
            }

            if !threadMatches.isEmpty {
              paletteSectionLabel("匹配对话")
              ForEach(Array(threadMatches)) { thread in
                paletteRow(
                  symbol: "bubble.left", title: thread.title.isEmpty ? "新对话" : thread.title
                ) {
                  selectDestination(.bot)
                  model.selectThread(thread.id)
                  commandPaletteShown = false
                }
              }
            }

            if !projectMatches.isEmpty {
              paletteSectionLabel("匹配项目")
              ForEach(Array(projectMatches)) { project in
                paletteRow(symbol: "folder", title: "切换项目 · \(project.displayName)") {
                  model.openProject(project.repoId)
                  selectDestination(.project)
                  commandPaletteShown = false
                }
              }
            }

            if !matchedActions.isEmpty {
              paletteSectionLabel("快捷操作与深链")
              ForEach(Array(matchedActions.enumerated()), id: \.offset) { _, item in
                paletteRow(symbol: item.symbol, title: item.title) {
                  item.run()
                  commandPaletteShown = false
                }
              }
            }

            if !hasAnyMatch {
              HStack(spacing: 8) {
                Text("未找到与「\(commandQuery.trimmingCharacters(in: .whitespacesAndNewlines))」匹配的页面、对话或操作。")
                  .font(.system(size: 12))
                  .foregroundStyle(theme.ink.tertiary.color)
                Spacer()
                Button("清空") {
                  commandQuery = ""
                }
                .buttonStyle(.forgeSecondary)
              }
              .padding(.horizontal, 10)
              .padding(.vertical, 12)
            }
          }
          .padding(8)
        }
        .frame(maxHeight: 340)
      }
      .frame(width: 500)
      .background(
        theme.surfaces.canvasOpaque.color,
        in: RoundedRectangle(cornerRadius: 12, style: .continuous)
      )
      .shadow(color: .black.opacity(theme.isDark ? 0.45 : 0.12), radius: 22, y: 10)
      .padding(.top, 72)
    }
  }

  private func paletteSectionLabel(_ text: String) -> some View {
    Text(text)
      .font(.system(size: 10.5, weight: .semibold))
      .foregroundStyle(theme.ink.tertiary.color)
      .padding(.horizontal, 10)
      .padding(.top, 4)
  }

  private func paletteRow(symbol: String, title: String, action: @escaping () -> Void) -> some View
  {
    Button(action: action) {
      ForgeListRow(showDivider: false, verticalPadding: 7) {
        HStack(spacing: 9) {
          Image(systemName: symbol)
            .font(.system(size: 12.5))
            .foregroundStyle(theme.ink.secondary.color)
            .frame(width: 18)
          Text(title)
            .font(.system(size: 12.5))
            .foregroundStyle(theme.ink.primary.color)
            .lineLimit(1)
          Spacer()
        }
      }
    }
    .buttonStyle(.plain)
  }

  private func exportThreadMarkdown(_ thread: ChatThread) {
    let panel = NSSavePanel()
    panel.allowedContentTypes = [.plainText]
    let safeTitle = thread.title.trimmingCharacters(in: .whitespacesAndNewlines)
    panel.nameFieldStringValue = (safeTitle.isEmpty ? "forge-conversation" : safeTitle) + ".md"
    if panel.runModal() == .OK, let url = panel.url {
      try? thread.markdownTranscript.write(to: url, atomically: true, encoding: .utf8)
    }
  }

  private func chooseLocalProjectFolder() {
    let panel = NSOpenPanel()
    panel.canChooseDirectories = true
    panel.canChooseFiles = false
    panel.allowsMultipleSelection = false
    panel.prompt = "添加项目"
    if panel.runModal() == .OK, let url = panel.url {
      Task {
        await model.registerProject(path: url.path, openConversation: false)
      }
    }
  }
}
