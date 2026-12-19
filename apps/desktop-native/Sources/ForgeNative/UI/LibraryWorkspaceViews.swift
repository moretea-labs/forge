import AppKit
import ForgeExtensionHost
import SwiftUI

/// Open-canvas Extensions Directory modeled directly on modern cardless desktop directories:
/// crisp 38pt icon + title + 1-line summary + minimal `+` / `…` controls in a spacious 2-column grid.
struct ExtensionsWorkspaceView: View {
  let model: NativeWorkspace
  @ObservedObject private var extensionsStore: ExtensionsWorkspaceStore
  @ObservedObject private var automationStore: AutomationWorkspaceStore
  @Binding var sidebarCollapsed: Bool
  @Binding var tab: ExtensionsHubTab

  init(
    model: NativeWorkspace,
    sidebarCollapsed: Binding<Bool>,
    tab: Binding<ExtensionsHubTab>
  ) {
    self.model = model
    self._extensionsStore = ObservedObject(wrappedValue: model.extensionsStore)
    self._automationStore = ObservedObject(wrappedValue: model.automationStore)
    self._sidebarCollapsed = sidebarCollapsed
    self._tab = tab
  }
  @State private var selectedOfficialPlugin: PluginManagementItem?
  @State private var selectedConnectedPlugin: ProjectPluginDetail?
  @State private var pluginSearchQuery = ""
  @State private var debouncedPluginSearchQuery = ""
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private var filteredPlugins: [ProjectPluginDetail] {
    let q = debouncedPluginSearchQuery
    guard !q.isEmpty else { return model.plugins }
    return model.plugins.filter { item in
      let status = PluginServiceDirectory.actionableStatus(for: item)
      return item.displayName.localizedCaseInsensitiveContains(q)
        || item.pluginId.localizedCaseInsensitiveContains(q)
        || status.summary.localizedCaseInsensitiveContains(q)
        || status.badge.localizedCaseInsensitiveContains(q)
    }
  }

  private var filteredOfficialPlugins: [PluginManagementItem] {
    let q = debouncedPluginSearchQuery
    guard !q.isEmpty else { return model.pluginManagement }
    return model.pluginManagement.filter { item in
      item.name.localizedCaseInsensitiveContains(q)
        || item.pluginId.localizedCaseInsensitiveContains(q)
        || item.description.localizedCaseInsensitiveContains(q)
    }
  }

  var body: some View {
    ForgePageShell(
      title: L10n.t("nav.plugins"),
      showHeaderDivider: true,
      leadingExtra: {
        ForgeInlineTabBar(
          options: ExtensionsHubTab.allCases,
          selection: $tab,
          title: { $0.title }
        )
      },
      trailing: {
        HStack(spacing: 8) {
          if tab == .plugins {
            ForgeSearchField(placeholder: L10n.t("library.searchPlugins"), text: $pluginSearchQuery)
              .frame(width: 190)
          }
          ForgeFlatIconButton(
            systemName: "arrow.clockwise",
            helpText: L10n.t("common.refresh"),
            isLoading: model.pluginManagementLoading || model.pluginsLoading
              || model.extensionCatalogLoading
          ) {
            Task {
              await model.loadPluginsPage()
              await model.refreshExtensionCatalog()
            }
          }
        }
      }
    ) {
      Group {
        switch tab {
        case .plugins:
          pluginsCatalogBody
        case .components:
          ForgeExtensionsGalleryView(model: model, filterKind: .component)
        case .subsystems:
          ForgeExtensionsGalleryView(model: model, filterKind: .subsystem)
        }
      }
    }
    .task(id: pluginSearchQuery) {
      let trimmed = pluginSearchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
      if trimmed.isEmpty {
        debouncedPluginSearchQuery = ""
        return
      }
      try? await Task.sleep(for: .milliseconds(100))
      guard !Task.isCancelled else { return }
      debouncedPluginSearchQuery = trimmed
    }
    .task {
      if model.plugins.isEmpty && !model.pluginsLoading {
        await model.loadPluginsPage()
      }
      if !model.extensionCatalogLoading {
        await model.refreshExtensionCatalog()
      }
    }
    .sheet(item: $selectedOfficialPlugin) { item in
      officialPluginDetailSheet(item)
    }
    .sheet(item: $selectedConnectedPlugin) { item in
      connectedPluginDetailSheet(item)
    }
  }

  private var pluginsCatalogBody: some View {
    let groups = PluginServiceDirectory.grouped(filteredPlugins)
    let officialItems = filteredOfficialPlugins
    let connectedPluginIds = Set(model.plugins.map(\.pluginId))
    let connectedPluginNames = Set(model.plugins.map { $0.displayName.lowercased() })
    let trimmedQuery = pluginSearchQuery.trimmingCharacters(in: .whitespacesAndNewlines)

    return ForgeScrollView {
      LazyVStack(alignment: .leading, spacing: 26) {
        if let err = model.pluginManagementError, !err.isEmpty {
          HStack(spacing: 8) {
            ForgeIcon(systemName: "exclamationmark.triangle.fill", size: 11.5)
              .foregroundStyle(theme.semantic.decision.color)
            Text(err)
              .font(.system(size: 12))
              .foregroundStyle(theme.ink.secondary.color)
              .lineLimit(2)
            Spacer()
            Button(L10n.t("task.action.retry")) {
              Task { await model.loadPluginsPage() }
            }
            .buttonStyle(.forgeSecondary)
          }
          .padding(.horizontal, 12)
          .padding(.vertical, 8)
          .background(theme.surfaces.canvasRecessed.color, in: Capsule())
        }

        if !groups.isEmpty {
          ForEach(groups) { group in
            VStack(alignment: .leading, spacing: 10) {
              Text(group.category.title)
                .font(.system(size: 13.5, weight: .semibold))
                .foregroundStyle(theme.ink.primary.color)
                .padding(.horizontal, 12)

              LazyVGrid(
                columns: [GridItem(.adaptive(minimum: 340, maximum: 520), spacing: 18)],
                spacing: 6
              ) {
                ForEach(group.items, id: \.pluginId) { item in
                  let status = PluginServiceDirectory.actionableStatus(for: item)
                  let badge = pluginBadgeStyle(id: item.pluginId)
                  ForgeOpenGridItem(
                    title: item.displayName,
                    subtitle: status.summary,
                    symbol: badge.symbol,
                    tone: badge.tone
                  ) {
                    HStack(spacing: 6) {
                      Circle()
                        .fill(
                          status.needsAttention
                            ? theme.semantic.decision.color
                            : (item.enabled && item.ready
                              ? theme.semantic.delivered.color
                              : (item.enabled
                                ? theme.semantic.accent.color.opacity(0.6)
                                : theme.ink.tertiary.color.opacity(0.38)))
                        )
                        .frame(width: 7, height: 7)
                      ForgeFlatIconButton(systemName: "ellipsis", helpText: L10n.t("designSystem.action.details")) {
                        selectedConnectedPlugin = item
                      }
                    }
                  }
                  .contentShape(Rectangle())
                  .onTapGesture {
                    selectedConnectedPlugin = item
                  }
                }
              }
            }
          }
        }

        if !officialItems.isEmpty {
          VStack(alignment: .leading, spacing: 10) {
            Text(L10n.t("libraryWorkspace.officialPlugin"))
              .font(.system(size: 13.5, weight: .semibold))
              .foregroundStyle(theme.ink.primary.color)
              .padding(.horizontal, 12)

            LazyVGrid(
              columns: [GridItem(.adaptive(minimum: 340, maximum: 520), spacing: 18)],
              spacing: 6
            ) {
              ForEach(officialItems) { item in
                let isLocallyConnected =
                  connectedPluginIds.contains(item.pluginId)
                  || connectedPluginNames.contains(item.name.lowercased())
                let hasUpdate =
                  item.compatible && item.installedVersion != nil
                  && item.installedVersion != item.version
                let needsFreshInstall =
                  item.compatible && item.installedVersion == nil && !isLocallyConnected
                let badge = pluginBadgeStyle(id: item.pluginId)

                ForgeOpenGridItem(
                  title: item.name,
                  subtitle: item.description.isEmpty ? L10n.t("library.officialPlugins") : item.description,
                  symbol: badge.symbol,
                  tone: badge.tone
                ) {
                  HStack(spacing: 4) {
                    if !item.compatible {
                      ForgeMetaBadge(text: L10n.t("libraryWorkspace.incompatible"), tone: .caution)
                      ForgeFlatIconButton(systemName: "ellipsis", helpText: L10n.t("library.viewDetails")) {
                        selectedOfficialPlugin = item
                        Task { await model.loadPluginAuthorizations(for: item.pluginId) }
                      }
                    } else if needsFreshInstall || hasUpdate {
                      Button {
                        Task { await model.installOfficialPlugin(item) }
                      } label: {
                        ForgeIcon(
                          systemName: hasUpdate ? "arrow.up.circle" : "plus",
                          size: ForgeRhythm.toolbarIconSize
                        )
                        .foregroundStyle(theme.ink.primary.color)
                        .frame(
                          width: ForgeRhythm.toolbarTarget, height: ForgeRhythm.toolbarTarget
                        )
                        .forgeHoverFill(cornerRadius: 14)
                      }
                      .buttonStyle(.plain)
                      .disabled(model.pluginManagementLoading)
                      .help(hasUpdate ? L10n.t("library.update") : L10n.t("libraryWorkspace.install"))
                    } else {
                      Circle()
                        .fill(theme.semantic.delivered.color)
                        .frame(width: 7, height: 7)
                        .padding(.trailing, 2)
                      ForgeFlatIconButton(systemName: "ellipsis", helpText: L10n.t("library.permissionsAndDetails")) {
                        selectedOfficialPlugin = item
                        Task { await model.loadPluginAuthorizations(for: item.pluginId) }
                      }
                    }
                  }
                }
                .contentShape(Rectangle())
                .onTapGesture {
                  selectedOfficialPlugin = item
                  Task { await model.loadPluginAuthorizations(for: item.pluginId) }
                }
              }
            }
          }
        }

        if groups.isEmpty && officialItems.isEmpty {
          HStack(spacing: 12) {
            Text(
              !trimmedQuery.isEmpty
                ? L10n.t("library.notFound", "\(trimmedQuery)")
                : L10n.t("library.noPluginsAvailable")
            )
            .font(.system(size: 13))
            .foregroundStyle(theme.ink.secondary.color)
            if !trimmedQuery.isEmpty {
              Button(L10n.t("common.clearSearch")) {
                pluginSearchQuery = ""
              }
              .buttonStyle(.forgeSecondary)
            }
            Spacer()
          }
          .padding(.horizontal, 12)
        }
      }
      .frame(maxWidth: 960, alignment: .leading)
      .padding(.horizontal, 36)
      .padding(.vertical, 18)
      .frame(maxWidth: .infinity, alignment: .center)
    }
  }

  private func pluginBadgeStyle(id: String) -> (symbol: String, tone: ForgeNeutralTone) {
    let lower = id.lowercased()
    if lower.contains("design") || lower.contains("figma") {
      return ("paintbrush.pointed.fill", .caution)
    }
    if lower.contains("knowledge") || lower.contains("pks") || lower.contains("note") {
      return ("book.closed.fill", .positive)
    }
    if lower.contains("computer") || lower.contains("browser") { return ("macwindow", .accent) }
    if lower.contains("github") || lower.contains("git") {
      return ("chevron.left.forwardslash.chevron.right", .neutral)
    }
    if lower.contains("ios") || lower.contains("app_store") { return ("iphone", .accent) }
    return ("puzzlepiece.extension.fill", .accent)
  }

  @ViewBuilder
  private func officialPluginDetailSheet(_ initialItem: PluginManagementItem) -> some View {
    let item = model.pluginManagement.first(where: { $0.pluginId == initialItem.pluginId }) ?? initialItem
    let needsInstallOrUpdate = item.compatible && item.installedVersion != item.version
    VStack(alignment: .leading, spacing: 16) {
      HStack(alignment: .top, spacing: 12) {
        let badge = pluginBadgeStyle(id: item.pluginId)
        ForgeIconBadge(systemName: badge.symbol, tone: badge.tone, size: 38)
        VStack(alignment: .leading, spacing: 4) {
          HStack(spacing: 8) {
            Text(item.name)
              .font(.system(size: 16, weight: .semibold))
              .foregroundStyle(theme.ink.primary.color)
            ForgeMetaBadge(text: "v\(item.version)", tone: .neutral)
            if !item.compatible {
              ForgeMetaBadge(text: L10n.t("libraryWorkspace.incompatible"), tone: .caution)
            } else if item.installedVersion == item.version {
              ForgeMetaBadge(text: L10n.t("library.installed"), tone: .positive)
            }
          }
          Text(item.pluginId)
            .font(.system(size: 11, design: .monospaced))
            .foregroundStyle(theme.ink.tertiary.color)
        }
        Spacer()
        Button(L10n.t("botComposerRouting.close")) { selectedOfficialPlugin = nil }
          .buttonStyle(.forgeGhost)
      }

      if !item.description.isEmpty {
        Text(item.description)
          .font(.system(size: 12.5))
          .foregroundStyle(theme.ink.secondary.color)
          .fixedSize(horizontal: false, vertical: true)
      }

      ForgeOpenSection(L10n.t("library.activePermissions")) {
        pluginAuthorizationsDetail(pluginId: item.pluginId)
      }

      if needsInstallOrUpdate {
        HStack {
          Spacer()
          Button(item.installedVersion == nil ? L10n.t("libraryWorkspace.installPlugin") : L10n.t("library.updateToVersion", "\(item.version)")) {
            Task { await model.installOfficialPlugin(item) }
          }
          .buttonStyle(.forgePrimary)
          .disabled(model.pluginManagementLoading)
        }
      }
    }
    .padding(20)
    .frame(width: 480)
  }

  @ViewBuilder
  private func connectedPluginDetailSheet(_ initialItem: ProjectPluginDetail) -> some View {
    let item = model.plugins.first(where: { $0.pluginId == initialItem.pluginId }) ?? initialItem
    let status = PluginServiceDirectory.actionableStatus(for: item)
    let badge = pluginBadgeStyle(id: item.pluginId)
    VStack(alignment: .leading, spacing: 16) {
      HStack(alignment: .top, spacing: 12) {
        ForgeIconBadge(systemName: badge.symbol, tone: badge.tone, size: 38)
        VStack(alignment: .leading, spacing: 4) {
          Text(item.displayName)
            .font(.system(size: 16, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          Text(item.pluginId)
            .font(.system(size: 11, design: .monospaced))
            .foregroundStyle(theme.ink.tertiary.color)
        }
        Spacer()
        Button(L10n.t("botComposerRouting.close")) { selectedConnectedPlugin = nil }
          .buttonStyle(.forgeGhost)
      }

      HStack(spacing: 8) {
        ForgeMetaBadge(
          text: status.badge,
          tone: status.needsAttention ? .caution : (item.ready ? .positive : .neutral)
        )
        Text(status.summary)
          .font(.system(size: 12.5))
          .foregroundStyle(theme.ink.secondary.color)
      }
    }
    .padding(20)
    .frame(width: 440)
  }

  @ViewBuilder
  private func pluginAuthorizationsDetail(pluginId: String) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      if model.pluginAuthorizationLoading && model.pluginAuthorizationRequestedPluginId == pluginId
      {
        Text(L10n.t("library.loadingPermissions"))
          .font(.system(size: 11.5))
          .foregroundStyle(theme.ink.tertiary.color)
      } else if let err = model.pluginAuthorizationError,
        model.pluginAuthorizationRequestedPluginId == pluginId
      {
        Text(err)
          .font(.system(size: 11.5))
          .foregroundStyle(theme.semantic.decision.color)
      } else if let snapshot = model.pluginAuthorizationSnapshot, snapshot.pluginId == pluginId {
        if snapshot.items.isEmpty {
          Text(L10n.t("library.noActivePermissions"))
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.tertiary.color)
        } else {
          ForEach(snapshot.items, id: \.grantId) { grant in
            HStack(spacing: 8) {
              VStack(alignment: .leading, spacing: 2) {
                Text("\(grant.capabilityId) · \(grant.targetKind):\(grant.targetId)")
                  .font(.system(size: 11.5, design: .monospaced))
                  .foregroundStyle(theme.ink.primary.color)
                Text("\(grant.scopes.joined(separator: ", ")) · \(grant.riskCeiling)")
                  .font(.system(size: 10.5))
                  .foregroundStyle(theme.ink.tertiary.color)
              }
              Spacer()
              Button(L10n.t("botInlineCard.revoke")) {
                Task { await model.revokePluginAuthorization(grant) }
              }
              .buttonStyle(.forgeDestructive)
            }
            .padding(.vertical, 3)
          }
        }
      }
    }
    .padding(12)
    .background(
      theme.surfaces.canvasRecessed.color,
      in: RoundedRectangle(cornerRadius: 12, style: .continuous)
    )
  }
}
