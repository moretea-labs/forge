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

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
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

      if let skills = model.agentExtensions?.skills, !skills.isEmpty {
        let selectedSkillSet = Set(selectedSkillIds)
        let visibleSkills = Array(skills.prefix(12))
        ForgeSectionHeader(L10n.t("botInspectorCapabilities.skillsLimit"), count: skills.count)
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
                        text: skill.scope == "project" ? L10n.t("sidebar.projects") : L10n.t("botInspectorCapabilities.personal"),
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
      }

      let profiles = model.currentAgentProfiles
      if !profiles.isEmpty {
        let visibleProfiles = Array(profiles.prefix(8))
        ForgeSectionHeader(L10n.t("botInspectorCapabilities.agentsCustomRoles"), count: profiles.count)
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
                        text: profile.scope == "project" ? L10n.t("sidebar.projects") : L10n.t("botInspectorCapabilities.personal"),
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
      }

      let commands = model.currentAgentCommands
      if !commands.isEmpty {
        let visibleCommands = Array(commands.prefix(8))
        ForgeSectionHeader(L10n.t("botInspectorCapabilities.quickCommands"), count: commands.count)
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
                        text: cmd.scope == "project" ? L10n.t("sidebar.projects") : L10n.t("botInspectorCapabilities.personal"),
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
      }

      if let hooks = model.agentExtensions?.hooks, !hooks.isEmpty {
        ForgeSectionHeader(L10n.t("botInspectorCapabilities.hooksRouting"), count: hooks.count)
        ForgeListContainer {
          ForEach(Array(hooks.prefix(8).enumerated()), id: \.element.id) { idx, hook in
            ForgeListRow(showDivider: idx < min(hooks.count, 8) - 1, verticalPadding: 6) {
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
      }

      if let executors = model.agentExtensions?.agents, !executors.isEmpty {
        ForgeSectionHeader(L10n.t("botInspectorCapabilities.executors"), count: executors.count)
        ForgeListContainer {
          ForEach(Array(executors.enumerated()), id: \.element.id) { idx, exec in
            ForgeListRow(showDivider: idx < executors.count - 1, verticalPadding: 6) {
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

      let (components, subsystems): ([ForgeExtensionRegistryEntry], [ForgeExtensionRegistryEntry]) =
        {
          var comps: [ForgeExtensionRegistryEntry] = []
          var subs: [ForgeExtensionRegistryEntry] = []
          for entry in extensionHost.entries {
            if entry.kind == .component {
              comps.append(entry)
            } else if entry.kind == .subsystem {
              subs.append(entry)
            }
          }
          return (comps, subs)
        }()
      if !components.isEmpty {
        let visibleComponents = Array(components.prefix(8))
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
                    text: entry.enabled ? L10n.t("enum.workflowFilterTab.active") : L10n.t("enum.workflowFilterTab.inactive"),
                    tone: entry.enabled ? .positive : .neutral
                  )
                }
              }
            }
            .buttonStyle(.plain)
          }
        }
      }

      if !subsystems.isEmpty {
        ForgeSectionHeader(L10n.t("botInspectorCapabilities.subsystems"), count: subsystems.count)
        ForgeListContainer {
          ForEach(Array(subsystems.prefix(8).enumerated()), id: \.element.id) { idx, entry in
            Button {
              if entry.enabled {
                ForgeWindowRouter.shared.openSubsystem(entry.id)
              } else {
                ForgeWindowRouter.shared.openExtensions(ExtensionsHubTab.subsystems)
              }
            } label: {
              ForgeListRow(showDivider: idx < min(subsystems.count, 8) - 1, verticalPadding: 6) {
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
                    text: entry.enabled ? L10n.t("extension.renderer.open") : L10n.t("enum.workflowFilterTab.inactive"),
                    tone: entry.enabled ? .positive : .neutral
                  )
                }
              }
            }
            .buttonStyle(.plain)
          }
        }
      }

      let items = model.pluginManagement
      if model.pluginManagementLoading {
        ForgeInlineEmptyNotice(L10n.t("botInspectorCapabilities.loadingStatus"))
      } else if !items.isEmpty {
        ForgeSectionHeader(L10n.t("botInspectorCapabilities.pluginCapabilities"), count: items.count)
        ForgeListContainer {
          ForEach(Array(items.enumerated()), id: \.element.id) { idx, item in
            ForgeListRow(showDivider: idx < items.count - 1, verticalPadding: 7) {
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
                  text: (item.enabled ?? false) ? L10n.t("enum.workflowFilterTab.active") : L10n.t("botInspectorCapabilities.disabled"),
                  tone: (item.enabled ?? false) ? .positive : .neutral
                )
              }
            }
          }
        }
      } else if model.agentExtensions == nil && model.toolSurface == nil {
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
