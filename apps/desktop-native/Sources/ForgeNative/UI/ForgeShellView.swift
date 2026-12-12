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
  @AppStorage("forge.v3.clientMode") private var clientModeRaw = ForgeClientMode.bot.rawValue
  @SceneStorage("forge.v3.libraryExpanded") private var libraryExpanded = false
  @State private var activeSubsystemId: String?
  @State private var settingsTab: SettingsTab = .general
  @State private var activityFilter: ActivityFilterTab = .all
  @State private var selectedActivityItemId: String?
  @State private var extensionsTab: ExtensionsHubTab = .plugins
  @SceneStorage("forge.v3.sidebarWidth") private var sidebarWidth: Double = 228
  @State private var dragStartSidebarWidth: Double?
  @State private var sidebarCollapsed = true
  @State private var inspectorVisible = false
  @State private var activityPanelOpen = false
  @State private var activityPanelSelectedId: String?
  @State private var activityHoveringIcon = false
  @State private var activityHoveringCard = false
  @State private var activityHoverVisible = false
  @State private var commandPaletteShown = false
  @State private var commandQuery = ""
  @State private var noticePopoverShown = false

  init(model: NativeWorkspace) {
    self._model = ObservedObject(wrappedValue: model)
    self._extensionHost = ObservedObject(wrappedValue: model.extensionHost)
  }

  private var destination: DetaillessDestination {
    DetaillessDestination(rawValue: destinationRaw) ?? .bot
  }

  private var clientMode: ForgeClientMode {
    ForgeClientMode(rawValue: clientModeRaw) ?? .bot
  }

  private var clientModeBinding: Binding<ForgeClientMode> {
    Binding(
      get: { clientMode },
      set: { nextMode in
        clientModeRaw = nextMode.rawValue
        let nextCollapsed = (nextMode == .bot)
        if sidebarCollapsed != nextCollapsed {
          sidebarCollapsed = nextCollapsed
        }
        if nextMode == .agent {
          activityHoverVisible = false
          activityPanelOpen = false
        }
      }
    )
  }

  private var showsGlobalActivityCorner: Bool {
    !(destination == .bot && clientMode == .agent)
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
          .frame(width: min(max(sidebarWidth, 188), 360))
          .forgeSidebarGlass(theme: theme)
          .overlay(alignment: .trailing) {
            sidebarResizeHandle
          }
          .transition(reduceMotion ? .identity : .move(edge: .leading).combined(with: .opacity))
      }

      destinationSurface
        .environment(\.forgeSidebarCollapsed, sidebarCollapsed)
        .frame(maxWidth: .infinity, maxHeight: .infinity)

      if activityPanelOpen && showsGlobalActivityCorner {
        Rectangle()
          .fill(theme.strokes.hairline.color)
          .frame(width: 0.5)
        ActivityCornerPanelView(
          model: model,
          selectedItemId: $activityPanelSelectedId,
          onClose: { activityPanelOpen = false },
          onContinueInBot: { itemId in
            activityPanelOpen = false
            selectDestination(.bot)
            model.draft = "继续查看并推进任务 \(itemId)"
          }
        )
        .frame(width: 368)
        .frame(maxHeight: .infinity)
        .transition(reduceMotion ? .identity : .move(edge: .trailing).combined(with: .opacity))
      }
    }
    .animation(reduceMotion ? nil : .easeOut(duration: 0.16), value: sidebarCollapsed)
    .animation(reduceMotion ? nil : .easeOut(duration: 0.16), value: activityPanelOpen)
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
        clientModeRaw = (sidebarCollapsed ? ForgeClientMode.bot : ForgeClientMode.agent).rawValue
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
    .onReceive(NotificationCenter.default.publisher(for: .forgeOpenActivityPanel)) { note in
      if destination == .bot && clientMode == .agent {
        clientModeRaw = ForgeClientMode.bot.rawValue
      }
      if let itemId = note.object as? String, !itemId.isEmpty {
        activityPanelSelectedId = itemId
      }
      activityHoverVisible = false
      activityPanelOpen = true
    }
    .overlay(alignment: .topTrailing) {
      if !activityPanelOpen && showsGlobalActivityCorner {
        activityCornerEntry
      }
    }
    .ignoresSafeArea(.container, edges: .top)
    .overlay {
      if commandPaletteShown {
        ForgeCommandPaletteOverlay(
          model: model,
          enabledSubsystems: enabledSubsystems,
          isPresented: $commandPaletteShown,
          commandQuery: $commandQuery,
          activeSubsystemId: $activeSubsystemId,
          settingsTab: $settingsTab,
          activityFilter: $activityFilter,
          extensionsTab: $extensionsTab,
          onSelectDestination: selectDestination
        )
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
          inspectorVisible: $inspectorVisible,
          clientMode: clientModeBinding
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

  private var sidebarResizeHandle: some View {
    Rectangle()
      .fill(Color.clear)
      .frame(width: 6)
      .contentShape(Rectangle())
      .onHover { hovering in
        if hovering {
          NSCursor.resizeLeftRight.push()
        } else {
          NSCursor.pop()
        }
      }
      .gesture(
        DragGesture(minimumDistance: 1, coordinateSpace: .global)
          .onChanged { value in
            let base = dragStartSidebarWidth ?? sidebarWidth
            if dragStartSidebarWidth == nil {
              dragStartSidebarWidth = base
            }
            sidebarWidth = min(max(base + value.translation.width, 188), 360)
          }
          .onEnded { _ in
            dragStartSidebarWidth = nil
          }
      )
      .onTapGesture(count: 2) {
        withAnimation(reduceMotion ? nil : .easeOut(duration: 0.14)) {
          sidebarWidth = 228
        }
      }
      .help("拖动调整侧栏宽度，双击恢复默认")
  }

  private var sidebarColumn: some View {
    VStack(alignment: .leading, spacing: 0) {
      // Top bar aligned horizontally with macOS traffic lights
      HStack(spacing: 4) {
        Spacer().frame(width: 68)
        ForgeFlatIconButton(
          systemName: "sidebar.left",
          helpText: "切换到 Bot 模式 (⌘\\)"
        ) {
          withAnimation(reduceMotion ? nil : .easeOut(duration: 0.16)) {
            sidebarCollapsed = true
            clientModeRaw = ForgeClientMode.bot.rawValue
          }
        }

        Spacer(minLength: 4)

        ForgeFlatIconButton(
          systemName: "magnifyingglass",
          helpText: "命令面板 (⌘K)"
        ) {
          withAnimation(reduceMotion ? nil : .easeOut(duration: 0.12)) {
            commandQuery = ""
            commandPaletteShown = true
          }
        }

        ForgeFlatIconButton(
          systemName: "square.and.pencil",
          helpText: "新对话 (⌘N)"
        ) {
          selectDestination(.bot)
          if model.thread?.messages.isEmpty != true || !model.draft.isEmpty {
            model.newThread()
          }
        }
      }
      .padding(.horizontal, 10)
      .frame(height: 40)
      .padding(.top, 2)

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
      .padding(.bottom, 10)

      // Contextual middle section: projects on 项目, recent threads otherwise
      ForgeSidebarContextList(
        model: model,
        destination: destination,
        activeSubsystemId: activeSubsystemId,
        onSelectDestination: selectDestination,
        onOpenCommandPalette: {
          withAnimation(reduceMotion ? nil : .easeOut(duration: 0.12)) {
            commandQuery = ""
            commandPaletteShown = true
          }
        },
        onAddLocalProject: chooseLocalProjectFolder
      )
      .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)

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

  private var activityCornerItems: [DetaillessActivityItem] {
    DetaillessActivityProjectionEngine.build(
      records: model.records,
      autopilotStatuses: model.planningAutopilotStatuses,
      projectName: model.semanticProject?.displayName ?? model.project?.displayName
    )
  }

  private var activityCornerEntry: some View {
    let items = activityCornerItems
    let hasAttention =
      model.busy || items.contains { $0.actuallyRunning || $0.status == .waitingDecision || $0.status == .blocked }

    return VStack(alignment: .trailing, spacing: 6) {
      Button {
        activityHoverVisible = false
        activityPanelOpen = true
      } label: {
        ZStack(alignment: .topTrailing) {
          Image(systemName: "waveform.path.ecg")
            .font(.system(size: 12.5, weight: .medium))
            .foregroundStyle(
              (activityHoveringIcon || activityHoverVisible)
                ? theme.ink.primary.color : theme.ink.secondary.color
            )
            .frame(width: 28, height: 28)
            .background(
              (activityHoveringIcon || activityHoverVisible)
                ? theme.surfaces.controlSecondary.color : .clear,
              in: RoundedRectangle(cornerRadius: 7, style: .continuous)
            )

          if hasAttention {
            Circle()
              .fill(model.busy ? theme.semantic.running.color : theme.semantic.accent.color)
              .frame(width: 5, height: 5)
              .offset(x: -4, y: 5)
          }
        }
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .onHover { hovering in
        activityHoveringIcon = hovering
        scheduleActivityHoverUpdate()
      }
      .padding(.top, 6)
      .padding(.trailing, 14)

      if activityHoverVisible {
        ActivityHoverTaskPopover(
          items: items,
          onSelectItem: { item in
            activityHoverVisible = false
            activityHoveringIcon = false
            activityHoveringCard = false
            activityPanelSelectedId = item.id
            activityPanelOpen = true
          },
          onOpenPanel: {
            activityHoverVisible = false
            activityHoveringIcon = false
            activityHoveringCard = false
            activityPanelOpen = true
          }
        )
        .padding(.trailing, 14)
        .onHover { hovering in
          activityHoveringCard = hovering
          scheduleActivityHoverUpdate()
        }
        .transition(.opacity.combined(with: .scale(scale: 0.98, anchor: .topTrailing)))
      }
    }
    .animation(.easeOut(duration: 0.12), value: activityHoverVisible)
  }

  private func scheduleActivityHoverUpdate() {
    if activityHoveringIcon || activityHoveringCard {
      activityHoverVisible = true
    } else {
      Task { @MainActor in
        try? await Task.sleep(nanoseconds: 180_000_000)
        if !activityHoveringIcon && !activityHoveringCard {
          activityHoverVisible = false
        }
      }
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
