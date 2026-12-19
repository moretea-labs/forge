import AppKit
import SwiftUI

extension ForgeShellView {
  func pushHistoryIfNeeded() {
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

  func openSubsystem(_ id: String) {
    if activeSubsystemId != id {
      pushHistoryIfNeeded()
    }
    activeSubsystemId = id
  }

  func navigateBack() {
    guard let previous = backHistory.popLast() else { return }
    let current = currentHistoryEntry
    if current.destination != .settings {
      forwardHistory.append(current)
    }
    applyHistoryEntry(previous)
  }

  func navigateForward() {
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

  func returnFromSettings() {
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

  func selectDestination(_ next: DetaillessDestination) {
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
      if next != .browser {
        lastNonBrowserDestination = next
      }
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
    case .project:
      if model.page != .requirement { model.page = .requirement }
      Task {
        await model.loadPage()
        await model.refreshPlanningAutopilotStatuses()
      }
    case .browser:
      if rightRailPane == .browser { rightRailPane = .none }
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
    case .settings:
      if model.page != .settings { model.page = .settings }
    }
  }

  var destinationSurface: some View {
    ForgeShellDestinationSurface(
      model: model,
      destination: destination,
      activeSubsystemId: $activeSubsystemId,
      backHistory: $backHistory,
      sidebarCollapsed: $sidebarCollapsed,
      inspectorVisible: inspectorVisibleBinding,
      clientMode: clientModeBinding,
      clientModeRaw: $clientModeRaw,
      selectedTaskItemId: $selectedTaskItemId,
      automationTab: $automationTab,
      extensionsTab: $extensionsTab,
      settingsTab: $settingsTab,
      summonBotRequest: $summonBotRequest,
      onSelectDestination: selectDestination,
      onAddLocalProject: chooseLocalProjectFolder,
      onReturnFromSettings: returnFromSettings
    )
  }

  func chooseLocalProjectFolder() {
    let panel = NSOpenPanel()
    panel.canChooseDirectories = true
    panel.canChooseFiles = false
    panel.allowsMultipleSelection = false
    panel.prompt = L10n.t("nav.addProject")
    if panel.runModal() == .OK, let url = panel.url {
      Task { await model.registerProject(path: url.path, openConversation: false) }
    }
  }
}
