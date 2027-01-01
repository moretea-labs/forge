import AppKit
import ForgeExtensionHost
import SwiftUI

enum PluginCatalogStatusFilter: String, CaseIterable, Identifiable {
  case all
  case enabled
  case disabled
  case attention

  var id: String { rawValue }

  var title: String {
    switch self {
    case .all: return L10n.t("library.filterAll")
    case .enabled: return L10n.t("library.filterEnabled")
    case .disabled: return L10n.t("library.filterDisabled")
    case .attention: return L10n.t("library.filterAttention")
    }
  }
}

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
  @State private var pluginStatusFilter: PluginCatalogStatusFilter = .all
  @State private var groupByArchitectureLayer = true
  @Environment(\.forgeTheme) var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private var searchMatchedPlugins: [ProjectPluginDetail] {
    let q = debouncedPluginSearchQuery
    guard !q.isEmpty else { return model.plugins }
    return model.plugins.filter { item in
      let status = PluginServiceDirectory.actionableStatus(for: item)
      let official = PluginServiceDirectory.matchingOfficialPlugin(
        for: item, in: model.pluginManagement)
      let displayTitle = PluginServiceDirectory.localizedDisplayName(for: item)
      let subtitle = PluginServiceDirectory.rowSubtitle(
        for: item, official: official, status: status)
      let capabilityLabels = PluginServiceDirectory.formattedCapabilityLabels(
        item.capabilities, limit: 12)
      return displayTitle.localizedCaseInsensitiveContains(q)
        || item.displayName.localizedCaseInsensitiveContains(q)
        || item.pluginId.localizedCaseInsensitiveContains(q)
        || subtitle.localizedCaseInsensitiveContains(q)
        || status.summary.localizedCaseInsensitiveContains(q)
        || status.badge.localizedCaseInsensitiveContains(q)
        || capabilityLabels.contains(where: { $0.localizedCaseInsensitiveContains(q) })
        || item.capabilities.contains(where: { $0.localizedCaseInsensitiveContains(q) })
    }
  }

  private var filteredPlugins: [ProjectPluginDetail] {
    searchMatchedPlugins.filter { item in
      switch pluginStatusFilter {
      case .all:
        return true
      case .enabled:
        return item.enabled
      case .disabled:
        return !item.enabled
      case .attention:
        return PluginServiceDirectory.actionableStatus(for: item).needsAttention
      }
    }
  }

  private var filteredOfficialPlugins: [PluginManagementItem] {
    let q = debouncedPluginSearchQuery
    guard !q.isEmpty else { return model.pluginManagement }
    return model.pluginManagement.filter { item in
      let displayTitle = PluginServiceDirectory.localizedDisplayName(
        pluginId: item.pluginId, fallback: item.name)
      let displayDesc =
        PluginServiceDirectory.localizedDescription(
          pluginId: item.pluginId,
          fallbackName: item.name,
          officialDescription: item.description
        ) ?? item.description
      return displayTitle.localizedCaseInsensitiveContains(q)
        || item.name.localizedCaseInsensitiveContains(q)
        || item.pluginId.localizedCaseInsensitiveContains(q)
        || displayDesc.localizedCaseInsensitiveContains(q)
        || item.description.localizedCaseInsensitiveContains(q)
    }
  }

  private var searchMatchedExternalMcpServers: [ExternalMcpServerItem] {
    let q = debouncedPluginSearchQuery
    guard !q.isEmpty else { return extensionsStore.externalMcpServers }
    return extensionsStore.externalMcpServers.filter { server in
      server.matchesSearch(q, probe: extensionsStore.externalMcpProbeResults[server.id])
    }
  }

  private var filteredExternalMcpServers: [ExternalMcpServerItem] {
    searchMatchedExternalMcpServers.filter { server in
      server.matchesStatusFilter(
        pluginStatusFilter,
        probe: extensionsStore.externalMcpProbeResults[server.id]
      )
    }
  }

  private var enabledPluginCount: Int {
    searchMatchedPlugins.filter(\.enabled).count
      + searchMatchedExternalMcpServers.filter(\.enabled).count
  }

  private var disabledPluginCount: Int {
    searchMatchedPlugins.filter { !$0.enabled }.count
      + searchMatchedExternalMcpServers.filter { !$0.enabled }.count
  }

  private var attentionPluginCount: Int {
    searchMatchedPlugins.filter { PluginServiceDirectory.actionableStatus(for: $0).needsAttention }
      .count
      + searchMatchedExternalMcpServers.filter {
        extensionsStore.externalMcpProbeResults[$0.id]?.ok == false
      }.count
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
              || model.extensionCatalogLoading || extensionsStore.externalMcpLoading
          ) {
            refreshCatalog()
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
      let catalogRefreshed: Bool? =
        model.extensionCatalogLoading ? nil : await model.refreshExtensionCatalog()
      if catalogRefreshed != true && extensionsStore.externalMcpServers.isEmpty {
        await model.loadExternalMcpServers()
      }
    }
    .sheet(item: $selectedOfficialPlugin) { item in
      officialPluginDetailSheet(item) { selectedOfficialPlugin = nil }
    }
    .sheet(item: $selectedConnectedPlugin) { item in
      connectedPluginDetailSheet(item) { selectedConnectedPlugin = nil }
    }
  }

  private var pluginsCatalogBody: some View {
    let archGroups = PluginServiceDirectory.groupedByArchitectureLayer(filteredPlugins)
    let domainGroups = PluginServiceDirectory.grouped(filteredPlugins)
    let catalogOfficialItems =
      pluginStatusFilter == .all
      ? PluginServiceDirectory.catalogOnlyOfficialPlugins(
        filteredOfficialPlugins, connected: model.plugins)
      : []
    let trimmedQuery = pluginSearchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    let hasVisibleGroups = groupByArchitectureLayer ? !archGroups.isEmpty : !domainGroups.isEmpty

    return ForgeScrollView {
      LazyVStack(alignment: .leading, spacing: 24) {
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

        if !model.plugins.isEmpty || !extensionsStore.externalMcpServers.isEmpty {
          pluginStatusFilterBar
        }

        if groupByArchitectureLayer {
          ForEach(archGroups) { group in
            VStack(alignment: .leading, spacing: 10) {
              VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                  ForgeIcon(systemName: group.layer.symbolName, size: 12)
                    .foregroundStyle(theme.ink.secondary.color)
                  Text(group.layer.title)
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(theme.ink.primary.color)
                  Text("\(group.items.count)")
                    .font(.system(size: 11.5, weight: .medium, design: .rounded))
                    .foregroundStyle(theme.ink.tertiary.color)
                }
                Text(group.layer.subtitle)
                  .font(.system(size: 11.5))
                  .foregroundStyle(theme.ink.tertiary.color)
              }
              .padding(.horizontal, 12)

              LazyVGrid(
                columns: [GridItem(.adaptive(minimum: 340, maximum: 520), spacing: 18)],
                spacing: 6
              ) {
                ForEach(group.items, id: \.pluginId) { item in
                  connectedPluginGridRow(item)
                }
              }
            }
          }
        } else if !domainGroups.isEmpty {
          ForEach(domainGroups) { group in
            VStack(alignment: .leading, spacing: 10) {
              HStack(spacing: 6) {
                Text(group.category.title)
                  .font(.system(size: 13.5, weight: .semibold))
                  .foregroundStyle(theme.ink.primary.color)
                Text("\(group.items.count)")
                  .font(.system(size: 11.5, weight: .medium, design: .rounded))
                  .foregroundStyle(theme.ink.tertiary.color)
              }
              .padding(.horizontal, 12)

              LazyVGrid(
                columns: [GridItem(.adaptive(minimum: 340, maximum: 520), spacing: 18)],
                spacing: 6
              ) {
                ForEach(group.items, id: \.pluginId) { item in
                  connectedPluginGridRow(item)
                }
              }
            }
          }
        }

        if !catalogOfficialItems.isEmpty {
          VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
              Text(L10n.t("library.availableOfficialPlugins"))
                .font(.system(size: 13.5, weight: .semibold))
                .foregroundStyle(theme.ink.primary.color)
              Text("\(catalogOfficialItems.count)")
                .font(.system(size: 11.5, weight: .medium, design: .rounded))
                .foregroundStyle(theme.ink.tertiary.color)
            }
            .padding(.horizontal, 12)

            LazyVGrid(
              columns: [GridItem(.adaptive(minimum: 340, maximum: 520), spacing: 18)],
              spacing: 6
            ) {
              ForEach(catalogOfficialItems) { item in
                officialPluginGridRow(item)
              }
            }
          }
        }

        if !filteredExternalMcpServers.isEmpty
          || (pluginStatusFilter == .all && trimmedQuery.isEmpty)
        {
          ExternalMcpServersSection(
            model: model,
            filteredServers: filteredExternalMcpServers,
            isFiltered: !trimmedQuery.isEmpty || pluginStatusFilter != .all
          )
        }

        if !hasVisibleGroups && catalogOfficialItems.isEmpty && filteredExternalMcpServers.isEmpty {
          HStack(spacing: 12) {
            Text(
              !trimmedQuery.isEmpty
                ? L10n.t("library.notFound", "\(trimmedQuery)")
                : (pluginStatusFilter != .all
                  ? L10n.t("extensionsHub.noFilterMatches")
                  : L10n.t("library.noPluginsAvailable"))
            )
            .font(.system(size: 13))
            .foregroundStyle(theme.ink.secondary.color)
            if !trimmedQuery.isEmpty || pluginStatusFilter != .all {
              Button(
                pluginStatusFilter != .all
                  ? L10n.t("extensionsHub.clearFilters")
                  : L10n.t("common.clearSearch")
              ) {
                pluginSearchQuery = ""
                pluginStatusFilter = .all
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

  private var pluginStatusFilterBar: some View {
    let visibleFilters: [(filter: PluginCatalogStatusFilter, count: Int)] = {
      var list: [(PluginCatalogStatusFilter, Int)] = [
        (.all, searchMatchedPlugins.count + searchMatchedExternalMcpServers.count),
        (.enabled, enabledPluginCount),
        (.disabled, disabledPluginCount),
      ]
      if attentionPluginCount > 0 || pluginStatusFilter == .attention {
        list.append((.attention, attentionPluginCount))
      }
      return list
    }()

    return HStack(spacing: 6) {
      ForEach(visibleFilters, id: \.filter.id) { entry in
        let selected = pluginStatusFilter == entry.filter
        Button {
          pluginStatusFilter = entry.filter
        } label: {
          HStack(spacing: 5) {
            if entry.filter == .attention && entry.count > 0 {
              Circle()
                .fill(theme.semantic.decision.color)
                .frame(width: 6, height: 6)
            }
            Text(entry.filter.title)
              .font(.system(size: 12, weight: selected ? .semibold : .regular))
            Text("\(entry.count)")
              .font(.system(size: 11, weight: .medium, design: .rounded))
              .foregroundStyle(
                selected ? theme.ink.primary.color.opacity(0.75) : theme.ink.tertiary.color
              )
          }
          .foregroundStyle(selected ? theme.ink.primary.color : theme.ink.secondary.color)
          .padding(.horizontal, 11)
          .padding(.vertical, 5)
          .background(
            selected ? theme.surfaces.controlSecondary.color : Color.clear,
            in: Capsule()
          )
          .contentShape(Capsule())
        }
        .buttonStyle(.plain)
      }
      Spacer(minLength: 8)

      HStack(spacing: 4) {
        Circle()
          .fill(theme.semantic.delivered.color)
          .frame(width: 5.5, height: 5.5)
        Text(L10n.t("plugin.layer.brokerBadge"))
          .font(.system(size: 11, weight: .medium))
          .foregroundStyle(theme.ink.tertiary.color)
      }
      .padding(.horizontal, 9)
      .padding(.vertical, 4)
      .background(theme.surfaces.canvasRecessed.color, in: Capsule())
      .help(L10n.t("plugin.layer.brokerTooltip"))

      Button {
        groupByArchitectureLayer.toggle()
      } label: {
        HStack(spacing: 4) {
          ForgeIcon(
            systemName: groupByArchitectureLayer ? "square.stack.3d.up" : "rectangle.grid.2x2",
            size: 11
          )
          Text(
            groupByArchitectureLayer
              ? L10n.t("plugin.layer.modeLayered")
              : L10n.t("plugin.layer.modeDomain")
          )
          .font(.system(size: 11, weight: .medium))
        }
        .foregroundStyle(theme.ink.secondary.color)
        .padding(.horizontal, 10)
        .padding(.vertical, 4)
        .background(theme.surfaces.controlSecondary.color, in: Capsule())
        .contentShape(Capsule())
      }
      .buttonStyle(.plain)
      .help(L10n.t("plugin.layer.toggleHelp"))
    }
    .padding(.horizontal, 12)
  }

  private func connectedPluginGridRow(_ item: ProjectPluginDetail) -> some View {
    let status = PluginServiceDirectory.actionableStatus(for: item)
    let official = PluginServiceDirectory.matchingOfficialPlugin(
      for: item, in: model.pluginManagement)
    let subtitle = PluginServiceDirectory.rowSubtitle(for: item, official: official, status: status)
    let hasUpdate =
      official.map {
        $0.compatible && $0.installedVersion != nil && $0.installedVersion != $0.version
      }
      ?? false
    let badge = pluginBadgeStyle(id: item.pluginId)
    let protocolBadge = PluginServiceDirectory.connectorProtocolBadge(for: item)
    let rowBadge: (text: String, tone: ForgeNeutralTone)? = {
      if status.needsAttention {
        return (status.badge, .caution)
      }
      if !item.enabled {
        return (status.badge, .neutral)
      }
      if hasUpdate {
        return (L10n.t("library.update"), .accent)
      }
      if let protocolBadge {
        return (protocolBadge, protocolBadge == "MCP" ? .accent : .neutral)
      }
      return nil
    }()

    return ForgeOpenGridItem(
      title: PluginServiceDirectory.localizedDisplayName(for: item),
      subtitle: subtitle,
      symbol: badge.symbol,
      tone: badge.tone,
      badge: rowBadge
    ) {
      HStack(spacing: 6) {
        if hasUpdate, let official {
          Button(L10n.t("library.update")) {
            Task { await model.installOfficialPlugin(official) }
          }
          .buttonStyle(.forgeSecondary)
          .disabled(model.pluginManagementLoading)
          .help(L10n.t("library.updateToVersion", "\(official.version)"))
        }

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
          .help("\(status.badge) · \(status.summary)")

        ForgeFlatIconButton(systemName: "ellipsis", helpText: L10n.t("designSystem.action.details"))
        {
          openConnectedPluginDetail(item)
        }
      }
    }
    .opacity(item.enabled ? 1.0 : 0.62)
    .contentShape(Rectangle())
    .onTapGesture {
      openConnectedPluginDetail(item)
    }
  }

  private func officialPluginGridRow(_ item: PluginManagementItem) -> some View {
    let hasUpdate =
      item.compatible && item.installedVersion != nil && item.installedVersion != item.version
    let needsFreshInstall = item.compatible && item.installedVersion == nil
    let badge = pluginBadgeStyle(id: item.pluginId)

    let officialSummary = PluginServiceDirectory.localizedDescription(
      pluginId: item.pluginId,
      fallbackName: item.name,
      officialDescription: item.description
    )
    return ForgeOpenGridItem(
      title: PluginServiceDirectory.localizedDisplayName(
        pluginId: item.pluginId, fallback: item.name),
      subtitle: (officialSummary?.isEmpty == false
        ? officialSummary! : L10n.t("library.officialPlugins")),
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
            .frame(width: ForgeRhythm.toolbarTarget, height: ForgeRhythm.toolbarTarget)
            .forgeHoverFill(cornerRadius: 14)
          }
          .buttonStyle(.plain)
          .disabled(model.pluginManagementLoading)
          .help(hasUpdate ? L10n.t("library.update") : L10n.t("libraryWorkspace.install"))
          .accessibilityLabel(hasUpdate ? L10n.t("library.update") : L10n.t("libraryWorkspace.install"))
        } else {
          Circle()
            .fill(theme.semantic.delivered.color)
            .frame(width: 7, height: 7)
            .padding(.trailing, 2)
          ForgeFlatIconButton(
            systemName: "ellipsis",
            helpText: L10n.t("library.permissionsAndDetails")
          ) {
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

  private func openConnectedPluginDetail(_ item: ProjectPluginDetail) {
    selectedConnectedPlugin = item
    Task { await model.loadPluginAuthorizations(for: item.pluginId) }
  }

  func pluginBadgeStyle(id: String) -> (symbol: String, tone: ForgeNeutralTone) {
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

  private func refreshCatalog() {
    Task {
      await model.loadPluginsPage()
      let catalogRefreshed = await model.refreshExtensionCatalog()
      if catalogRefreshed != true {
        await model.loadExternalMcpServers()
      }
    }
  }
}
