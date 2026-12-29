import AppKit
import Combine
import ForgeBrowserHost
import ForgeExtensionHost
import SwiftUI
import UniformTypeIdentifiers

enum ForgeRightRailPane: Equatable { case none, inspector, activity, browser, document }

/// Single-router Canvas-on-Glass desktop shell.
/// One navigation state (`destination`), optional direct Subsystem host (`activeSubsystemId`),
/// one unified scrollable translucent sidebar (hidden on dedicated Settings), and one 44pt canvas surface.
struct ForgeShellView: View {
  let model: NativeWorkspace
  @ObservedObject private var extensionHost: ForgeExtensionHostCoordinator
  @ObservedObject var navigationStore: NavigationAndSearchStore
  @ObservedObject private var globalActivityStore: GlobalActivityStore
  @ObservedObject private var userRequestsStatusStore: UserRequestsStatusStore
  @ObservedObject private var executionRegistry: ExecutionSessionRegistry
  @State private var scopeRevision: UInt64 = 0
  @EnvironmentObject private var appearanceStore: ForgeAppearanceStore
  @Environment(\.forgeTheme) private var theme
  @Environment(\.forgeLocaleId) private var localeId
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  @SceneStorage("forge.v3.destination") var destinationRaw = DetaillessDestination.bot
    .rawValue
  @AppStorage("forge.v3.clientMode") var clientModeRaw = ForgeClientMode.bot.rawValue
  @SceneStorage("forge.v3.libraryExpanded") private var libraryExpanded = false
  @State private var activeSubsystemId: String?
  @State private var settingsTab: SettingsTab = .general
  @State private var lastNonSettingsDestination: DetaillessDestination = .bot
  @State private var lastNonSettingsSubsystemId: String?
  @State private var lastNonBrowserDestination: DetaillessDestination = .bot
  @State private var sidebarCollapsedBeforeSettings: Bool?
  @State private var backHistory: [ForgeShellHistoryEntry] = []
  @State private var forwardHistory: [ForgeShellHistoryEntry] = []
  @State private var isReplayingHistory = false
  @State private var automationTab: AutomationTab = .workflows
  @State private var selectedTaskItemId: String?
  @State private var extensionsTab: ExtensionsHubTab = .plugins
  @SceneStorage("forge.v3.sidebarWidth") private var sidebarWidth: Double = ForgePaneWidthSpec.sidebar.defaultWidth
  @SceneStorage("forge.v3.browserSplitWidth") private var browserSplitWidth: Double = ForgePaneWidthSpec.browser.defaultWidth
  @SceneStorage("forge.v4.documentSplitWidth") private var documentSplitWidth: Double = ForgePaneWidthSpec.document.defaultWidth
  @SceneStorage("forge.v4.activityRailWidth") private var activityRailWidth: Double = ForgePaneWidthSpec.activity.defaultWidth
  @SceneStorage("forge.v4.inspectorRailWidth") private var inspectorRailWidth: Double = ForgePaneWidthSpec.inspector.defaultWidth
  @SceneStorage("forge.v4.sidebarCollapsed") var sidebarCollapsed = true
  @State private var shellContainerWidth: Double = 1080
  @State private var rightRailPane: ForgeRightRailPane = .none
  @State private var activeDocumentRequest: ForgeDocumentWorkspaceRequest?
  @State private var documentExpanded = false
  @State private var activityPanelSelectedId: String?
  @State private var activityPanelJumpToken: UInt64 = 0
  @State private var activityReturnMessageId: String?
  @State private var activityReturnClientMode: ForgeClientMode?
  @State private var commandPaletteShown = false
  @State private var summonBotRequest: ForgeBotSummonRequest? = nil
  @State private var quickComposerTriggeredActivity = false
  @State private var creatingBotFromRouter = false

  init(model: NativeWorkspace) {
    self.model = model
    self._extensionHost = ObservedObject(wrappedValue: model.extensionHost)
    self._navigationStore = ObservedObject(wrappedValue: model.navigationStore)
    self._globalActivityStore = ObservedObject(wrappedValue: model.globalActivityStore)
    self._userRequestsStatusStore = ObservedObject(wrappedValue: model.userRequestsStatusStore)
    self._executionRegistry = ObservedObject(wrappedValue: model.executionRegistry)
  }

  var destination: DetaillessDestination {
    DetaillessDestination(rawValue: destinationRaw) ?? .bot
  }

  private var clientMode: ForgeClientMode {
    ForgeClientMode(rawValue: clientModeRaw) ?? .bot
  }

  var isSettingsSurface: Bool {
    activeSubsystemId == nil && destination == .settings
  }

  private var navigationBindings: ForgeShellNavigationBindings {
    ForgeShellNavigationBindings(
      activeSubsystemId: $activeSubsystemId,
      lastNonSettingsDestination: $lastNonSettingsDestination,
      lastNonSettingsSubsystemId: $lastNonSettingsSubsystemId,
      lastNonBrowserDestination: $lastNonBrowserDestination,
      sidebarCollapsedBeforeSettings: $sidebarCollapsedBeforeSettings,
      backHistory: $backHistory,
      forwardHistory: $forwardHistory,
      isReplayingHistory: $isReplayingHistory,
      rightRailPane: $rightRailPane
    )
  }

  private func captureBotReturnAnchor(messageId: String? = nil, sourceLabel: String? = nil) {
    navigationStore.botReturnAnchor = BotReturnAnchor(
      botId: model.selectedBotId, botName: model.activeBot.name,
      threadId: model.selectedThreadId, messageId: messageId, sourceLabel: sourceLabel
    )
  }

  var inspectorVisibleBinding: Binding<Bool> {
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

  var clientModeBinding: Binding<ForgeClientMode> {
    Binding(
      get: { clientMode },
      set: { nextMode in
        navigationStore.botReturnAnchor = ForgePaneLayoutState.resolvedModeToggleAnchor(
          currentMode: clientMode,
          nextMode: nextMode,
          existingAnchor: navigationStore.botReturnAnchor,
          botId: model.selectedBotId,
          botName: model.activeBot.name,
          threadId: model.selectedThreadId
        )
        clientModeRaw = nextMode.rawValue
        rightRailPane = ForgePaneLayoutState.rightRailPaneAfterModeSwitch(
          current: rightRailPane,
          nextMode: nextMode
        )
      }
    )
  }

  private var activeLiveActivity: AgentLiveActivity? {
    model.streamState(for: model.activeConversationId).liveActivity ?? model.liveActivity
  }

  private var showsGlobalActivityCorner: Bool {
    !isSettingsSurface
  }

  private var enabledSubsystems: [ForgeExtensionRegistryEntry] {
    extensionHost.entries.filter { $0.kind == .subsystem && $0.enabled }
  }

  private var shellLayout: some View {
    GeometryReader { proxy in
      let containerWidth = Double(max(proxy.size.width, 380))
      let activeSidebarWidth: CGFloat = (!sidebarCollapsed && !isSettingsSurface)
        ? ForgePaneLayoutState.clampedWidth(raw: sidebarWidth, spec: .sidebar, containerWidth: containerWidth, reservedOtherWidth: 0) : 0
      let reserved = Double(activeSidebarWidth)
      let maxSidebarWidth = ForgePaneLayoutState.dynamicMaxWidth(for: .sidebar, containerWidth: containerWidth, reservedOtherWidth: 0)
      let maxBrowserWidth = ForgePaneLayoutState.dynamicMaxWidth(for: .browser, containerWidth: containerWidth, reservedOtherWidth: reserved)
      let maxActivityWidth = ForgePaneLayoutState.dynamicMaxWidth(for: .activity, containerWidth: containerWidth, reservedOtherWidth: reserved)
      let activeActivityWidth = ForgePaneLayoutState.clampedWidth(raw: activityRailWidth, spec: .activity, containerWidth: containerWidth, reservedOtherWidth: reserved)
      HStack(spacing: 0) {
        if !sidebarCollapsed && !isSettingsSurface {
          sidebarColumn.frame(width: activeSidebarWidth).layoutPriority(2).forgeSidebarGlass(theme: theme)
            .overlay(alignment: .trailing) {
              SidebarResizeHandle(sidebarWidth: $sidebarWidth, maxAvailableWidth: maxSidebarWidth, onCollapse: { sidebarCollapsed = true })
            }
            .transition(reduceMotion ? .identity : .move(edge: .leading).combined(with: .opacity))
        }
        destinationSurface(
          activeSubsystemId: $activeSubsystemId,
          backHistory: $backHistory,
          selectedTaskItemId: $selectedTaskItemId,
          automationTab: $automationTab,
          extensionsTab: $extensionsTab,
          settingsTab: $settingsTab,
          summonBotRequest: $summonBotRequest,
          nav: navigationBindings
        )
          .environment(\.forgeSidebarCollapsed, isSettingsSurface ? false : sidebarCollapsed)
          .environment(
            \.forgeReserveActivityCornerSpace,
            rightRailPane == .none && showsGlobalActivityCorner
          )
          .frame(minWidth: 360, maxWidth: .infinity, maxHeight: .infinity)
          .clipped()
          .layoutPriority(1)
        BrowserSplitDrawerSlot(
          isOpen: browserSplitOpenBinding, destination: destination,
          isSettingsSurface: isSettingsSurface,
          reduceMotion: reduceMotion, maxAvailableWidth: maxBrowserWidth,
          onSelectDestination: { selectDestination($0, nav: navigationBindings) },
          onRestorePreviousDestination: {
            let target = lastNonBrowserDestination == .browser ? .bot : lastNonBrowserDestination
            selectDestination(target, nav: navigationBindings)
          },
          onContinueInBot: {
            summonBotRequest = ForgeBotSummonRequest(prompt: $0, contextTitle: L10n.t("shell.context.builtinBrowser"))
          }
        )

        DocumentWorkspaceDrawerSlot(
          request: activeDocumentRequest, isOpen: rightRailPane == .document, isSettingsSurface: isSettingsSurface,
          availableWidth: proxy.size.width - activeSidebarWidth, drawerWidth: $documentSplitWidth,
          isExpanded: $documentExpanded, model: model, extensionHost: extensionHost, reduceMotion: reduceMotion,
          onLocateMessage: { selectDestination(.bot, nav: navigationBindings); ForgeWindowRouter.shared.send(.returnToMessage($0)) },
          onClose: { rightRailPane = .none; documentExpanded = false }
        )
        if isActivityPanelOpen && !isSettingsSurface {
          ForgeSplitHandle(width: $activityRailWidth, edge: .leading, spec: .activity, dynamicMaxWidth: maxActivityWidth, tooltipKey: "activity.resizeHint")
          ActivityCornerPanelView(
            globalActivityStore: model.globalActivityStore,
            automationStore: model.automationStore,
            scopedActivityItems: model.cachedScopedActivityItems,
            globalActivityItems: model.globalActivityItems,
            conversationActivities: BotLiveFeedbackProjection.conversationActivities(
              thread: model.thread, liveActivity: activeLiveActivity, isBusy: model.isActiveThreadBusy
            ),
            artifacts: BotArtifactsCollector.collect(thread: model.thread, botName: model.activeBot.name, browserTabs: ForgeBrowserStore.shared.tabs),
            liveActivity: activeLiveActivity, isBusy: model.hasAnyRunningExecution,
            selectedItemId: $activityPanelSelectedId,
            jumpToken: activityPanelJumpToken,
            onRefreshAutopilot: { await model.refreshPlanningAutopilotStatuses() },
            onClose: {
              rightRailPane = .none; activityReturnMessageId = nil; activityReturnClientMode = nil
            },
            onReturnToMessage: activityReturnMessageId.map { messageId in {
              let returnMode = activityReturnClientMode ?? .bot
              rightRailPane = .none; activityReturnMessageId = nil; activityReturnClientMode = nil
              if returnMode == .bot { clientModeBinding.wrappedValue = .bot }
              selectDestination(.bot, nav: navigationBindings); ForgeWindowRouter.shared.send(.returnToMessage(messageId))
            }},
            onLocateMessage: { messageId in
              selectDestination(.bot, nav: navigationBindings); ForgeWindowRouter.shared.send(.returnToMessage(messageId))
            },
            onFollowUpActivity: { prompt in
              activityReturnMessageId = nil; activityReturnClientMode = nil
              selectDestination(.bot, nav: navigationBindings); model.draft = prompt
            },
            onSendSteeringNote: { runId, text in
              try await model.runtimeBotControlStore.sendSteeringNote(runId: runId, text: text)
            },
            onLoadSteeringNotes: { runId in
              await model.runtimeBotControlStore.fetchSteeringNotes(runId: runId)
            },
            onLoadSteeringNotesThrowing: { runId in
              try await model.runtimeBotControlStore.fetchSteeringNotesThrowing(runId: runId)
            },
            onContinueInBot: { itemId in
              rightRailPane = .none; activityReturnMessageId = nil; activityReturnClientMode = nil
              summonBotRequest = ForgeBotSummonRequest(
                prompt: L10n.t("shell.continueTaskPrompt", itemId),
                contextTitle: L10n.t("shell.context.activity")
              )
            }
          )
          .frame(width: activeActivityWidth).frame(maxHeight: .infinity)
          .transition(reduceMotion ? .identity : .move(edge: .trailing).combined(with: .opacity))
        }
      }
      .onAppear { shellContainerWidth = containerWidth }
      .onChange(of: containerWidth) { nextWidth in
        if abs(shellContainerWidth - nextWidth) > 1 { shellContainerWidth = nextWidth }
      }
    }
    .animation(reduceMotion ? nil : ForgeTheme.interactiveSpring, value: sidebarCollapsed)
    .animation(reduceMotion ? nil : ForgeTheme.interactiveSpring, value: isSettingsSurface)
    .animation(reduceMotion ? nil : ForgeTheme.interactiveSpring, value: rightRailPane)
    .onChange(of: model.selectedThreadId) { nextThreadId in
      navigationStore.botReturnAnchor = ForgePaneLayoutState.reconciledBotReturnAnchor(
        navigationStore.botReturnAnchor,
        selectedBotId: model.selectedBotId,
        selectedThreadId: nextThreadId
      )
    }
    .onChange(of: model.selectedBotId) { nextBotId in
      navigationStore.botReturnAnchor = ForgePaneLayoutState.reconciledBotReturnAnchor(
        navigationStore.botReturnAnchor,
        selectedBotId: nextBotId,
        selectedThreadId: model.selectedThreadId
      )
    }
    .overlay(alignment: .topLeading) {
      if !isSettingsSurface { fixedSidebarToggleButton.padding(.leading, 78).padding(.top, 8) }
    }
    .forgeWindowMaterial(theme: theme)
    .toolbarBackground(.hidden, for: .windowToolbar)
    .toolbar(.hidden, for: .windowToolbar)

    .task {
      async let catalogTask: Bool? = model.refreshExtensionCatalog()
      async let activityTask: Void = model.loadGlobalActivityIfNeeded()
      _ = await (catalogTask, activityTask)
    }
  }

  private var navigationSurface: some View {
    shellLayout.onReceive(ForgeWindowRouter.shared.routes) { handleWindowRoute($0) }
  }

  private func handleWindowRoute(_ route: ForgeWindowRoute) {
    switch route {
    case .navigateDestination(let next):
      selectDestination(next, nav: navigationBindings)
    case .toggleSettings:
      if isSettingsSurface { returnFromSettings(nav: navigationBindings) } else { selectDestination(.settings, nav: navigationBindings) }
    case .openCredentialVault:
      settingsTab = .credentials
      selectDestination(.settings, nav: navigationBindings)
    case .openSettingsTab(let target):
      settingsTab = target
      selectDestination(.settings, nav: navigationBindings)
    case .openTaskItem(let itemId):
      if !itemId.isEmpty { selectedTaskItemId = itemId }
      selectDestination(.requirements, nav: navigationBindings)
    case .openExtensionsTab(let target):
      extensionsTab = target
      selectDestination(.plugins, nav: navigationBindings)
    case .openSubsystem(let id):
      openSubsystem(id, nav: navigationBindings)
    case .openAutomationTab(let tab):
      automationTab = tab
      selectDestination(.workflows, nav: navigationBindings)
    case .openWorkflowCanvas(let wfId):
      automationTab = .workflows
      if let wfId, !wfId.isEmpty {
        navigationStore.pendingCanvasWorkflowId = wfId
      }
      selectDestination(.workflows, nav: navigationBindings)
    case .openKnowledgeMemory(let memoryId):
      if !memoryId.isEmpty {
        navigationStore.pendingKnowledgeMemoryId = memoryId
      }
      selectDestination(.knowledge, nav: navigationBindings)
    case .toggleSidebar:
      toggleSidebarMode()
    case .toggleClientMode:
      withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
        clientModeBinding.wrappedValue = (clientMode == .bot ? .agent : .bot)
      }
    case .openInspector:
      if destination != .bot || activeSubsystemId != nil { selectDestination(.bot, nav: navigationBindings) }
      if rightRailPane != .inspector {
        let transition = ForgePaneLayoutState.resolvedInspectorToggle(
          currentMode: clientMode,
          currentPane: rightRailPane
        )
        withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
          if transition.switchedFromBot {
            navigationStore.botReturnAnchor = ForgePaneLayoutState.resolvedModeToggleAnchor(
              currentMode: clientMode,
              nextMode: transition.nextMode,
              existingAnchor: navigationStore.botReturnAnchor,
              botId: model.selectedBotId,
              botName: model.activeBot.name,
              threadId: model.selectedThreadId
            )
            clientModeRaw = transition.nextMode.rawValue
          }
          if rightRailPane == .activity {
            activityReturnMessageId = nil
            activityReturnClientMode = nil
          }
          rightRailPane = .inspector
        }
      }
    case .toggleInspector:
      if destination != .bot || activeSubsystemId != nil { selectDestination(.bot, nav: navigationBindings) }
      let transition = ForgePaneLayoutState.resolvedInspectorToggle(
        currentMode: clientMode,
        currentPane: rightRailPane
      )
      withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
        if transition.switchedFromBot {
          navigationStore.botReturnAnchor = ForgePaneLayoutState.resolvedModeToggleAnchor(
            currentMode: clientMode,
            nextMode: transition.nextMode,
            existingAnchor: navigationStore.botReturnAnchor,
            botId: model.selectedBotId,
            botName: model.activeBot.name,
            threadId: model.selectedThreadId
          )
          clientModeRaw = transition.nextMode.rawValue
        }
        if rightRailPane == .activity && transition.nextPane != .activity {
          activityReturnMessageId = nil
          activityReturnClientMode = nil
        }
        rightRailPane = transition.nextPane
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
      if let itemId = req.itemId, !itemId.isEmpty {
        activityPanelSelectedId = itemId
        activityPanelJumpToken &+= 1
      }
      activityReturnMessageId = req.sourceMessageId
      rightRailPane = .activity
    case .openDocumentWorkspace(let req):
      activeDocumentRequest = req; rightRailPane = .document
      if !sidebarCollapsed { sidebarCollapsed = true }
    case .summonBot(let req):
      summonBotRequest = req
    case .openCreateBotSheet:
      creatingBotFromRouter = true
    case .toggleBrowserSplit, .openBrowserPane, .returnToMessage, .openBotSpotlight:
      break
    }
  }

  private var rightRailReservedWidth: CGFloat {
    let sb: Double = (!sidebarCollapsed && !isSettingsSurface) ? min(max(sidebarWidth, 212), 360) : 0
    return ForgePaneLayoutState.rightRailReservedWidth(
      pane: rightRailPane, isSettingsSurface: isSettingsSurface, destination: destination,
      containerWidth: shellContainerWidth, sidebarWidth: sb, browserWidth: browserSplitWidth,
      documentWidth: documentSplitWidth, documentExpanded: documentExpanded,
      activityWidth: activityRailWidth, inspectorWidth: inspectorRailWidth
    )
  }

  var body: some View {
    let _ = scopeRevision
    let _ = localeId
    navigationSurface
      .overlay(alignment: .topTrailing) {
        if rightRailPane == .none && showsGlobalActivityCorner {
          let runningItems = model.globalActivityItems.filter {
            $0.actuallyRunning || $0.status == .running || $0.status == .queued
          }
          ForgeShellActivityCornerView(
            items: runningItems,
            busy: model.hasAnyRunningExecution,
            liveActivityTitle: activeLiveActivity?.lastActivity ?? activeLiveActivity?.phase,
            onSelectItem: { item in
              activityReturnClientMode = clientMode
              activityReturnMessageId = nil
              activityPanelSelectedId = item.id
              activityPanelJumpToken &+= 1
              rightRailPane = .activity
            },
            onOpenPanel: {
              activityReturnClientMode = clientMode
              activityReturnMessageId = nil
              rightRailPane = .activity
            }
          )
        }
      }
      .ignoresSafeArea(.container, edges: .top)
      .overlay { shellOverlays }
      .sheet(isPresented: $creatingBotFromRouter) {
        BotEditorSheet(
          input: BotEditorInput(
            bots: model.bots,
            apiProfiles: model.localApiSettings?.profiles ?? [],
            codexSignedIn: model.codexChatgptStatus?.signedIn == true,
            projects: model.projects
          ),
          editingBot: nil,
          onSave: { _ = model.createBot(from: $0) },
          onDismiss: { creatingBotFromRouter = false }
        )
      }
      .onReceive(
        Publishers.MergeMany([
          model.$projects.dropFirst().map { _ in () }.eraseToAnyPublisher(),
          model.$semanticProjects.dropFirst().map { _ in () }.eraseToAnyPublisher(),
          model.$selectedProjectId.dropFirst().map { _ in () }.eraseToAnyPublisher(),
          model.$repoId.dropFirst().map { _ in () }.eraseToAnyPublisher(),
          model.$bots.dropFirst().map { _ in () }.eraseToAnyPublisher(),
          model.$selectedBotId.dropFirst().map { _ in () }.eraseToAnyPublisher(),
          model.$selectedThreadId.dropFirst().map { _ in () }.eraseToAnyPublisher(),
          model.$error.dropFirst().map { _ in () }.eraseToAnyPublisher(),
        ]).receive(on: RunLoop.main)
      ) { _ in scopeRevision &+= 1 }
  }

  private var shellOverlays: some View {
    ZStack {
      if let req = summonBotRequest {
        ForgeBotQuickComposerOverlay(
          bots: model.bots,
          initialBotId: model.selectedBotId,
          runningBotIds: model.runningBotIds,
          pendingDecisionCountByBot: Dictionary(
            uniqueKeysWithValues: model.bots.compactMap { bot in
              let count = model.cachedPendingDecisionCards(forBot: bot.id).count
              return count > 0 ? (bot.id, count) : nil
            }
          ),
          rightRailReservedWidth: rightRailReservedWidth,
          request: req,
          onSend: { botId, trimmed in
            quickComposerTriggeredActivity = true
            Task {
              if await model.sendPromptInBot(trimmed, botId: botId) != nil {
                summonBotRequest = nil; selectDestination(.bot, nav: navigationBindings)
              }
            }
          },
          onOpenConversation: { summonBotRequest = nil; selectDestination(.bot, nav: navigationBindings) },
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
          extensionsTab: $extensionsTab,
          onSelectDestination: { selectDestination($0, nav: navigationBindings) }
        )
      }
    }

  }

  private func toggleSidebarMode() {
    if isSettingsSurface {
      returnFromSettings(nav: navigationBindings)
      return
    }
    withAnimation(reduceMotion ? nil : .spring(response: 0.28, dampingFraction: 0.86)) {
      sidebarCollapsed.toggle()
    }
  }

  private var fixedSidebarToggleButton: some View {
    SidebarModeToggleButton(
      sidebarCollapsed: sidebarCollapsed,
      hasIndicator: sidebarCollapsed && (model.hasAnyRunningExecution || !model.cachedPendingDecisionCards.isEmpty),
      action: toggleSidebarMode
    )
  }

  // MARK: - Sidebar

  private var sidebarColumn: some View {
    VStack(alignment: .leading, spacing: 0) {
      ShellSidebarHeaderBar(
        backDisabled: backHistory.isEmpty,
        forwardDisabled: forwardHistory.isEmpty,
        navigateBack: { navigateBack(nav: navigationBindings) },
        navigateForward: { navigateForward(nav: navigationBindings) },
        onOpenCommandPalette: {
          withAnimation(reduceMotion ? nil : .easeOut(duration: 0.12)) {
            commandPaletteShown = true
          }
        },
        showNewThread: clientMode == .agent,
        onNewThread: {
          selectDestination(.bot, nav: navigationBindings)
          if model.thread?.messages.isEmpty != true || !model.draft.isEmpty {
            model.newThread()
          }
        }
      )

      // Unified scrollable sidebar: navigation tools + subsystems + library + Bot switcher + Pinned + Projects + Recents
      ForgeSidebarContextList(
        model: model,
        destination: destination,
        isBrowserOpen: rightRailPane == .browser || destination == .browser,
        activeSubsystemId: activeSubsystemId,
        enabledSubsystems: enabledSubsystems,
        pendingDecisionCount: model.totalPendingDecisionCount(forBot: model.selectedBotId),
        runningCount: model.cachedGlobalRunningCount,
        libraryExpanded: $libraryExpanded,
        onSelectDestination: { selectDestination($0, nav: navigationBindings) },
        onSelectSubsystem: { openSubsystem($0, nav: navigationBindings) },
        onOpenSubsystemsCatalog: {
          extensionsTab = .subsystems
          selectDestination(.plugins, nav: navigationBindings)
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
        error: Binding(get: { model.error }, set: { model.error = $0 }),
        onSelectSettings: { selectDestination(.settings, nav: navigationBindings) }
      )
    }
  }
}
