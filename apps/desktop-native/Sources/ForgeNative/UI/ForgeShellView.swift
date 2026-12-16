import AppKit
import ForgeBrowserHost
import ForgeExtensionHost
import SwiftUI
import UniformTypeIdentifiers

private enum ForgeRightRailPane: Equatable {
  case none
  case inspector
  case activity
  case browser
}

/// Single-router Canvas-on-Glass desktop shell.
/// One navigation state (`destination`), optional direct Subsystem host (`activeSubsystemId`),
/// one unified scrollable translucent sidebar (hidden on dedicated Settings), and one 44pt canvas surface.
struct ForgeShellView: View {
  @ObservedObject var model: NativeWorkspace
  @ObservedObject private var extensionHost: ForgeExtensionHostCoordinator
  @ObservedObject private var navigationStore: NavigationAndSearchStore
  @ObservedObject private var globalActivityStore: GlobalActivityStore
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
  @State private var selectedTaskItemId: String?
  @State private var extensionsTab: ExtensionsHubTab = .plugins
  @SceneStorage("forge.v3.sidebarWidth") private var sidebarWidth: Double = 236
  @State private var sidebarCollapsed = true
  @State private var rightRailPane: ForgeRightRailPane = .none
  @State private var activityPanelSelectedId: String?
  @State private var activityReturnMessageId: String?
  @State private var activityReturnClientMode: ForgeClientMode?
  @State private var commandPaletteShown = false
  @State private var summonBotRequest: ForgeBotSummonRequest? = nil

  init(model: NativeWorkspace) {
    self._model = ObservedObject(wrappedValue: model)
    self._extensionHost = ObservedObject(wrappedValue: model.extensionHost)
    self._navigationStore = ObservedObject(wrappedValue: model.navigationStore)
    self._globalActivityStore = ObservedObject(wrappedValue: model.globalActivityStore)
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

  private var inspectorVisibleBinding: Binding<Bool> {
    Binding(
      get: { rightRailPane == .inspector },
      set: { open in
        if open {
          rightRailPane = .inspector
        } else if rightRailPane == .inspector {
          rightRailPane = .none
        }
      }
    )
  }

  private var browserSplitOpenBinding: Binding<Bool> {
    Binding(
      get: { rightRailPane == .browser },
      set: { open in
        if open {
          rightRailPane = .browser
        } else if rightRailPane == .browser {
          rightRailPane = .none
        }
      }
    )
  }

  private var isActivityPanelOpen: Bool { rightRailPane == .activity }

  private var clientModeBinding: Binding<ForgeClientMode> {
    Binding(
      get: { clientMode },
      set: { nextMode in
        if clientMode == .bot && nextMode == .agent { captureBotReturnAnchor() }
        if nextMode == .bot { navigationStore.botReturnAnchor = nil }
        clientModeRaw = nextMode.rawValue
        if nextMode == .bot && rightRailPane == .inspector { rightRailPane = .none }
        if rightRailPane == .activity { rightRailPane = .none }
      }
    )
  }

  private var showsGlobalActivityCorner: Bool {
    guard destination != .activity && !isSettingsSurface else { return false }
    if clientMode == .agent || activeSubsystemId != nil { return true }
    return model.busy || model.cachedGlobalHasActiveOrWaiting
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
    GeometryReader { proxy in
      let activeSidebarWidth: CGFloat =
        (!sidebarCollapsed && !isSettingsSurface)
        ? CGFloat(min(max(sidebarWidth, 212), 360)) : 0
      let maxBrowserWidth = max(320, proxy.size.width - activeSidebarWidth - 420)
      HStack(spacing: 0) {
        if !sidebarCollapsed && !isSettingsSurface {
          sidebarColumn
            .frame(width: activeSidebarWidth)
            .layoutPriority(2)
            .forgeSidebarGlass(theme: theme)
            .overlay(alignment: .trailing) { SidebarResizeHandle(sidebarWidth: $sidebarWidth) }
            .transition(reduceMotion ? .identity : .move(edge: .leading).combined(with: .opacity))
        }
        destinationSurface
          .environment(\.forgeSidebarCollapsed, isSettingsSurface ? false : sidebarCollapsed)
          .frame(minWidth: 360, maxWidth: .infinity, maxHeight: .infinity)
          .layoutPriority(1)
        BrowserSplitDrawerSlot(
          isOpen: browserSplitOpenBinding, destination: destination,
          isSettingsSurface: isSettingsSurface,
          reduceMotion: reduceMotion, maxAvailableWidth: maxBrowserWidth,
          onSelectDestination: selectDestination,
          onContinueInBot: {
            summonBotRequest = ForgeBotSummonRequest(prompt: $0, contextTitle: "内置浏览器")
          }
        )

        if isActivityPanelOpen && showsGlobalActivityCorner {
          Rectangle()
            .fill(theme.strokes.hairline.color)
            .frame(width: 0.5)
          ActivityCornerPanelView(
            model: model,
            selectedItemId: $activityPanelSelectedId,
            onClose: {
              rightRailPane = .none
              activityReturnMessageId = nil
              activityReturnClientMode = nil
            },
            onReturnToMessage: activityReturnMessageId.map { messageId in
              {
                let returnMode = activityReturnClientMode ?? .bot
                rightRailPane = .none
                activityReturnMessageId = nil
                activityReturnClientMode = nil
                if returnMode == .bot {
                  clientModeRaw = ForgeClientMode.bot.rawValue
                }
                selectDestination(.bot)
                ForgeWindowRouter.shared.send(.returnToMessage(messageId))
              }
            },
            onContinueInBot: { itemId in
              rightRailPane = .none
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
    }
    .animation(reduceMotion ? nil : ForgeTheme.interactiveSpring, value: sidebarCollapsed)
    .animation(reduceMotion ? nil : ForgeTheme.interactiveSpring, value: isSettingsSurface)
    .animation(reduceMotion ? nil : ForgeTheme.interactiveSpring, value: rightRailPane)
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
      // Sidebar visibility is independent from Bot/Agent mode.
    }
    .task {
      async let catalogTask: Bool? = model.refreshExtensionCatalog()
      async let activityTask: Void = model.loadGlobalActivityIfNeeded()
      _ = await (catalogTask, activityTask)
    }
  }

  private var navigationSurface: some View {
    shellLayout
      .onReceive(ForgeWindowRouter.shared.routes) { route in
        handleWindowRoute(route)
      }
  }

  private func handleWindowRoute(_ route: ForgeWindowRoute) {
    switch route {
    case .navigateDestination(let next):
      selectDestination(next)
    case .toggleSettings:
      if isSettingsSurface {
        returnFromSettings()
      } else {
        selectDestination(.settings)
      }
    case .openCredentialVault:
      settingsTab = .credentials
      selectDestination(.settings)
    case .openSettingsTab(let target):
      settingsTab = target
      selectDestination(.settings)
    case .openActivityMode(let target):
      activityFilter = target
      selectDestination(.activity)
    case .openActivityItem(let itemId):
      if !itemId.isEmpty {
        activityFilter = .all
        selectedActivityItemId = itemId
      }
      selectDestination(.activity)
    case .openTaskItem(let itemId):
      if !itemId.isEmpty {
        selectedTaskItemId = itemId
      }
      selectDestination(.requirements)
    case .openExtensionsTab(let target):
      extensionsTab = target
      selectDestination(.plugins)
    case .openSubsystem(let id):
      openSubsystem(id)
    case .openAutomationTab(let tab):
      automationTab = tab
      selectDestination(.workflows)
    case .openWorkflowCanvas(let wfId):
      automationTab = .workflows
      if let wfId, !wfId.isEmpty {
        navigationStore.pendingCanvasWorkflowId = wfId
      }
      selectDestination(.workflows)
    case .toggleSidebar:
      toggleSidebarMode()
    case .toggleClientMode:
      withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
        clientModeBinding.wrappedValue = (clientMode == .bot ? .agent : .bot)
      }
    case .toggleInspector:
      if destination != .bot || activeSubsystemId != nil { selectDestination(.bot) }
      withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
        if clientMode == .bot {
          captureBotReturnAnchor()
          clientModeRaw = ForgeClientMode.agent.rawValue
          rightRailPane = .inspector
        } else {
          rightRailPane = (rightRailPane == .inspector ? .none : .inspector)
        }
      }
    case .toggleCommandPalette:
      withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
        commandPaletteShown.toggle()
      }
    case .openActivityPanel(let req):
      activityReturnClientMode = clientMode
      if clientMode == .bot, let sourceMessageId = req.sourceMessageId {
        captureBotReturnAnchor(messageId: sourceMessageId, sourceLabel: req.itemId)
      }
      if let itemId = req.itemId, !itemId.isEmpty { activityPanelSelectedId = itemId }
      activityReturnMessageId = req.sourceMessageId
      rightRailPane = .activity
    case .summonBot(let req):
      summonBotRequest = req
    case .toggleBrowserSplit, .openBrowserPane, .returnToMessage, .openBotSpotlight:
      break
    }
  }

  private var rightRailReservedWidth: CGFloat {
    switch rightRailPane {
    case .browser:
      return (destination != .browser && !isSettingsSurface) ? 460 : 0
    case .activity:
      return showsGlobalActivityCorner ? 368 : 0
    case .inspector:
      return destination == .bot ? 340 : 0
    case .none:
      return 0
    }
  }

  var body: some View {
    navigationSurface
      .overlay(alignment: .topTrailing) {
        if !isActivityPanelOpen && showsGlobalActivityCorner {
          ForgeShellActivityCornerView(
            items: model.globalActivityItems,
            busy: model.busy,
            onSelectItem: { item in
              activityPanelSelectedId = item.id
              rightRailPane = .activity
            },
            onOpenPanel: { rightRailPane = .activity }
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
          rightRailReservedWidth: rightRailReservedWidth,
          request: req,
          onSend: { botId, trimmed in
            Task { await model.sendPromptInBot(trimmed, botId: botId) }
          },
          onOpenConversation: {
            summonBotRequest = nil
            selectDestination(.bot)
          },
          onDismiss: { summonBotRequest = nil }
        )
      }
      if commandPaletteShown {
        ForgeCommandPaletteOverlay(
          model: model,
          enabledSubsystems: enabledSubsystems,
          isPresented: $commandPaletteShown,
          activeSubsystemId: $activeSubsystemId,
          settingsTab: $settingsTab,
          activityFilter: $activityFilter,
          extensionsTab: $extensionsTab,
          onSelectDestination: selectDestination
        )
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
      if rightRailPane == .activity { rightRailPane = .none }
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
    case .requirements:
      if model.page != .requirement { model.page = .requirement }
      Task {
        await model.loadGlobalActivityIfNeeded()
        if model.repoId != nil { await model.loadPage() }
      }
    case .activity:
      if rightRailPane == .activity { rightRailPane = .none }
      Task { await model.loadGlobalActivityIfNeeded() }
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
        async let pluginsTask: Void = model.loadPluginsPage()
        async let catalogTask: Bool? = model.refreshExtensionCatalog()
        _ = await (pluginsTask, catalogTask)
      }
    case .usage:
      settingsTab = .usage
      if destination != .settings { destinationRaw = DetaillessDestination.settings.rawValue }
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
          if backHistory.last?.subsystemId == nil && backHistory.last?.destination == destination {
            _ = backHistory.popLast()
          }
        }
      )
    } else {
      switch destination {
      case .bot:
        BotWorkspaceView(
          model: model, sidebarCollapsed: $sidebarCollapsed,
          inspectorVisible: inspectorVisibleBinding,
          clientMode: clientModeBinding)
      case .requirements:
        RequirementsWorkspaceView(
          model: model, sidebarCollapsed: $sidebarCollapsed, selectedTaskId: $selectedTaskItemId,
          onContinueInBot: {
            summonBotRequest = ForgeBotSummonRequest(prompt: $0, contextTitle: "任务")
          })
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
        SettingsWorkspaceView(
          model: model,
          sidebarCollapsed: $sidebarCollapsed,
          tab: .constant(.usage),
          onBackToApp: returnFromSettings
        )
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
      sidebarCollapsed.toggle()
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
        runningCount: model.cachedGlobalRunningCount,
        libraryExpanded: $libraryExpanded,
        onSelectDestination: selectDestination,
        onSelectSubsystem: openSubsystem,
        onOpenSubsystemsCatalog: {
          extensionsTab = .subsystems
          selectDestination(.plugins)
        },
        onOpenCommandPalette: {
          withAnimation(reduceMotion ? nil : .easeOut(duration: 0.12)) {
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
