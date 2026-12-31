import ForgeExtensionHost
import SwiftUI

/// Capabilities tab inside `BotInspectorPanel`:
/// surfaces MCP tool surface, skills, custom agent profiles, slash commands, hooks, executors, components, and subsystems.
struct BotInspectorCapabilitiesTab: View {
  let model: NativeWorkspace
  @ObservedObject private var extensionsStore: ExtensionsWorkspaceStore
  @ObservedObject var extensionHost: ForgeExtensionHostCoordinator
  let selectedSkillIds: [String]
  @Environment(\.forgeTheme) private var theme

  @State private var searchText: String = ""
  @State private var showAllSkills: Bool = false
  @State private var showAllProfiles: Bool = false
  @State private var showAllCommands: Bool = false
  @State private var showAllHooks: Bool = false
  @State private var showAllComponents: Bool = false
  @State private var showAllSubsystems: Bool = false

  init(
    model: NativeWorkspace,
    extensionHost: ForgeExtensionHostCoordinator,
    selectedSkillIds: [String]
  ) {
    self.model = model
    self._extensionsStore = ObservedObject(wrappedValue: model.extensionsStore)
    self._extensionHost = ObservedObject(wrappedValue: extensionHost)
    self.selectedSkillIds = selectedSkillIds
  }

  private var trimmedQuery: String {
    searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
  }

  private func matchesQuery(_ fields: String?...) -> Bool {
    let q = trimmedQuery
    guard !q.isEmpty else { return true }
    return fields.contains { field in
      guard let field, !field.isEmpty else { return false }
      return field.localizedCaseInsensitiveContains(q)
    }
  }

  private var searchBar: some View {
    HStack(spacing: 6) {
      ForgeIcon(systemName: "magnifyingglass", size: 11.5)
        .foregroundStyle(theme.ink.tertiary.color)
      TextField(L10n.t("botInspectorCapabilities.searchPlaceholder"), text: $searchText)
        .textFieldStyle(.plain)
        .font(.system(size: 12))
        .foregroundStyle(theme.ink.primary.color)
      if !searchText.isEmpty {
        Button {
          searchText = ""
        } label: {
          ForgeIcon(systemName: "xmark.circle.fill", size: 11.5)
            .foregroundStyle(theme.ink.tertiary.color)
        }
        .buttonStyle(.plain)
        .help(L10n.t("common.clearSearch"))
        .accessibilityLabel(L10n.t("common.clearSearch"))
      }
    }
    .padding(.horizontal, 9)
    .padding(.vertical, 6)
    .background(theme.surfaces.canvasRecessed.color, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 7, style: .continuous).strokeBorder(theme.strokes.hairline.color, lineWidth: 1))
  }

  @ViewBuilder
  private func expandToggle(totalCount: Int, limit: Int, isExpanded: Binding<Bool>) -> some View {
    if trimmedQuery.isEmpty && totalCount > limit {
      HStack {
        Button { isExpanded.wrappedValue.toggle() } label: {
          HStack(spacing: 4) {
            Text(isExpanded.wrappedValue ? L10n.t("botInspectorCapabilities.showLess") : L10n.t("botInspectorCapabilities.showAll", "\(totalCount)"))
              .font(.system(size: 11, weight: .medium))
            ForgeIcon(systemName: isExpanded.wrappedValue ? "chevron.up" : "chevron.down", size: 9.5)
          }
          .foregroundStyle(theme.semantic.accent.color)
        }
        .buttonStyle(.plain)
        Spacer()
      }
      .padding(.top, -6)
    }
  }

  var body: some View {
    let query = trimmedQuery
    let isFiltering = !query.isEmpty
    let selectedSkillSet = Set(selectedSkillIds)

    let allSkills = model.agentExtensions?.skills ?? []
    let sortedSkills = allSkills.enumerated().sorted { lhs, rhs in
      let lhsSelected = selectedSkillSet.contains(lhs.element.id)
      let rhsSelected = selectedSkillSet.contains(rhs.element.id)
      if lhsSelected != rhsSelected { return lhsSelected }
      return lhs.offset < rhs.offset
    }.map(\.element)
    let filteredSkills = sortedSkills.filter { matchesQuery($0.name, $0.description, $0.id) }

    let filteredProfiles = model.currentAgentProfiles.filter {
      matchesQuery($0.name, $0.description, $0.model, $0.id)
    }
    let filteredCommands = model.currentAgentCommands.filter {
      matchesQuery($0.name, $0.description, $0.argumentHint, $0.id)
    }
    let filteredHooks = (model.agentExtensions?.hooks ?? []).filter {
      matchesQuery($0.event, $0.routeId, $0.source)
    }
    let filteredExecutors = (model.agentExtensions?.agents ?? []).filter {
      matchesQuery($0.name, $0.version, $0.authenticationReadiness)
    }

    let (components, subsystems): ([ForgeExtensionRegistryEntry], [ForgeExtensionRegistryEntry]) = {
      var comps: [ForgeExtensionRegistryEntry] = []
      var subs: [ForgeExtensionRegistryEntry] = []
      for entry in extensionHost.entries {
        guard matchesQuery(entry.title, entry.id) else { continue }
        if entry.kind == .component {
          comps.append(entry)
        } else if entry.kind == .subsystem {
          subs.append(entry)
        }
      }
      return (comps, subs)
    }()

    let filteredPlugins = model.pluginManagement.filter {
      matchesQuery($0.name, $0.version)
    }

    let hasAnyFilterMatch =
      !filteredSkills.isEmpty || !filteredProfiles.isEmpty || !filteredCommands.isEmpty
      || !filteredHooks.isEmpty || !filteredExecutors.isEmpty || !components.isEmpty
      || !subsystems.isEmpty || !filteredPlugins.isEmpty

    VStack(alignment: .leading, spacing: 14) {
      searchBar

      if !isFiltering {
        if let surface = model.toolSurface {
          VStack(alignment: .leading, spacing: 4) {
            ForgeSectionHeader(L10n.t("botInspectorCapabilities.mcpToolsSurface"))
            HStack(spacing: 6) {
              ForgeMetaBadge(text: L10n.t("botInspectorCapabilities.toolCount", "\(surface.exposedToolCount)"), tone: .positive)
              ForgeMetaBadge(text: L10n.t("botInspectorCapabilities.capabilityCount", "\(surface.capabilityCount)"), tone: .neutral)
              if surface.staleConnector {
                ForgeMetaBadge(text: L10n.t("botInspectorCapabilities.connectionNeedsRefresh"), tone: .caution)
              }
              Text("v\(surface.version)")
                .font(.system(size: 10.5, design: .monospaced))
                .foregroundStyle(theme.ink.tertiary.color)
            }
          }
        } else if let toolErr = model.toolSurfaceError, !toolErr.isEmpty {
          ForgeInlineEmptyNotice(L10n.t("botInspectorCapabilities.toolSurfaceLoadFailed", "\(toolErr)")) {
            Button(L10n.t("task.action.retry")) { Task { await model.loadAgentCapabilities() } }
              .buttonStyle(.forgeGhost)
          }
        }

        if let extErr = model.agentExtensionsError, !extErr.isEmpty {
          ForgeInlineEmptyNotice(L10n.t("botInspectorCapabilities.extensionCatalogLoadFailed", "\(extErr)")) {
            Button(L10n.t("task.action.retry")) { Task { await model.loadAgentCapabilities() } }
              .buttonStyle(.forgeGhost)
          }
        }
      }

      if isFiltering && !hasAnyFilterMatch {
        ForgeInlineEmptyNotice(L10n.t("botInspectorCapabilities.noFilterMatches"))
      }

      if !filteredSkills.isEmpty {
        let visibleSkills =
          (isFiltering || showAllSkills) ? filteredSkills : Array(filteredSkills.prefix(12))
        ForgeSectionHeader(L10n.t("botInspectorCapabilities.skillsLimit"), count: filteredSkills.count)
        ForgeListContainer {
          ForEach(Array(visibleSkills.enumerated()), id: \.element.id) { idx, skill in
            let isSelected = selectedSkillSet.contains(skill.id)
            Button {
              model.toggleSelectedSkill(skill.id)
            } label: {
              ForgeListRow(
                showDivider: idx < visibleSkills.count - 1, selected: isSelected,
                verticalPadding: 7
              ) {
                HStack(spacing: 8) {
                  ForgeIcon(systemName: isSelected ? "checkmark.circle.fill" : "circle", size: 11.5)
                    .foregroundStyle(
                      isSelected ? theme.semantic.accent.color : theme.ink.tertiary.color)
                  VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 5) {
                      Text(skill.name)
                        .font(.system(size: 12, weight: isSelected ? .semibold : .regular))
                        .foregroundStyle(theme.ink.primary.color)
                      ForgeMetaBadge(
                        text: skill.scope == "project" ? L10n.t("botInspectorCapabilities.projectScope") : L10n.t("botInspectorCapabilities.personal"),
                        tone: skill.scope == "project" ? .accent : .neutral
                      )
                    }
                    if let desc = skill.description, !desc.isEmpty {
                      Text(desc)
                        .font(.system(size: 10.5))
                        .foregroundStyle(theme.ink.tertiary.color)
                        .lineLimit(1)
                    }
                  }
                  Spacer()
                }
              }
            }
            .buttonStyle(.plain)
          }
        }
        expandToggle(totalCount: filteredSkills.count, limit: 12, isExpanded: $showAllSkills)
      }

      if !filteredProfiles.isEmpty {
        let visibleProfiles =
          (isFiltering || showAllProfiles) ? filteredProfiles : Array(filteredProfiles.prefix(8))
        ForgeSectionHeader(L10n.t("botInspectorCapabilities.agentsCustomRoles"), count: filteredProfiles.count)
        ForgeListContainer {
          ForEach(Array(visibleProfiles.enumerated()), id: \.element.id) {
            idx, profile in
            let consulting = model.agentProfileConsultingId == profile.id
            Button {
              Task { await model.consultAgentProfile(profile) }
            } label: {
              ForgeListRow(
                showDivider: idx < visibleProfiles.count - 1, verticalPadding: 7
              ) {
                HStack(spacing: 8) {
                  VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 5) {
                      Text(profile.name)
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(theme.ink.primary.color)
                        .lineLimit(1)
                      ForgeMetaBadge(
                        text: profile.scope == "project" ? L10n.t("botInspectorCapabilities.projectScope") : L10n.t("botInspectorCapabilities.personal"),
                        tone: profile.scope == "project" ? .accent : .neutral
                      )
                      if let modelName = profile.model, !modelName.isEmpty {
                        ForgeMetaBadge(text: modelName, tone: .neutral)
                      }
                    }
                    if !profile.description.isEmpty {
                      Text(profile.description)
                        .font(.system(size: 10.5))
                        .foregroundStyle(theme.ink.tertiary.color)
                        .lineLimit(1)
                    }
                  }
                  Spacer()
                  if consulting {
                    ProgressView().controlSize(.small)
                  } else {
                    Text(L10n.t("botInspectorCapabilities.consult"))
                      .font(.system(size: 10.5))
                      .foregroundStyle(theme.semantic.accent.color)
                  }
                }
              }
            }
            .buttonStyle(.plain)
            .disabled(model.agentProfileConsultingId != nil)
          }
        }
        expandToggle(totalCount: filteredProfiles.count, limit: 8, isExpanded: $showAllProfiles)
      }

      if !filteredCommands.isEmpty {
        let visibleCommands =
          (isFiltering || showAllCommands) ? filteredCommands : Array(filteredCommands.prefix(8))
        ForgeSectionHeader(L10n.t("botInspectorCapabilities.quickCommands"), count: filteredCommands.count)
        ForgeListContainer {
          ForEach(Array(visibleCommands.enumerated()), id: \.element.id) {
            idx, cmd in
            Button {
              model.prepareCommand(cmd)
            } label: {
              ForgeListRow(
                showDivider: idx < visibleCommands.count - 1, verticalPadding: 6
              ) {
                HStack(spacing: 8) {
                  VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 5) {
                      Text(cmd.name)
                        .font(.system(size: 11.5, design: .monospaced))
                        .foregroundStyle(theme.semantic.accent.color)
                      ForgeMetaBadge(
                        text: cmd.scope == "project" ? L10n.t("botInspectorCapabilities.projectScope") : L10n.t("botInspectorCapabilities.personal"),
                        tone: cmd.scope == "project" ? .accent : .neutral
                      )
                    }
                    if let hint = cmd.argumentHint, !hint.isEmpty {
                      Text(hint)
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundStyle(theme.ink.tertiary.color)
                        .lineLimit(1)
                    } else if let desc = cmd.description, !desc.isEmpty {
                      Text(desc)
                        .font(.system(size: 10.5))
                        .foregroundStyle(theme.ink.tertiary.color)
                        .lineLimit(1)
                    }
                  }
                  Spacer()
                  Text(L10n.t("botInspectorCapabilities.insert"))
                    .font(.system(size: 10.5))
                    .foregroundStyle(theme.ink.tertiary.color)
                }
              }
            }
            .buttonStyle(.plain)
          }
        }
        expandToggle(totalCount: filteredCommands.count, limit: 8, isExpanded: $showAllCommands)
      }

      if !filteredHooks.isEmpty {
        let visibleHooks = (isFiltering || showAllHooks) ? filteredHooks : Array(filteredHooks.prefix(8))
        ForgeSectionHeader(L10n.t("botInspectorCapabilities.hooksRouting"), count: filteredHooks.count)
        ForgeListContainer {
          ForEach(Array(visibleHooks.enumerated()), id: \.element.id) { idx, hook in
            ForgeListRow(showDivider: idx < visibleHooks.count - 1, verticalPadding: 6) {
              HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                  HStack(spacing: 5) {
                    Text(hook.event)
                      .font(.system(size: 11.5, weight: .medium))
                      .foregroundStyle(theme.ink.primary.color)
                    Text(hook.routeId)
                      .font(.system(size: 10.5, design: .monospaced))
                      .foregroundStyle(theme.ink.tertiary.color)
                      .lineLimit(1)
                  }
                  Text(L10n.t("botInspectorCapabilities.scriptsStatus", "\(hook.presentScriptCount)", "\(hook.scripts.count)", "\(hook.source)"))
                    .font(.system(size: 10.5))
                    .foregroundStyle(theme.ink.tertiary.color)
                    .lineLimit(1)
                }
                Spacer()
                ForgeMetaBadge(
                  text: hook.configured ? L10n.t("botInspectorCapabilities.configured") : L10n.t("botInspectorCapabilities.notConfigured"),
                  tone: hook.configured ? .positive : .neutral
                )
              }
            }
          }
        }
        expandToggle(totalCount: filteredHooks.count, limit: 8, isExpanded: $showAllHooks)
      }

      if !filteredExecutors.isEmpty {
        ForgeSectionHeader(L10n.t("botInspectorCapabilities.executors"), count: filteredExecutors.count)
        ForgeListContainer {
          ForEach(Array(filteredExecutors.enumerated()), id: \.element.id) { idx, exec in
            ForgeListRow(showDivider: idx < filteredExecutors.count - 1, verticalPadding: 6) {
              HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 2) {
                  Text(exec.name)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(theme.ink.primary.color)
                  Text(exec.version ?? exec.authenticationReadiness)
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(theme.ink.tertiary.color)
                    .lineLimit(1)
                }
                Spacer()
                ForgeMetaBadge(
                  text: exec.ready ? L10n.t("botInspectorCapabilities.ready") : (exec.found ? L10n.t("botInspectorCapabilities.unauthenticated") : L10n.t("botInspectorCapabilities.notInstalled")),
                  tone: exec.ready ? .positive : (exec.found ? .caution : .neutral)
                )
              }
            }
          }
        }
      }

      if !components.isEmpty {
        let visibleComponents = (isFiltering || showAllComponents) ? components : Array(components.prefix(8))
        ForgeSectionHeader(L10n.t("botInspectorCapabilities.components"), count: components.count)
        ForgeListContainer {
          ForEach(Array(visibleComponents.enumerated()), id: \.element.id) { idx, entry in
            Button {
              ForgeWindowRouter.shared.openExtensions(ExtensionsHubTab.components)
            } label: {
              ForgeListRow(showDivider: idx < visibleComponents.count - 1, verticalPadding: 6) {
                HStack(spacing: 8) {
                  ForgeIcon(systemName: "square.grid.2x2", size: 11)
                    .foregroundStyle(
                      entry.enabled ? theme.semantic.accent.color : theme.ink.tertiary.color)
                  VStack(alignment: .leading, spacing: 2) {
                    Text(entry.title)
                      .font(.system(size: 12, weight: .medium))
                      .foregroundStyle(theme.ink.primary.color)
                      .lineLimit(1)
                    Text("v\(entry.activeVersion) · \(entry.id)")
                      .font(.system(size: 10.5, design: .monospaced))
                      .foregroundStyle(theme.ink.tertiary.color)
                      .lineLimit(1)
                  }
                  Spacer()
                  ForgeMetaBadge(
                    text: entry.enabled ? L10n.t("botInspectorCapabilities.enabled") : L10n.t("botInspectorCapabilities.disabled"),
                    tone: entry.enabled ? .positive : .neutral
                  )
                }
              }
            }
            .buttonStyle(.plain)
          }
        }
        expandToggle(totalCount: components.count, limit: 8, isExpanded: $showAllComponents)
      }

      if !subsystems.isEmpty {
        let visibleSubsystems = (isFiltering || showAllSubsystems) ? subsystems : Array(subsystems.prefix(8))
        ForgeSectionHeader(L10n.t("botInspectorCapabilities.subsystems"), count: subsystems.count)
        ForgeListContainer {
          ForEach(Array(visibleSubsystems.enumerated()), id: \.element.id) { idx, entry in
            Button {
              if entry.enabled {
                ForgeWindowRouter.shared.openSubsystem(entry.id)
              } else {
                ForgeWindowRouter.shared.openExtensions(ExtensionsHubTab.subsystems)
              }
            } label: {
              ForgeListRow(showDivider: idx < visibleSubsystems.count - 1, verticalPadding: 6) {
                HStack(spacing: 8) {
                  ForgeIcon(systemName: "square.stack.3d.up", size: 11)
                    .foregroundStyle(
                      entry.enabled ? theme.semantic.accent.color : theme.ink.tertiary.color)
                  VStack(alignment: .leading, spacing: 2) {
                    Text(entry.title)
                      .font(.system(size: 12, weight: .medium))
                      .foregroundStyle(theme.ink.primary.color)
                      .lineLimit(1)
                    Text("v\(entry.activeVersion) · \(entry.id)")
                      .font(.system(size: 10.5, design: .monospaced))
                      .foregroundStyle(theme.ink.tertiary.color)
                      .lineLimit(1)
                  }
                  Spacer()
                  ForgeMetaBadge(
                    text: entry.enabled ? L10n.t("extension.renderer.open") : L10n.t("botInspectorCapabilities.disabled"),
                    tone: entry.enabled ? .positive : .neutral
                  )
                }
              }
            }
            .buttonStyle(.plain)
          }
        }
        expandToggle(totalCount: subsystems.count, limit: 8, isExpanded: $showAllSubsystems)
      }

      if !isFiltering && model.pluginManagementLoading {
        ForgeInlineEmptyNotice(L10n.t("botInspectorCapabilities.loadingStatus"))
      } else if !filteredPlugins.isEmpty {
        ForgeSectionHeader(L10n.t("botInspectorCapabilities.pluginCapabilities"), count: filteredPlugins.count)
        ForgeListContainer {
          ForEach(Array(filteredPlugins.enumerated()), id: \.element.id) { idx, item in
            ForgeListRow(showDivider: idx < filteredPlugins.count - 1, verticalPadding: 7) {
              HStack {
                VStack(alignment: .leading, spacing: 2) {
                  Text(item.name)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(theme.ink.primary.color)
                  Text("v\(item.version)")
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(theme.ink.tertiary.color)
                }
                Spacer()
                ForgeMetaBadge(
                  text: (item.enabled ?? false) ? L10n.t("botInspectorCapabilities.enabled") : L10n.t("botInspectorCapabilities.disabled"),
                  tone: (item.enabled ?? false) ? .positive : .neutral
                )
              }
            }
          }
        }
      } else if !isFiltering && model.agentExtensions == nil && model.toolSurface == nil {
        ForgeInlineEmptyNotice(L10n.t("botInspectorCapabilities.noCapabilitiesLoaded")) {
          Button(L10n.t("common.refresh")) { Task { await model.loadAgentCapabilities() } }
            .buttonStyle(.forgeGhost)
        }
      }

      HStack {
        Button(L10n.t("botInspectorCapabilities.managePluginsAndAuth")) {
          ForgeWindowRouter.shared.openExtensions(ExtensionsHubTab.plugins)
        }
        .buttonStyle(.forgeGhost)
        Spacer()
      }
    }
  }
}
