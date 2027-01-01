import AppKit
import ForgeExtensionHost
import SwiftUI
import UniformTypeIdentifiers

/// Unified scrollable sidebar body (Codex-style):
/// primary navigation tools, enabled subsystems, collapsible library links,
/// Bot switcher, Pinned threads, Projects quick-access, and Recent threads
/// all scroll together in one continuous ForgeScrollView.
struct ForgeSidebarContextList: View {
  let model: NativeWorkspace
  @ObservedObject private var userRequestsStatusStore: UserRequestsStatusStore
  @ObservedObject private var executionRegistry: ExecutionSessionRegistry
  @ObservedObject private var automationStore: AutomationWorkspaceStore
  @ObservedObject private var runtimeBotControlStore: RuntimeBotControlStore
  @ObservedObject private var governanceStore: WorkflowGovernanceStore
  let destination: DetaillessDestination
  let isBrowserOpen: Bool
  let activeSubsystemId: String?
  let enabledSubsystems: [ForgeExtensionRegistryEntry]
  let pendingDecisionCount: Int
  let runningCount: Int
  @Binding var libraryExpanded: Bool
  let onSelectDestination: (DetaillessDestination) -> Void
  let onSelectSubsystem: (String) -> Void
  let onOpenSubsystemsCatalog: () -> Void
  let onOpenCommandPalette: () -> Void
  let onAddLocalProject: () -> Void

  init(
    model: NativeWorkspace,
    destination: DetaillessDestination,
    isBrowserOpen: Bool = false,
    activeSubsystemId: String?,
    enabledSubsystems: [ForgeExtensionRegistryEntry],
    pendingDecisionCount: Int,
    runningCount: Int,
    libraryExpanded: Binding<Bool>,
    onSelectDestination: @escaping (DetaillessDestination) -> Void,
    onSelectSubsystem: @escaping (String) -> Void,
    onOpenSubsystemsCatalog: @escaping () -> Void,
    onOpenCommandPalette: @escaping () -> Void,
    onAddLocalProject: @escaping () -> Void
  ) {
    self.model = model
    self._userRequestsStatusStore = ObservedObject(wrappedValue: model.userRequestsStatusStore)
    self._executionRegistry = ObservedObject(wrappedValue: model.executionRegistry)
    self._automationStore = ObservedObject(wrappedValue: model.automationStore)
    self._runtimeBotControlStore = ObservedObject(wrappedValue: model.runtimeBotControlStore)
    self._governanceStore = ObservedObject(wrappedValue: model.governanceStore)
    self.destination = destination
    self.isBrowserOpen = isBrowserOpen
    self.activeSubsystemId = activeSubsystemId
    self.enabledSubsystems = enabledSubsystems
    self.pendingDecisionCount = pendingDecisionCount
    self.runningCount = runningCount
    self._libraryExpanded = libraryExpanded
    self.onSelectDestination = onSelectDestination
    self.onSelectSubsystem = onSelectSubsystem
    self.onOpenSubsystemsCatalog = onOpenSubsystemsCatalog
    self.onOpenCommandPalette = onOpenCommandPalette
    self.onAddLocalProject = onAddLocalProject
  }

  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @AppStorage("forge.v4.showProjectsInSidebar") private var showProjectsInSidebar = false
  @State private var projectsExpanded = true
  @State private var showAllRecentThreads = false
  @State private var archivedExpanded = false
  @State private var renamingThreadId: String?
  @State private var activeActionThreadId: String?
  @State private var renameDraft = ""
  @State private var editingBotSheet: ForgeBotProfile?
  @State private var creatingBotSheet = false
  @State private var botSwitcherPresented = false
  @State private var disablingSubsystemIds: Set<String> = []
  @FocusState private var renameInputFocused: Bool

  private func partitionThreads() -> (pinned: [ChatThread], recent: [ChatThread], archived: [ChatThread]) {
    var pinned: [ChatThread] = []
    var recent: [ChatThread] = []
    var archived: [ChatThread] = []
    for thread in model.activeBotThreads {
      if thread.isArchived == true {
        archived.append(thread)
      } else if thread.isPinned == true {
        pinned.append(thread)
      } else if thread.hasMessages || model.isThreadRunning(thread.id) {
        recent.append(thread)
      }
    }
    return (pinned, recent, archived)
  }

  var body: some View {
    let (pinned, recent, archived) = partitionThreads()
    ForgeScrollView {
      LazyVStack(alignment: .leading, spacing: 2) {
        botContextHeader
        Rectangle()
          .fill(theme.strokes.hairline.color.opacity(0.55))
          .frame(height: 0.5)
          .padding(.horizontal, 6)
          .padding(.vertical, 4)
        let botRunning = !executionRegistry.runningBotIds.isEmpty || executionRegistry.hasAnyRunning
        let workflowsRunning = automationStore.schedulesActionLoading
          || automationStore.schedules.contains {
            $0.enabled && ($0.pausedReason?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
          }
        let pendingFlywheelCount = MissionLiveStatusRibbonLogic.flywheelPendingCount(
          recalled: runtimeBotControlStore.recalledWorkflowMemories,
          all: runtimeBotControlStore.workflowMemories,
          catalog: governanceStore.workflowCatalog
        )
        ForgeSidebarToolsSection(
          destination: destination,
          isBrowserOpen: isBrowserOpen,
          activeSubsystemId: activeSubsystemId,
          enabledSubsystems: enabledSubsystems,
          pendingDecisionCount: pendingDecisionCount,
          pendingFlywheelCount: pendingFlywheelCount,
          runningCount: runningCount,
          botRunning: botRunning,
          workflowsRunning: workflowsRunning,
          libraryExpanded: $libraryExpanded,
          onSelectDestination: onSelectDestination,
          onSelectSubsystem: onSelectSubsystem,
          onOpenSubsystemsCatalog: onOpenSubsystemsCatalog,
          disablingSubsystemIds: disablingSubsystemIds,
          onDisableSubsystem: { sub in
            guard !disablingSubsystemIds.contains(sub.id) else { return }
            disablingSubsystemIds.insert(sub.id)
            let targetId = sub.id
            Task { @MainActor in
              defer { disablingSubsystemIds.remove(targetId) }
              do {
                _ = try await ForgeBridge.request(
                  "ext_mutate_def",
                  [
                    "action": "set_enabled",
                    "kind": sub.kind.rawValue,
                    "id": targetId,
                    "enabled": false,
                  ]
                )
                _ = await model.refreshExtensionCatalog()
                if activeSubsystemId == targetId {
                  onSelectDestination(.bot)
                }
              } catch {
                model.error = ForgeBridgeErrorLocalizer.presentableNotice(
                  error.localizedDescription
                ).message
              }
            }
          }
        )
        if !pinned.isEmpty {
          pinnedThreadsSection(pinned)
        }
        if showProjectsInSidebar {
          let runningRepoIds = Set(
            model.threads.compactMap { model.isThreadRunning($0.id) ? $0.repoId : nil }
          )
          ForgeSidebarProjectsSection(
            projects: model.projects,
            activeRepoId: model.repoId,
            runningRepoIds: runningRepoIds,
            destination: destination,
            projectsExpanded: $projectsExpanded,
            onOpenProject: { repoId in
              model.openProject(repoId)
              onSelectDestination(.project)
            },
            onRemoveProject: { repoId in
              model.removeProjectFromList(repoId)
            },
            onAddLocalProject: onAddLocalProject
          )
        }
        recentThreadsSection(recent, hasPinned: !pinned.isEmpty)
        if !archived.isEmpty {
          archivedThreadsSection(archived)
        }
      }
      .padding(.horizontal, 8)
      .padding(.top, 4)
      .padding(.bottom, 12)
    }
    .sheet(isPresented: $creatingBotSheet) {
      BotEditorSheet(
        input: BotEditorInput(
          bots: model.bots,
          apiProfiles: model.localApiSettings?.profiles ?? [],
          codexSignedIn: model.codexChatgptStatus?.signedIn == true,
          projects: model.projects
        ),
        editingBot: nil,
        onSave: { _ = model.createBot(from: $0) },
        onDismiss: { creatingBotSheet = false }
      )
    }
    .sheet(item: $editingBotSheet) { bot in
      BotEditorSheet(
        input: BotEditorInput(
          bots: model.bots,
          apiProfiles: model.localApiSettings?.profiles ?? [],
          codexSignedIn: model.codexChatgptStatus?.signedIn == true,
          projects: model.projects
        ),
        editingBot: bot,
        onSave: { model.updateBot(bot.id, from: $0) },
        onDelete: { model.deleteBot(bot.id) },
        onDismiss: { editingBotSheet = nil }
      )
    }
  }

  // MARK: - Active Bot Switcher

  private func computePendingDecisionCountByBot() -> [String: Int] {
    var counts: [String: Int] = [:]
    for bot in model.bots {
      let c = model.totalPendingDecisionCount(forBot: bot.id)
      if c > 0 { counts[bot.id] = c }
    }
    return counts
  }

  private var botContextHeader: some View {
    let runningBots = model.runningBotIds
    let pendingByBot = computePendingDecisionCountByBot()
    let indicator = ForgeBotSwitcherChromeLogic.indicatorState(
      selectedBotId: model.selectedBotId,
      currentHasPending: false,
      runningBotIds: runningBots,
      pendingDecisionCountByBot: pendingByBot.filter { $0.key != model.selectedBotId }
    )
    let otherBotPending = indicator == .otherPending
    let otherBotRunning = indicator == .otherRunning
    return HStack(spacing: 4) {
      Button {
        botSwitcherPresented.toggle()
      } label: {
        HStack(spacing: 5) {
          ForgeBotMascotView(
            isTyping: runningBots.contains(model.selectedBotId),
            overrideStyle: model.activeBotMascotStyle,
            scale: 0.16
          )
          .frame(width: 15, height: 15)
          Text(model.activeBot.name)
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(theme.ink.secondary.color)
            .lineLimit(1)
          if otherBotPending {
            Circle()
              .fill(theme.semantic.decision.color)
              .frame(width: 5.5, height: 5.5)
          } else if otherBotRunning {
            ForgeStatusDot(status: .running, size: 5.5)
          }
          ForgeIcon(.chevronDown, size: 9)
            .foregroundStyle(theme.ink.tertiary.color)
        }
        .padding(.horizontal, 6)
        .frame(height: 22)
        .forgeHoverFill(cornerRadius: 6)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .fixedSize()
      .help(L10n.t("sidebar.botSwitcherHelp"))
      .popover(isPresented: $botSwitcherPresented, arrowEdge: .bottom) {
        ForgeCompactBotMenuPopover(
          bots: model.bots,
          selectedBotId: model.selectedBotId,
          runningBotIds: runningBots,
          pendingDecisionCountByBot: pendingByBot,
          onSelectBot: { model.selectBot($0) },
          onCreateBot: { creatingBotSheet = true },
          onEditActiveBot: { editingBotSheet = model.activeBot },
          manageTitle: L10n.t("sidebar.manageAllBots"),
          onManageBots: {
            ForgeWindowRouter.shared.openSettings(SettingsTab.bot)
          },
          onDismiss: { botSwitcherPresented = false }
        )
      }

      Spacer(minLength: 4)

      Button {
        creatingBotSheet = true
      } label: {
        ForgeIcon(.plus, size: 12)
          .foregroundStyle(theme.ink.tertiary.color)
          .frame(width: 24, height: 24)
          .contentShape(Rectangle())
          .forgeHoverFill(cornerRadius: 6)
      }
      .buttonStyle(.plain)
      .help(L10n.t("sidebar.createBot"))
      .accessibilityLabel(L10n.t("sidebar.createBot"))

      Button {
        ForgeWindowRouter.shared.openSettings(SettingsTab.bot)
      } label: {
        ForgeIcon(.slidersHorizontal, size: 11.5)
          .foregroundStyle(theme.ink.tertiary.color)
          .frame(width: 24, height: 24)
          .contentShape(Rectangle())
          .forgeHoverFill(cornerRadius: 6)
      }
      .buttonStyle(.plain)
      .help(L10n.t("sidebar.manageBots"))
      .accessibilityLabel(L10n.t("sidebar.manageBots"))
    }
    .padding(.horizontal, 4)
    .padding(.top, 4)
    .padding(.bottom, 2)
  }

  // MARK: - Pinned Threads

  @ViewBuilder
  private func pinnedThreadsSection(_ pinnedThreads: [ChatThread]) -> some View {
    sidebarSectionHeader(L10n.t("sidebar.pinned"))
    ForEach(pinnedThreads) { item in
      threadRow(item)
    }
  }

  // MARK: - Recent Threads

  @ViewBuilder
  private func recentThreadsSection(_ recentThreads: [ChatThread], hasPinned: Bool) -> some View {
    let limit = showAllRecentThreads ? recentThreads.count : 18
    let visibleThreads = Array(recentThreads.prefix(limit))

    sidebarSectionHeader(L10n.t("sidebar.recentChats"))
    if recentThreads.isEmpty && !hasPinned {
      Text(L10n.t("sidebar.noHistoryChats"))
        .font(.system(size: 11.5))
        .foregroundStyle(theme.ink.tertiary.color)
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
    } else if recentThreads.isEmpty {
      Text(L10n.t("sidebar.noOtherRecentChats"))
        .font(.system(size: 11.5))
        .foregroundStyle(theme.ink.tertiary.color)
        .padding(.horizontal, 10)
        .padding(.vertical, 4)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    ForEach(visibleThreads) { item in
      threadRow(item)
    }

    if recentThreads.count > 18 {
      HStack(spacing: 4) {
        Button {
          withAnimation(reduceMotion ? nil : .easeOut(duration: 0.14)) {
            showAllRecentThreads.toggle()
          }
        } label: {
          Text(
            showAllRecentThreads
              ? L10n.t("botInspectorCapabilities.showLess")
              : L10n.t("sidebar.expandMoreChats", recentThreads.count - 18)
          )
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.tertiary.color)
            .padding(.horizontal, 10)
            .frame(height: 26)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .forgeHoverFill(cornerRadius: 7)

        Spacer(minLength: 2)

        Button {
          onOpenCommandPalette()
        } label: {
          ForgeIcon(.search, size: 12)
            .foregroundStyle(theme.ink.tertiary.color)
            .frame(width: 24, height: 24)
            .forgeHoverFill(cornerRadius: 6)
        }
        .buttonStyle(.plain)
        .help(L10n.t("sidebar.searchAllChatsHelp"))
        .accessibilityLabel(L10n.t("sidebar.searchAllChatsHelp"))
      }
    }
  }

  // MARK: - Archived Threads

  @ViewBuilder
  private func archivedThreadsSection(_ archivedThreads: [ChatThread]) -> some View {
    Button {
      withAnimation(reduceMotion ? nil : .easeOut(duration: 0.14)) {
        archivedExpanded.toggle()
      }
    } label: {
      HStack(spacing: 5) {
        ForgeIcon(archivedExpanded ? .chevronDown : .chevronRight, size: 11)
          .foregroundStyle(theme.ink.tertiary.color)
        Text("\(L10n.t("sidebar.archivedChats")) (\(archivedThreads.count))")
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(theme.ink.tertiary.color)
        Spacer(minLength: 4)
      }
      .padding(.horizontal, 10)
      .padding(.top, 10)
      .padding(.bottom, 2)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)

    if archivedExpanded {
      ForEach(archivedThreads) { item in
        threadRow(item)
      }
    }
  }

  private func sidebarSectionHeader(_ title: String) -> some View {
    Text(title)
      .font(.system(size: 11, weight: .semibold))
      .foregroundStyle(theme.ink.tertiary.color)
      .padding(.horizontal, 10)
      .padding(.top, 10)
      .padding(.bottom, 2)
  }

  @ViewBuilder
  private func threadRow(_ item: ChatThread) -> some View {
    let isSelected =
      activeSubsystemId == nil && destination == .bot && item.id == model.selectedThreadId
    let isThreadBusy = model.isThreadRunning(item.id)
    let hasUnsent = !isSelected && item.hasUnsentContent
    if renamingThreadId == item.id {
      TextField(L10n.t("sidebar.renamePlaceholder"), text: $renameDraft)
        .textFieldStyle(.plain)
        .font(.system(size: 12))
        .foregroundStyle(theme.ink.primary.color)
        .focused($renameInputFocused)
        .padding(.horizontal, 10)
        .frame(height: 28)
        .background(
          theme.surfaces.input.color,
          in: RoundedRectangle(cornerRadius: 7, style: .continuous)
        )
        .onAppear { renameInputFocused = true }
        .onSubmit {
          model.renameThread(item.id, to: renameDraft)
          renamingThreadId = nil
        }
        .onExitCommand { renamingThreadId = nil }
    } else {
      ForgeSidebarThreadRow(
        title: item.sidebarDisplayTitle,
        isSelected: isSelected,
        isBusy: isThreadBusy,
        hasUnsent: hasUnsent,
        isPinned: item.isPinned == true,
        isArchived: item.isArchived == true,
        isActionOpen: Binding(
          get: { activeActionThreadId == item.id },
          set: {
            activeActionThreadId =
              $0 ? item.id : (activeActionThreadId == item.id ? nil : activeActionThreadId)
          }
        ),
        onSelect: {
          onSelectDestination(.bot)
          model.selectThread(item.id)
        },
        onTogglePin: { model.togglePinThread(item.id) },
        onToggleArchive: { model.toggleArchiveThread(item.id) },
        onRename: {
          renameDraft = item.title
          renamingThreadId = item.id
        },
        onExportMarkdown: { exportThreadMarkdown(item) },
        onDelete: { model.deleteThread(item.id) }
      )
    }
  }

  private func exportThreadMarkdown(_ thread: ChatThread) {
    let panel = NSSavePanel()
    panel.allowedContentTypes = [UTType(filenameExtension: "md") ?? .plainText]
    panel.nameFieldStringValue = ForgeExportFilename.sanitize(
      thread.title, extension: "md", fallback: "forge-conversation")
    if panel.runModal() == .OK, let url = panel.url {
      do {
        try thread.markdownTranscript.write(to: url, atomically: true, encoding: .utf8)
      } catch {
        model.error = L10n.t(
          "sidebar.exportFailed",
          ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
        )
      }
    }
  }
}

private struct ForgeSidebarThreadRow: View {
  let title: String
  let isSelected: Bool
  let isBusy: Bool
  let hasUnsent: Bool
  let isPinned: Bool
  let isArchived: Bool
  @Binding var isActionOpen: Bool
  let onSelect: () -> Void
  let onTogglePin: () -> Void
  let onToggleArchive: () -> Void
  let onRename: () -> Void
  let onExportMarkdown: () -> Void
  let onDelete: () -> Void

  @Environment(\.forgeTheme) private var theme
  @State private var isHovered = false

  var body: some View {
    let showActions = isHovered || isActionOpen
    Button(action: onSelect) {
      HStack(spacing: 6) {
        Text(title)
          .font(.system(size: 12.5, weight: isSelected ? .medium : .regular))
          .foregroundStyle(isSelected ? theme.ink.primary.color : theme.ink.secondary.color)
          .lineLimit(1)
        Spacer(minLength: 4)
        if isBusy {
          ForgeStatusDot(status: .running, size: 6)
        } else if hasUnsent {
          Circle()
            .fill(theme.semantic.accent.color.opacity(0.65))
            .frame(width: 5, height: 5)
        }
      }
      .padding(.leading, 10)
      .padding(.trailing, showActions ? 30 : 10)
      .frame(height: 30)
      .background(
        isSelected ? theme.surfaces.sidebarSelection.color : .clear,
        in: RoundedRectangle(cornerRadius: 8, style: .continuous)
      )
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .forgeHoverFill(cornerRadius: 7)
    .overlay(alignment: .trailing) {
      if showActions {
        Button {
          isActionOpen.toggle()
        } label: {
          ForgeIcon(.ellipsis, size: 12)
            .foregroundStyle(theme.ink.tertiary.color)
            .frame(width: 22, height: 22)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(L10n.t("common.moreActions"))
        .accessibilityLabel(L10n.t("common.moreActions"))
        .padding(.trailing, 4)
        .popover(isPresented: $isActionOpen, arrowEdge: .trailing) {
          ForgeThreadActionPopover(
            isPinned: isPinned,
            isArchived: isArchived,
            onTogglePin: onTogglePin,
            onToggleArchive: onToggleArchive,
            onRename: onRename,
            onExportMarkdown: onExportMarkdown,
            onDelete: onDelete,
            onDismiss: { isActionOpen = false }
          )
        }
      }
    }
    .onHover { isHovered = $0 }
  }
}
