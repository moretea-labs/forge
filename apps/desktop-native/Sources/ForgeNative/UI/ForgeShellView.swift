import AppKit
import ForgeBrowserHost
import ForgeExtensionHost
import SwiftUI
import UniformTypeIdentifiers

/// Single-router Canvas-on-Glass desktop shell.
/// One navigation state (`destination`), optional direct Subsystem host (`activeSubsystemId`),
/// one unified scrollable translucent sidebar (hidden on dedicated Settings), and one 44pt canvas surface.
struct ForgeShellView: View {
  @ObservedObject var model: NativeWorkspace
  @ObservedObject private var extensionHost: ForgeExtensionHostCoordinator
  @ObservedObject private var navigationStore: NavigationAndSearchStore
  @ObservedObject private var projectCatalogStore: ProjectCatalogStore
  @ObservedObject private var zenStore: ZenAndRecordsStore
  @EnvironmentObject private var appearanceStore: ForgeAppearanceStore
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  @SceneStorage("forge.v3.destination") private var destinationRaw = DetaillessDestination.bot
    .rawValue
  @AppStorage("forge.v3.clientMode") private var clientModeRaw = ForgeClientMode.bot.rawValue
  @SceneStorage("forge.v3.libraryExpanded") private var libraryExpanded = false
  @State private var activeSubsystemId: String?
  @State private var settingsTab: SettingsTab = .general
  @State private var lastNonSettingsDestination: DetaillessDestination = .bot
  @State private var lastNonSettingsSubsystemId: String?
  @State private var sidebarCollapsedBeforeSettings: Bool?
  @State private var backHistory: [ForgeShellHistoryEntry] = []
  @State private var forwardHistory: [ForgeShellHistoryEntry] = []
  @State private var isReplayingHistory = false
  @State private var automationTab: AutomationTab = .workflows
  @State private var activityFilter: ActivityFilterTab = .all
  @State private var selectedActivityItemId: String?
  @State private var extensionsTab: ExtensionsHubTab = .plugins
  @SceneStorage("forge.v3.sidebarWidth") private var sidebarWidth: Double = 236
  @State private var sidebarCollapsed = true
  @State private var inspectorVisible = false
  @State private var browserSplitOpen = false
  @State private var activityPanelOpen = false
  @State private var activityPanelSelectedId: String?
  @State private var activityReturnMessageId: String?
  @State private var activityReturnClientMode: ForgeClientMode?
  @State private var commandPaletteShown = false
  @State private var commandQuery = ""
  @State private var summonBotRequest: ForgeBotSummonRequest? = nil

  init(model: NativeWorkspace) {
    self._model = ObservedObject(wrappedValue: model)
    self._extensionHost = ObservedObject(wrappedValue: model.extensionHost)
    self._navigationStore = ObservedObject(wrappedValue: model.navigationStore)
    self._projectCatalogStore = ObservedObject(wrappedValue: model.projectCatalogStore)
    self._zenStore = ObservedObject(wrappedValue: model.zenStore)
  }

  private var destination: DetaillessDestination {
    DetaillessDestination(rawValue: destinationRaw) ?? .bot
  }

  private var clientMode: ForgeClientMode {
    ForgeClientMode(rawValue: clientModeRaw) ?? .bot
  }

  private var isSettingsSurface: Bool {
    activeSubsystemId == nil && destination == .settings
  }

  private func captureBotReturnAnchor(messageId: String? = nil, sourceLabel: String? = nil) {
    navigationStore.botReturnAnchor = BotReturnAnchor(
      botId: model.selectedBotId, botName: model.activeBot.name,
      threadId: model.selectedThreadId, messageId: messageId, sourceLabel: sourceLabel
    )
  }

  private var clientModeBinding: Binding<ForgeClientMode> {
    Binding(
      get: { clientMode },
      set: { nextMode in
        if clientMode == .bot && nextMode == .agent { captureBotReturnAnchor() }
        if nextMode == .bot { navigationStore.botReturnAnchor = nil }
        clientModeRaw = nextMode.rawValue
        let nextCollapsed = (nextMode == .bot)
        if sidebarCollapsed != nextCollapsed { sidebarCollapsed = nextCollapsed }
        if nextMode == .bot { inspectorVisible = false }
        activityPanelOpen = false
      }
    )
  }

  private var showsGlobalActivityCorner: Bool {
    guard destination != .activity && !isSettingsSurface else { return false }
    if clientMode == .agent || activeSubsystemId != nil { return true }
    return model.busy
      || model.globalActivityItems.contains { $0.actuallyRunning || $0.status == .waitingDecision }
  }

  private var enabledSubsystems: [ForgeExtensionRegistryEntry] {
    extensionHost.entries.filter { $0.kind == .subsystem && $0.enabled }
  }

  private var currentHistoryEntry: ForgeShellHistoryEntry {
    ForgeShellHistoryEntry(
      destination: destination,
      threadId: destination == .bot ? model.selectedThreadId : nil,
      subsystemId: activeSubsystemId
    )
  }

  private var shellLayout: some View {
    HStack(spacing: 0) {
      if !sidebarCollapsed && !isSettingsSurface {
        sidebarColumn
          .frame(width: min(max(sidebarWidth, 212), 360))
          .forgeSidebarGlass(theme: theme)
          .overlay(alignment: .trailing) {
            SidebarResizeHandle(sidebarWidth: $sidebarWidth)
          }
          .transition(reduceMotion ? .identity : .move(edge: .leading).combined(with: .opacity))
      }

      destinationSurface
        .environment(\.forgeSidebarCollapsed, isSettingsSurface ? false : sidebarCollapsed)
        .frame(maxWidth: .infinity, maxHeight: .infinity)

      BrowserSplitDrawerSlot(
        isOpen: $browserSplitOpen, destination: destination, isSettingsSurface: isSettingsSurface,
        reduceMotion: reduceMotion, onSelectDestination: selectDestination,
        onContinueInBot: {
          summonBotRequest = ForgeBotSummonRequest(prompt: $0, contextTitle: "内置浏览器")
        }
      )

      if activityPanelOpen && showsGlobalActivityCorner {
        Rectangle()
          .fill(theme.strokes.hairline.color)
          .frame(width: 0.5)
        ActivityCornerPanelView(
          model: model,
          selectedItemId: $activityPanelSelectedId,
          onClose: {
            activityPanelOpen = false
            activityReturnMessageId = nil
            activityReturnClientMode = nil
          },
          onReturnToMessage: activityReturnMessageId.map { messageId in
            {
              let returnMode = activityReturnClientMode ?? .bot
              activityPanelOpen = false
              activityReturnMessageId = nil
              activityReturnClientMode = nil
              if returnMode == .bot {
                clientModeRaw = ForgeClientMode.bot.rawValue
                sidebarCollapsed = true
              }
              selectDestination(.bot)
              NotificationCenter.default.post(name: .forgeReturnToMessage, object: messageId)
            }
          },
          onContinueInBot: { itemId in
            activityPanelOpen = false
            activityReturnMessageId = nil
            activityReturnClientMode = nil
            summonBotRequest = ForgeBotSummonRequest(
              prompt: "继续查看并推进任务 \(itemId)",
              contextTitle: "活动"
            )
          }
        )
        .frame(width: 368)
        .frame(maxHeight: .infinity)
        .transition(reduceMotion ? .identity : .move(edge: .trailing).combined(with: .opacity))
      }
    }
    .animation(reduceMotion ? nil : ForgeTheme.interactiveSpring, value: sidebarCollapsed)
    .animation(reduceMotion ? nil : ForgeTheme.interactiveSpring, value: isSettingsSurface)
    .animation(reduceMotion ? nil : ForgeTheme.interactiveSpring, value: activityPanelOpen)
    .animation(reduceMotion ? nil : ForgeTheme.interactiveSpring, value: browserSplitOpen)
    .onChange(of: inspectorVisible) { open in
      if open {
        activityPanelOpen = false
        browserSplitOpen = false
      }
    }
    .onChange(of: activityPanelOpen) { open in
      if open {
        inspectorVisible = false
        browserSplitOpen = false
      }
    }
    .onChange(of: browserSplitOpen) { open in
      if open {
        inspectorVisible = false
        activityPanelOpen = false
      }
    }
    .onChange(of: model.selectedThreadId) { nextThreadId in
      if let anchor = navigationStore.botReturnAnchor, anchor.threadId != nextThreadId {
        navigationStore.botReturnAnchor = nil
      }
    }
    .overlay(alignment: .topLeading) {
      if !isSettingsSurface {
        fixedSidebarToggleButton
          .padding(.leading, 78)
          .padding(.top, 8)
      }
    }
    .forgeWindowMaterial(theme: theme)
    .toolbarBackground(.hidden, for: .windowToolbar)
    .toolbar(.hidden, for: .windowToolbar)
    .onAppear {
      let shouldCollapse = (clientMode == .bot)
      if sidebarCollapsed != shouldCollapse {
        sidebarCollapsed = shouldCollapse
      }
    }
    .task {
      await model.refreshExtensionCatalog()
      await model.loadGlobalActivity()
    }
  }

  private var navigationSurface: some View {
    shellLayout
      .onReceive(NotificationCenter.default.publisher(for: .forgeNavigateDestination)) { note in
        guard let next = note.object as? DetaillessDestination else { return }
        selectDestination(next)
      }
      .onReceive(NotificationCenter.default.publisher(for: .forgeToggleSettings)) { _ in
        if isSettingsSurface {
          returnFromSettings()
        } else {
          selectDestination(.settings)
        }
      }
      .onReceive(NotificationCenter.default.publisher(for: .forgeOpenCredentialVault)) { _ in
        settingsTab = .credentials
        selectDestination(.settings)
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
        openSubsystem(id)
      }
      .onReceive(NotificationCenter.default.publisher(for: .forgeOpenAutomationTab)) { note in
        guard let tab = note.object as? AutomationTab else { return }
        automationTab = tab
        selectDestination(.workflows)
      }
      .onReceive(NotificationCenter.default.publisher(for: .forgeOpenWorkflowCanvas)) { note in
        automationTab = .workflows
        if let wfId = note.object as? String, !wfId.isEmpty {
          navigationStore.pendingCanvasWorkflowId = wfId
        }
        selectDestination(.workflows)
      }
  }

  var body: some View {
    navigationSurface
      .onReceive(NotificationCenter.default.publisher(for: .forgeToggleSidebar)) { _ in
        toggleSidebarMode()
      }
      .onReceive(NotificationCenter.default.publisher(for: .forgeToggleInspector)) { _ in
        if destination != .bot || activeSubsystemId != nil { selectDestination(.bot) }
        withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
          if clientMode == .bot {
            captureBotReturnAnchor()
            clientModeRaw = ForgeClientMode.agent.rawValue
            sidebarCollapsed = false
            inspectorVisible = true
          } else {
            inspectorVisible.toggle()
          }
        }
      }
      .onReceive(NotificationCenter.default.publisher(for: .forgeToggleCommandPalette)) { _ in
        withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
          commandPaletteShown.toggle()
          if commandPaletteShown { commandQuery = "" }
        }
      }
      .onReceive(NotificationCenter.default.publisher(for: .forgeOpenActivityPanel)) { note in
        activityReturnClientMode = clientMode
        let req = note.object as? ForgeActivityOpenRequest
        if clientMode == .bot {
          captureBotReturnAnchor(messageId: req?.sourceMessageId, sourceLabel: req?.itemId)
          clientModeRaw = ForgeClientMode.agent.rawValue
          sidebarCollapsed = false
        }
        if let req {
          if let itemId = req.itemId, !itemId.isEmpty { activityPanelSelectedId = itemId }
          activityReturnMessageId = req.sourceMessageId
        } else {
          if let itemId = note.object as? String, !itemId.isEmpty {
            activityPanelSelectedId = itemId
          }
          activityReturnMessageId = nil
        }
        activityPanelOpen = true
      }
      .overlay(alignment: .topTrailing) {
        if !activityPanelOpen && showsGlobalActivityCorner {
          ForgeShellActivityCornerView(
            items: model.globalActivityItems,
            busy: model.busy,
            onSelectItem: { item in
              activityPanelSelectedId = item.id
              activityPanelOpen = true
            },
            onOpenPanel: { activityPanelOpen = true }
          )
        }
      }
      .ignoresSafeArea(.container, edges: .top)
      .overlay { shellOverlays }
  }

  private var shellOverlays: some View {
    ZStack {
      if let req = summonBotRequest {
        ForgeBotQuickComposerOverlay(
          bots: model.bots,
          initialBotId: model.selectedBotId,
          isBusy: model.busy,
          request: req,
          onSend: { botId, trimmed in
            if botId != model.selectedBotId {
              model.selectBot(botId)
            }
            if model.selectedThreadId == nil {
              model.newThread(botId: botId, switchToAgentPage: false)
            }
            model.draft = trimmed
            Task { await model.send() }
          },
          onDismiss: { summonBotRequest = nil }
        )
      }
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
    .onReceive(NotificationCenter.default.publisher(for: .forgeSummonBot)) { note in
      if let req = note.object as? ForgeBotSummonRequest {
        summonBotRequest = req
      } else if let prompt = note.object as? String {
        summonBotRequest = ForgeBotSummonRequest(prompt: prompt)
      } else {
        summonBotRequest = ForgeBotSummonRequest()
      }
    }
  }

  private func pushHistoryIfNeeded() {
    guard !isReplayingHistory else { return }
    let snapshot = currentHistoryEntry
    guard snapshot.destination != .settings else { return }
    if backHistory.last != snapshot {
      backHistory.append(snapshot)
      if backHistory.count > 30 {
        backHistory.removeFirst(backHistory.count - 30)
      }
    }
    forwardHistory.removeAll()
  }

  private func openSubsystem(_ id: String) {
    if activeSubsystemId != id {
      pushHistoryIfNeeded()
    }
    activeSubsystemId = id
  }

  private func navigateBack() {
    guard let previous = backHistory.popLast() else { return }
    let current = currentHistoryEntry
    if current.destination != .settings {
      forwardHistory.append(current)
    }
    applyHistoryEntry(previous)
  }

  private func navigateForward() {
    guard let next = forwardHistory.popLast() else { return }
    let current = currentHistoryEntry
    if current.destination != .settings {
      backHistory.append(current)
    }
    applyHistoryEntry(next)
  }

  private func applyHistoryEntry(_ entry: ForgeShellHistoryEntry) {
    isReplayingHistory = true
    defer { isReplayingHistory = false }
    if let sub = entry.subsystemId {
      activeSubsystemId = sub
      return
    }
    selectDestination(entry.destination)
    if entry.destination == .bot, let threadId = entry.threadId,
      model.threads.contains(where: { $0.id == threadId })
    {
      model.selectThread(threadId)
    }
  }

  private func returnFromSettings() {
    let targetDestination =
      lastNonSettingsDestination == .settings ? .bot : lastNonSettingsDestination
    let targetSubsystem = lastNonSettingsSubsystemId
    if let prevCollapsed = sidebarCollapsedBeforeSettings {
      sidebarCollapsed = prevCollapsed
      sidebarCollapsedBeforeSettings = nil
    }
    if let sub = targetSubsystem {
      activeSubsystemId = sub
      destinationRaw = targetDestination.rawValue
    } else {
      selectDestination(targetDestination)
    }
  }

  private func selectDestination(_ next: DetaillessDestination) {
    if next == .settings {
      if !isSettingsSurface {
        lastNonSettingsDestination = destination == .settings ? .bot : destination
        lastNonSettingsSubsystemId = activeSubsystemId
        sidebarCollapsedBeforeSettings = sidebarCollapsed
      }
      activityPanelOpen = false
    } else {
      if destination != next || activeSubsystemId != nil {
        pushHistoryIfNeeded()
      }
      lastNonSettingsDestination = next
      lastNonSettingsSubsystemId = nil
      if next != .bot {
        navigationStore.botReturnAnchor = nil
      }
    }
    activeSubsystemId = nil
    destinationRaw = next.rawValue
    switch next {
    case .bot:
      if model.page != .agent { model.page = .agent }
    case .activity:
      activityPanelOpen = false
      Task { await model.loadGlobalActivity() }
    case .project:
      if model.page != .requirement { model.page = .requirement }
      Task {
        await model.loadPage()
        await model.refreshPlanningAutopilotStatuses()
      }
    case .browser:
      break
    case .inbox:
      Task { await model.loadUserRequests() }
    case .workflows:
      break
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
        returnLabel: destination == .plugins ? "返回扩展中心" : "关闭子系统",
        onClose: {
          activeSubsystemId = nil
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
            summonBotRequest = ForgeBotSummonRequest(prompt: prompt, contextTitle: "活动")
          },
          onContinueTask: { requirementId in
            guard await model.prepareGlobalTaskConversation(requirementId) else { return false }
            clientModeRaw = ForgeClientMode.bot.rawValue
            selectDestination(.bot)
            return true
          }
        )
      case .project:
        ProjectWorkspaceView(
          model: model,
          sidebarCollapsed: $sidebarCollapsed,
          onAddLocalProject: chooseLocalProjectFolder,
          onContinueInBot: { prompt in
            summonBotRequest = ForgeBotSummonRequest(prompt: prompt, contextTitle: "项目")
          }
        )
      case .browser:
        BrowserWorkspaceView(
          store: ForgeBrowserStore.shared,
          sidebarCollapsed: $sidebarCollapsed,
          onContinueInBot: { prompt in
            summonBotRequest = ForgeBotSummonRequest(prompt: prompt, contextTitle: "浏览器")
          }
        )
      case .inbox:
        InboxWorkspaceView(
          model: model,
          sidebarCollapsed: $sidebarCollapsed,
          onContinueInBot: { prompt in
            summonBotRequest = ForgeBotSummonRequest(prompt: prompt, contextTitle: "收件箱")
          }
        )
      case .workflows:
        WorkflowsWorkspaceView(
          model: model, tab: $automationTab,
          sidebarCollapsed: $sidebarCollapsed,
          onContinueInBot: { prompt in
            summonBotRequest = ForgeBotSummonRequest(prompt: prompt, contextTitle: "工作流")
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
        UsageWorkspaceView(
          threads: model.threads, bots: model.bots, projects: model.projects,
          sidebarCollapsed: $sidebarCollapsed)
      case .settings:
        SettingsWorkspaceView(
          model: model,
          sidebarCollapsed: $sidebarCollapsed,
          tab: $settingsTab,
          onBackToApp: returnFromSettings
        )
      }
    }
  }

  private func toggleSidebarMode() {
    if isSettingsSurface {
      returnFromSettings()
      return
    }
    withAnimation(reduceMotion ? nil : .spring(response: 0.28, dampingFraction: 0.86)) {
      if clientMode == .bot && sidebarCollapsed { captureBotReturnAnchor() }
      sidebarCollapsed.toggle()
      clientModeRaw = (sidebarCollapsed ? ForgeClientMode.bot : ForgeClientMode.agent).rawValue
      if sidebarCollapsed {
        navigationStore.botReturnAnchor = nil
        inspectorVisible = false
        activityPanelOpen = false
      }
    }
  }

  private var fixedSidebarToggleButton: some View {
    SidebarModeToggleButton(
      sidebarCollapsed: sidebarCollapsed,
      hasIndicator: sidebarCollapsed && (model.busy || !model.cachedPendingDecisionCards.isEmpty),
      action: toggleSidebarMode
    )
  }

  // MARK: - Sidebar

  private var sidebarColumn: some View {
    VStack(alignment: .leading, spacing: 0) {
      ShellSidebarHeaderBar(
        backDisabled: backHistory.isEmpty,
        forwardDisabled: forwardHistory.isEmpty,
        navigateBack: navigateBack,
        navigateForward: navigateForward,
        onOpenCommandPalette: {
          withAnimation(reduceMotion ? nil : .easeOut(duration: 0.12)) {
            commandQuery = ""
            commandPaletteShown = true
          }
        },
        onNewThread: {
          selectDestination(.bot)
          if model.thread?.messages.isEmpty != true || !model.draft.isEmpty {
            model.newThread()
          }
        }
      )

      // Unified scrollable sidebar: navigation tools + subsystems + library + Bot switcher + Pinned + Projects + Recents
      ForgeSidebarContextList(
        model: model,
        destination: destination,
        activeSubsystemId: activeSubsystemId,
        enabledSubsystems: enabledSubsystems,
        pendingInboxCount: model.cachedPendingDecisionCards.count,
        runningCount: model.globalActivityItems.filter(\.actuallyRunning).count,
        libraryExpanded: $libraryExpanded,
        onSelectDestination: selectDestination,
        onSelectSubsystem: openSubsystem,
        onOpenSubsystemsCatalog: {
          extensionsTab = .subsystems
          selectDestination(.plugins)
        },
        onOpenCommandPalette: {
          withAnimation(reduceMotion ? nil : .easeOut(duration: 0.12)) {
            commandQuery = ""
            commandPaletteShown = true
          }
        },
        onAddLocalProject: chooseLocalProjectFolder
      )
      .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
      .accessibilityIdentifier("forge.shell.sidebar")

      // Pinned slim Settings footer + optional error dot
      ShellSidebarSettingsFooter(
        isSettingsSurface: isSettingsSurface,
        error: $model.error,
        onSelectSettings: { selectDestination(.settings) }
      )
    }
  }

  private func chooseLocalProjectFolder() {
    let panel = NSOpenPanel()
    panel.canChooseDirectories = true
    panel.canChooseFiles = false
    panel.allowsMultipleSelection = false
    panel.prompt = "添加项目"
    if panel.runModal() == .OK, let url = panel.url {
      Task { await model.registerProject(path: url.path, openConversation: false) }
    }
  }
}
