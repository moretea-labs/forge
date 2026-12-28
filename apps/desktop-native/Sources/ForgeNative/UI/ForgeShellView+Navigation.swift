import AppKit
import SwiftUI

struct ForgeShellNavigationBindings {
  let activeSubsystemId: Binding<String?>
  let lastNonSettingsDestination: Binding<DetaillessDestination>
  let lastNonSettingsSubsystemId: Binding<String?>
  let lastNonBrowserDestination: Binding<DetaillessDestination>
  let sidebarCollapsedBeforeSettings: Binding<Bool?>
  let backHistory: Binding<[ForgeShellHistoryEntry]>
  let forwardHistory: Binding<[ForgeShellHistoryEntry]>
  let isReplayingHistory: Binding<Bool>
  let rightRailPane: Binding<ForgeRightRailPane>
}

extension ForgeShellView {
  private func currentHistoryEntry(nav: ForgeShellNavigationBindings) -> ForgeShellHistoryEntry {
    ForgeShellHistoryEntry(
      destination: destination,
      threadId: destination == .bot ? model.selectedThreadId : nil,
      subsystemId: nav.activeSubsystemId.wrappedValue,
      clientMode: ForgeClientMode(rawValue: clientModeRaw) ?? .bot,
      rightRailPane: nav.rightRailPane.wrappedValue
    )
  }

  private func isSettingsSurface(nav: ForgeShellNavigationBindings) -> Bool {
    nav.activeSubsystemId.wrappedValue == nil && destination == .settings
  }

  func pushHistoryIfNeeded(nav: ForgeShellNavigationBindings) {
    guard !nav.isReplayingHistory.wrappedValue else { return }
    let snapshot = currentHistoryEntry(nav: nav)
    guard snapshot.destination != .settings else { return }
    if nav.backHistory.wrappedValue.last != snapshot {
      nav.backHistory.wrappedValue.append(snapshot)
      if nav.backHistory.wrappedValue.count > 30 {
        nav.backHistory.wrappedValue.removeFirst(nav.backHistory.wrappedValue.count - 30)
      }
    }
    nav.forwardHistory.wrappedValue.removeAll()
  }

  func openSubsystem(_ id: String, nav: ForgeShellNavigationBindings) {
    if nav.activeSubsystemId.wrappedValue != id {
      pushHistoryIfNeeded(nav: nav)
    }
    navigationStore.botReturnAnchor = nil
    nav.rightRailPane.wrappedValue = ForgePaneLayoutState.normalizedRightRailPane(
      current: nav.rightRailPane.wrappedValue,
      nextDestination: .plugins
    )
    nav.activeSubsystemId.wrappedValue = id
  }

  func navigateBack(nav: ForgeShellNavigationBindings) {
    guard let previous = nav.backHistory.wrappedValue.popLast() else { return }
    let current = currentHistoryEntry(nav: nav)
    if current.destination != .settings {
      nav.forwardHistory.wrappedValue.append(current)
    }
    applyHistoryEntry(previous, nav: nav)
  }

  func navigateForward(nav: ForgeShellNavigationBindings) {
    guard let next = nav.forwardHistory.wrappedValue.popLast() else { return }
    let current = currentHistoryEntry(nav: nav)
    if current.destination != .settings {
      nav.backHistory.wrappedValue.append(current)
    }
    applyHistoryEntry(next, nav: nav)
  }

  private func applyHistoryEntry(_ entry: ForgeShellHistoryEntry, nav: ForgeShellNavigationBindings) {
    nav.isReplayingHistory.wrappedValue = true
    defer { nav.isReplayingHistory.wrappedValue = false }
    if let sub = entry.subsystemId {
      nav.activeSubsystemId.wrappedValue = sub
      return
    }
    clientModeRaw = entry.clientMode.rawValue
    selectDestination(entry.destination, nav: nav)
    nav.rightRailPane.wrappedValue = entry.rightRailPane
    if entry.destination == .bot, let threadId = entry.threadId,
      model.threads.contains(where: { $0.id == threadId })
    {
      model.selectThread(threadId)
    }
  }

  func returnFromSettings(nav: ForgeShellNavigationBindings) {
    let targetDestination =
      nav.lastNonSettingsDestination.wrappedValue == .settings ? .bot : nav.lastNonSettingsDestination.wrappedValue
    let targetSubsystem = nav.lastNonSettingsSubsystemId.wrappedValue
    if let prevCollapsed = nav.sidebarCollapsedBeforeSettings.wrappedValue {
      sidebarCollapsed = prevCollapsed
      nav.sidebarCollapsedBeforeSettings.wrappedValue = nil
    }
    if let sub = targetSubsystem {
      nav.activeSubsystemId.wrappedValue = sub
      destinationRaw = targetDestination.rawValue
    } else {
      selectDestination(targetDestination, nav: nav)
    }
  }

  func selectDestination(_ next: DetaillessDestination, nav: ForgeShellNavigationBindings) {
    if next == .settings {
      if !isSettingsSurface(nav: nav) {
        nav.lastNonSettingsDestination.wrappedValue = destination == .settings ? .bot : destination
        nav.lastNonSettingsSubsystemId.wrappedValue = nav.activeSubsystemId.wrappedValue
        nav.sidebarCollapsedBeforeSettings.wrappedValue = sidebarCollapsed
      }
      navigationStore.botReturnAnchor = nil
      nav.rightRailPane.wrappedValue = ForgePaneLayoutState.normalizedRightRailPane(current: nav.rightRailPane.wrappedValue, nextDestination: .settings)
    } else {
      if destination != next || nav.activeSubsystemId.wrappedValue != nil {
        pushHistoryIfNeeded(nav: nav)
      }
      nav.lastNonSettingsDestination.wrappedValue = next
      nav.lastNonSettingsSubsystemId.wrappedValue = nil
      if next != .browser {
        nav.lastNonBrowserDestination.wrappedValue = next
      }
      if next != .bot {
        navigationStore.botReturnAnchor = nil
      }
      nav.rightRailPane.wrappedValue = ForgePaneLayoutState.normalizedRightRailPane(current: nav.rightRailPane.wrappedValue, nextDestination: next)
    }
    nav.activeSubsystemId.wrappedValue = nil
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
      nav.rightRailPane.wrappedValue = ForgePaneLayoutState.normalizedRightRailPane(current: nav.rightRailPane.wrappedValue, nextDestination: .browser)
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

  func destinationSurface(
    activeSubsystemId: Binding<String?>,
    backHistory: Binding<[ForgeShellHistoryEntry]>,
    selectedTaskItemId: Binding<String?>,
    automationTab: Binding<AutomationTab>,
    extensionsTab: Binding<ExtensionsHubTab>,
    settingsTab: Binding<SettingsTab>,
    summonBotRequest: Binding<ForgeBotSummonRequest?>,
    nav: ForgeShellNavigationBindings
  ) -> some View {
    ForgeShellDestinationSurface(
      model: model,
      destination: destination,
      activeSubsystemId: activeSubsystemId,
      backHistory: backHistory,
      sidebarCollapsed: $sidebarCollapsed,
      inspectorVisible: inspectorVisibleBinding,
      clientMode: clientModeBinding,
      clientModeRaw: $clientModeRaw,
      selectedTaskItemId: selectedTaskItemId,
      automationTab: automationTab,
      extensionsTab: extensionsTab,
      settingsTab: settingsTab,
      summonBotRequest: summonBotRequest,
      onSelectDestination: { selectDestination($0, nav: nav) },
      onAddLocalProject: chooseLocalProjectFolder,
      onReturnFromSettings: { returnFromSettings(nav: nav) }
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
