import SwiftUI

enum SettingsTab: String, CaseIterable, Identifiable {
  case general
  case bot
  case models
  case credentials
  case security
  case usage
  case backup
  case runtime
  var id: String { rawValue }

  var title: String {
    switch self {
    case .general: return L10n.t("settings.tab.general")
    case .bot: return L10n.t("settings.tab.bot")
    case .models: return L10n.t("settings.tab.models")
    case .credentials: return L10n.t("settings.tab.credentials")
    case .security: return L10n.t("settings.tab.security")
    case .usage: return L10n.t("settings.tab.usage")
    case .backup: return L10n.t("settings.tab.backup")
    case .runtime: return L10n.t("settings.tab.runtime")
    }
  }
}

private enum SettingsNavGroup: String, CaseIterable, Identifiable {
  case general
  case aiAndConnections
  case securityAndSystem
  var id: String { rawValue }

  var title: String {
    switch self {
    case .general: return L10n.t("settings.group.general")
    case .aiAndConnections: return L10n.t("settings.group.aiAndConnections")
    case .securityAndSystem: return L10n.t("settings.group.securityAndSystem")
    }
  }
}

extension SettingsTab {
  fileprivate var navGroup: SettingsNavGroup {
    switch self {
    case .general, .bot:
      return .general
    case .models, .credentials, .usage:
      return .aiAndConnections
    case .security, .backup, .runtime:
      return .securityAndSystem
    }
  }

  fileprivate var systemSymbol: String {
    switch self {
    case .general: return "slider.horizontal.3"
    case .bot: return "sparkles"
    case .models: return "cpu"
    case .credentials: return "key"
    case .security: return "checkmark.shield"
    case .usage: return "chart.bar"
    case .backup: return "externaldrive"
    case .runtime: return "stethoscope"
    }
  }

  fileprivate var searchKeywords: String {
    switch self {
    case .general:
      return "theme appearance general language locale color"
    case .bot:
      return "bot agent collaboration delegation spotlight shortcut menubar voice draft mode"
    case .models:
      return "model routing orchestration provider api key auto fallback"
    case .credentials:
      return "connection credential secret account login oauth vault token session mfa"
    case .security:
      return "permission authorization security policy matrix scan approval full access"
    case .usage:
      return "usage stats budget cost quota token autopilot"
    case .backup:
      return "data backup restore export migration"
    case .runtime:
      return "advanced runtime diagnostics cleanup cache mcp"
    }
  }

  func matchesSearch(_ query: String) -> Bool {
    let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !q.isEmpty else { return true }
    return title.localizedCaseInsensitiveContains(q)
      || L10n.t("settings.tab.\(rawValue)", language: .zhHans).localizedCaseInsensitiveContains(q)
      || L10n.t("settings.tab.\(rawValue)", language: .en).localizedCaseInsensitiveContains(q)
      || searchKeywords.localizedCaseInsensitiveContains(q)
      || navGroup.title.localizedCaseInsensitiveContains(q)
  }
}

/// Dedicated full-takeover Settings workspace (Codex-style, #649 C06):
/// replaces the main app sidebar with a single translucent Settings sidebar
/// (`← 返回应用`, search, active Bot profile, and grouped navigation) alongside a clean matte detail canvas.
struct SettingsWorkspaceView: View {
  let model: NativeWorkspace
  @ObservedObject private var runtimeStore: RuntimeConnectionStore
  @ObservedObject private var settingsStore: SettingsWorkspaceStore
  @ObservedObject private var governanceStore: WorkflowGovernanceStore
  @ObservedObject private var automationStore: AutomationWorkspaceStore
  @ObservedObject private var executionRegistry: ExecutionSessionRegistry
  @Binding var sidebarCollapsed: Bool
  @Binding var tab: SettingsTab
  let onBackToApp: () -> Void
  @Environment(\.forgeTheme) private var theme

  init(
    model: NativeWorkspace,
    sidebarCollapsed: Binding<Bool>,
    tab: Binding<SettingsTab>,
    onBackToApp: @escaping () -> Void = {}
  ) {
    self.model = model
    self._runtimeStore = ObservedObject(wrappedValue: model.runtimeStore)
    self._settingsStore = ObservedObject(wrappedValue: model.settingsStore)
    self._governanceStore = ObservedObject(wrappedValue: model.governanceStore)
    self._automationStore = ObservedObject(wrappedValue: model.automationStore)
    self._executionRegistry = ObservedObject(wrappedValue: model.executionRegistry)
    self._sidebarCollapsed = sidebarCollapsed
    self._tab = tab
    self.onBackToApp = onBackToApp
  }

  @State private var settingsSearchQuery = ""
  @State private var backupLoading = false
  @State private var backupRefreshToken = 0

  private func refreshCurrentTab() {
    Task { await loadDataForTab(tab, isExplicitRefresh: true) }
  }

  private var isCurrentTabLoading: Bool {
    switch tab {
    case .general, .bot, .usage: return false
    case .models: return settingsStore.loading
    case .credentials:
      return settingsStore.brokeredCredentialsLoading || settingsStore.localVaultLoading
    case .security: return governanceStore.loading || governanceStore.securityScanLoading
    case .backup: return backupLoading
    case .runtime: return runtimeStore.runtimeLoading || runtimeStore.connectionLoading
    }
  }

  private var filteredSettingsTabs: [SettingsTab] {
    SettingsTab.allCases.filter { $0.matchesSearch(settingsSearchQuery) }
  }

  var body: some View {
    HStack(spacing: 0) {
      settingsNavigationColumn
        .frame(width: 232)
        .frame(maxHeight: .infinity)
        .forgeSidebarGlass(theme: theme)

      ForgePageShell(
        title: tab.title,
        showHeaderDivider: true,
        reserveActivityCornerSpace: false,
        trailing: {
          if tab != .general && tab != .bot && tab != .usage {
            ForgeFlatIconButton(
              systemName: "arrow.clockwise",
              helpText: L10n.t("common.refresh"),
              isLoading: isCurrentTabLoading
            ) {
              refreshCurrentTab()
            }
          }
        }
      ) {
        ForgeScrollView {
          VStack(alignment: .leading, spacing: 26) {
            switch tab {
            case .general:
              SettingsGeneralSection()
            case .bot:
              SettingsBotSection(
                model: model,
                bots: model.bots,
                selectedBotId: model.selectedBotId,
                projects: model.projects,
                runningBotIds: model.runningBotIds
              )
            case .models:
              SettingsModelsSection(
                model: model,
                selectedProviderId: model.selectedProvider,
                selectedApiModel: model.selectedApiModel
              )
            case .credentials:
              SettingsConnectionsSection(model: model)
            case .security:
              SettingsPermissionsSection(model: model)
            case .usage:
              SettingsUsageSection(
                threads: model.threads,
                autopilotStatuses: automationStore.planningAutopilotStatuses
              )
            case .backup:
              SettingsBackupSection(
                model: model,
                refreshToken: backupRefreshToken,
                isLoading: $backupLoading
              )
            case .runtime:
              SettingsRuntimeSection(model: model)
            }
          }
          .frame(maxWidth: 760, alignment: .leading)
          .padding(.horizontal, 40)
          .padding(.top, 12)
          .padding(.bottom, 36)
          .frame(maxWidth: .infinity, alignment: .center)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
      }
      .environment(\.forgeSidebarCollapsed, false)
    }
    .task(id: tab) {
      await loadDataForTab(tab)
    }
  }

  private var settingsNavigationColumn: some View {
    let matches = filteredSettingsTabs
    let trimmed = settingsSearchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    return VStack(alignment: .leading, spacing: 0) {
      // Traffic-light clearance + "← 返回应用" (Codex-style)
      Button(action: onBackToApp) {
        HStack(alignment: .center, spacing: 8) {
          ForgeIcon(.arrowRight, size: 13)
            .scaleEffect(x: -1, y: 1)
            .foregroundStyle(theme.ink.secondary.color)
            .frame(width: ForgeRhythm.navIconBox, height: ForgeRhythm.navIconBox)
          Text(L10n.t("settings.backToApp"))
            .font(.system(size: ForgeRhythm.navTextSize, weight: .medium))
            .foregroundStyle(theme.ink.primary.color)
          Spacer(minLength: 4)
        }
        .padding(.horizontal, 10)
        .frame(height: 32)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .forgeHoverFill(cornerRadius: theme.radii.control)
      .padding(.horizontal, 8)
      .padding(.top, 40)
      .help(L10n.t("settings.backToAppHelp"))
      .accessibilityIdentifier("settings.backToApp")

      ForgeSearchField(
        placeholder: L10n.t("settings.searchPlaceholder"), text: $settingsSearchQuery
      )
      .onSubmit {
        if let first = matches.first {
          tab = first
        }
      }
      .padding(.horizontal, 12)
      .padding(.top, 8)
      .padding(.bottom, 10)

      ForgeScrollView {
        VStack(alignment: .leading, spacing: 16) {
          if trimmed.isEmpty {
            VStack(alignment: .leading, spacing: 2) {
              Text(L10n.t("settings.currentAssistant"))
                .font(.system(size: 10.5, weight: .semibold))
                .foregroundStyle(theme.ink.tertiary.color)
                .padding(.horizontal, 10)
                .padding(.bottom, 2)

              Button {
                tab = .bot
              } label: {
                HStack(alignment: .center, spacing: 8) {
                  ForgeBotMascotView(
                    isTyping: model.busy,
                    overrideStyle: model.activeBotMascotStyle,
                    scale: 0.18
                  )
                  .frame(width: 18, height: 18)
                  Text(model.activeBot.name)
                    .font(.system(size: ForgeRhythm.navTextSize, weight: .medium))
                    .foregroundStyle(theme.ink.primary.color)
                    .lineLimit(1)
                  Spacer(minLength: 4)
                  ForgeIcon(.arrowUpRight, size: 11)
                    .foregroundStyle(theme.ink.tertiary.color)
                }
                .padding(.horizontal, 10)
                .frame(height: 32)
                .contentShape(Rectangle())
              }
              .buttonStyle(.plain)
              .forgeHoverFill(cornerRadius: theme.radii.control)
            }
          }

          if matches.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
              Text(L10n.t("settings.noSearchMatches", trimmed))
                .font(.system(size: 11.5))
                .foregroundStyle(theme.ink.tertiary.color)
                .fixedSize(horizontal: false, vertical: true)
              Button(L10n.t("common.clearSearch")) {
                settingsSearchQuery = ""
              }
              .buttonStyle(.forgeSecondary)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
          } else {
            ForEach(SettingsNavGroup.allCases) { group in
              let groupTabs = matches.filter { $0.navGroup == group }
              if !groupTabs.isEmpty {
                VStack(alignment: .leading, spacing: 2) {
                  Text(group.title)
                    .font(.system(size: 10.5, weight: .semibold))
                    .foregroundStyle(theme.ink.tertiary.color)
                    .padding(.horizontal, 10)
                    .padding(.bottom, 2)

                  ForEach(groupTabs) { item in
                    SettingsNavRow(
                      item: item,
                      isSelected: tab == item,
                      providerReady: model.selectedProviderReady,
                      credentialCount:
                        settingsStore.localVaultEntries.count
                        + settingsStore.brokeredCredentials.count
                    ) {
                      tab = item
                    }
                  }

                  if group == .aiAndConnections && trimmed.isEmpty {
                    Button {
                      onBackToApp()
                      ForgeWindowRouter.shared.openExtensions(.subsystems)
                    } label: {
                      HStack(alignment: .center, spacing: 8) {
                        ForgeIcon(.cube, size: 13)
                          .foregroundStyle(theme.ink.secondary.color)
                          .frame(width: ForgeRhythm.navIconBox, height: ForgeRhythm.navIconBox)
                        Text(L10n.t("settings.nav.openMicroApps"))
                          .font(.system(size: ForgeRhythm.navTextSize, weight: .regular))
                          .foregroundStyle(theme.ink.secondary.color)
                          .lineLimit(1)
                        Spacer(minLength: 4)
                        ForgeIcon(.arrowUpRight, size: 11)
                          .foregroundStyle(theme.ink.tertiary.color)
                      }
                      .padding(.horizontal, 10)
                      .frame(height: 30)
                      .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .forgeHoverFill(cornerRadius: theme.radii.control)
                    .accessibilityIdentifier("settings.nav.openMicroApps")
                  }
                }
              }
            }
          }
        }
        .padding(.horizontal, 8)
        .padding(.top, 4)
        .padding(.bottom, 16)
      }
    }
  }

  private func loadDataForTab(_ current: SettingsTab, isExplicitRefresh: Bool = false) async {
    switch current {
    case .general, .bot, .usage:
      break
    case .models:
      await model.loadSettingsPage()
    case .credentials:
      async let vaultTask: Void = model.loadLocalVaultState()
      async let brokeredTask: Void = model.loadBrokeredCredentials()
      _ = await (vaultTask, brokeredTask)
    case .security:
      await model.loadWorkflowGovernance()
    case .backup:
      if isExplicitRefresh {
        backupRefreshToken += 1
      }
    case .runtime:
      await model.loadRuntimePage()
    }
  }

}

private struct SettingsNavRow: View {
  let item: SettingsTab
  let isSelected: Bool
  let providerReady: Bool
  let credentialCount: Int
  let action: () -> Void
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    Button(action: action) {
      HStack(alignment: .center, spacing: ForgeRhythm.navIconTextGap) {
        ForgeIcon(systemName: item.systemSymbol, size: ForgeRhythm.navIconSize)
          .foregroundStyle(isSelected ? theme.ink.primary.color : theme.ink.secondary.color)
          .frame(width: ForgeRhythm.navIconBox, height: ForgeRhythm.navIconBox, alignment: .center)
        Text(item.title)
          .font(.system(size: ForgeRhythm.navTextSize, weight: isSelected ? .medium : .regular))
          .foregroundStyle(isSelected ? theme.ink.primary.color : theme.ink.secondary.color)
          .lineLimit(1)
        Spacer(minLength: 4)
        if item == .models {
          Circle()
            .fill(providerReady ? theme.semantic.delivered.color : theme.semantic.decision.color)
            .frame(width: 6, height: 6)
        } else if item == .credentials && credentialCount > 0 {
          Text("\(credentialCount)")
            .font(.system(size: 10.5, design: .monospaced))
            .foregroundStyle(theme.ink.tertiary.color)
        }
      }
      .padding(.horizontal, 10)
      .frame(height: ForgeRhythm.navRowHeight)
      .background(
        isSelected ? theme.surfaces.sidebarSelection.color : .clear,
        in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
      )
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .contentShape(Rectangle())
    .forgeHoverFill(cornerRadius: theme.radii.control)
  }
}
