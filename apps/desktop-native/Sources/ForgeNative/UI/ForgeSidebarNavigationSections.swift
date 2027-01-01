import ForgeExtensionHost
import SwiftUI

/// Pure runtime signal mapping for the V4 3-Space primary sidebar destinations.
enum ForgeSidebarSpaceSignalLogic {
  static func activeDot(
    for destination: DetaillessDestination,
    botRunning: Bool,
    goalsRunning: Bool,
    workflowsRunning: Bool
  ) -> Bool {
    switch destination {
    case .bot:
      return botRunning
    case .requirements:
      return goalsRunning
    case .workflows:
      return workflowsRunning
    default:
      return false
    }
  }

  static func badgeCount(
    for destination: DetaillessDestination,
    pendingDecisionCount: Int,
    pendingFlywheelCount: Int
  ) -> Int {
    switch destination {
    case .bot:
      return max(0, pendingDecisionCount)
    case .workflows:
      return max(0, pendingFlywheelCount)
    default:
      return 0
    }
  }
}

/// Scrollable navigation tools section (primary destinations, enabled subsystems, collapsible library)
/// rendered inside the unified sidebar ForgeScrollView.
struct ForgeSidebarToolsSection: View {
  let destination: DetaillessDestination
  var isBrowserOpen: Bool = false
  let activeSubsystemId: String?
  let enabledSubsystems: [ForgeExtensionRegistryEntry]
  let pendingDecisionCount: Int
  var pendingFlywheelCount: Int = 0
  let runningCount: Int
  var botRunning: Bool = false
  var workflowsRunning: Bool = false
  @Binding var libraryExpanded: Bool
  let onSelectDestination: (DetaillessDestination) -> Void
  let onSelectSubsystem: (String) -> Void
  let onOpenSubsystemsCatalog: () -> Void
  var disablingSubsystemIds: Set<String> = []
  var onDisableSubsystem: ((ForgeExtensionRegistryEntry) -> Void)? = nil

  @AppStorage("forge.v4.subsystemsExpanded") private var subsystemsExpanded = true
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    ForEach(DetaillessDestination.primaryCases) {
      item in
      DetaillessSidebarRow(
        destination: item,
        selected: activeSubsystemId == nil && destination == item,
        badgeCount: ForgeSidebarSpaceSignalLogic.badgeCount(
          for: item,
          pendingDecisionCount: pendingDecisionCount,
          pendingFlywheelCount: pendingFlywheelCount
        ),
        activeDot: ForgeSidebarSpaceSignalLogic.activeDot(
          for: item,
          botRunning: botRunning,
          goalsRunning: runningCount > 0,
          workflowsRunning: workflowsRunning
        )
      ) {
        onSelectDestination(item)
      }
    }

    HStack(spacing: 4) {
      Button {
        withAnimation(reduceMotion ? nil : .easeOut(duration: 0.14)) {
          subsystemsExpanded.toggle()
        }
      } label: {
        HStack(spacing: 5) {
          Text(L10n.t("sidebar.subsystems"))
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(theme.ink.tertiary.color)
          ForgeIcon(subsystemsExpanded ? .chevronDown : .chevronRight, size: 9)
            .foregroundStyle(theme.ink.tertiary.color.opacity(0.75))
        }
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)

      Spacer(minLength: 4)

      Button {
        onOpenSubsystemsCatalog()
      } label: {
        ForgeIcon(.plus, size: 12)
          .foregroundStyle(theme.ink.tertiary.color)
          .frame(width: 24, height: 24)
          .contentShape(Rectangle())
          .forgeHoverFill(cornerRadius: 6)
      }
      .buttonStyle(.plain)
      .help(L10n.t("sidebar.manageSubsystemsHelp"))
      .accessibilityLabel(L10n.t("sidebar.manageSubsystemsHelp"))
    }
    .padding(.horizontal, 10)
    .padding(.top, 10)
    .padding(.bottom, 2)

    if subsystemsExpanded {
      if enabledSubsystems.isEmpty {
        Button {
          onOpenSubsystemsCatalog()
        } label: {
          HStack(spacing: ForgeRhythm.navIconTextGap) {
            ForgeIcon(.cube, size: ForgeRhythm.compactIconSize)
              .foregroundStyle(theme.ink.tertiary.color)
              .frame(width: ForgeRhythm.navIconBox, height: ForgeRhythm.navIconBox)
            Text(L10n.t("sidebar.openExtensionsCatalog"))
              .font(.system(size: ForgeRhythm.compactTextSize))
              .foregroundStyle(theme.ink.tertiary.color)
              .lineLimit(1)
            Spacer(minLength: 0)
          }
          .padding(.horizontal, 10)
          .frame(height: 28)
          .background(
            activeSubsystemId == nil && destination == .plugins
              ? theme.surfaces.sidebarSelection.color : .clear,
            in: RoundedRectangle(cornerRadius: 7, style: .continuous)
          )
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .forgeHoverFill(cornerRadius: 7)
        .accessibilityIdentifier("sidebar.extensions.open")
      } else {
        ForEach(enabledSubsystems, id: \.id) { sub in
          let isSelected = activeSubsystemId == sub.id
          Button {
            onSelectSubsystem(sub.id)
          } label: {
            HStack(alignment: .center, spacing: ForgeRhythm.navIconTextGap) {
              ForgeIcon(.cube, size: ForgeRhythm.navIconSize)
                .foregroundStyle(
                  isSelected ? theme.semantic.accent.color : theme.ink.secondary.color
                )
                .frame(width: ForgeRhythm.navIconBox, height: ForgeRhythm.navIconBox)
              Text(sub.title)
                .font(
                  .system(size: ForgeRhythm.navTextSize, weight: isSelected ? .medium : .regular)
                )
                .foregroundStyle(isSelected ? theme.ink.primary.color : theme.ink.secondary.color)
                .lineLimit(1)
              Spacer(minLength: 4)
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
          .forgeHoverFill(cornerRadius: theme.radii.control)
          .contextMenu {
            Button {
              onSelectSubsystem(sub.id)
            } label: {
              ForgeLabel(L10n.t("subsystem.workspace.open"), icon: .cube)
            }
            Button {
              ForgeWindowRouter.shared.summonBot(
                ForgeBotSummonRequest(
                  prompt: L10n.t("subsystem.workspace.aiAdjustPrompt", "\(sub.id)"),
                  contextTitle: sub.title
                )
              )
            } label: {
              ForgeLabel(L10n.t("subsystem.workspace.aiAdjustFeatureAndView"), icon: .sparkles)
            }
            if let onDisableSubsystem {
              Divider()
              let isDisabling = disablingSubsystemIds.contains(sub.id)
              Button(role: .destructive) {
                onDisableSubsystem(sub)
              } label: {
                ForgeLabel(
                  isDisabling
                    ? L10n.t("subsystem.workspace.unpinning")
                    : L10n.t("subsystem.workspace.unpinAndDisable"),
                  icon: .x
                )
              }
              .disabled(isDisabling)
            }
          }
        }
      }
    }

    // Secondary destinations (Workspaces, Knowledge, Extensions) are converged into ⌘K & Settings;
    // Browser runs as a contextual live takeover drawer.
  }
}

/// Compact Projects quick-access section inside the unified scrollable sidebar (Codex-style).
struct ForgeSidebarProjectsSection: View {
  let projects: [ForgeProject]
  let activeRepoId: String?
  let runningRepoIds: Set<String>
  let destination: DetaillessDestination
  @Binding var projectsExpanded: Bool
  let onOpenProject: (String) -> Void
  var onRemoveProject: ((String) -> Void)? = nil
  let onAddLocalProject: () -> Void

  @State private var collapsedGroupIds: Set<String> = []
  @State private var activeActionProjectId: String? = nil
  @AppStorage("forge.v4.hiddenProjectIds") private var hiddenProjectIdsRaw = ""
  @AppStorage("forge.v4.removedProjectIds") private var removedProjectIdsRaw = ""
  @ObservedObject private var metadataStore = ForgeProjectMetadataStore.shared
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private var hiddenProjectIds: Set<String> {
    Set(hiddenProjectIdsRaw.split(separator: ",").map(String.init))
  }

  private func toggleHidden(_ repoId: String) {
    var set = hiddenProjectIds
    if set.contains(repoId) {
      set.remove(repoId)
    } else {
      set.insert(repoId)
    }
    hiddenProjectIdsRaw = set.sorted().joined(separator: ",")
  }

  private func removeProject(_ repoId: String) {
    var set = Set(removedProjectIdsRaw.split(separator: ",").map(String.init))
    set.insert(repoId)
    removedProjectIdsRaw = set.sorted().joined(separator: ",")
    onRemoveProject?(repoId)
  }

  private func computeVisibleProjects() -> [ForgeProject] {
    let hidden = hiddenProjectIds
    let removed = Set(removedProjectIdsRaw.split(separator: ",").map(String.init))
    return projects.filter { !removed.contains($0.repoId) && !hidden.contains($0.repoId) }
  }

  var body: some View {
    let expanded = projectsExpanded
    VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 4) {
        Button {
          withAnimation(reduceMotion ? nil : .easeOut(duration: 0.14)) {
            projectsExpanded.toggle()
          }
        } label: {
          HStack(spacing: 5) {
            Text(L10n.t("sidebar.projects"))
              .font(.system(size: 11, weight: .semibold))
              .foregroundStyle(theme.ink.tertiary.color)
            ForgeIcon(expanded ? .chevronDown : .chevronRight, size: 9)
              .foregroundStyle(theme.ink.tertiary.color.opacity(0.75))
          }
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)

        Spacer(minLength: 4)

        Button {
          onAddLocalProject()
        } label: {
          ForgeIcon(.plus, size: 12)
            .foregroundStyle(theme.ink.tertiary.color)
            .frame(width: 22, height: 22)
            .forgeHoverFill(cornerRadius: 6)
        }
        .buttonStyle(.plain)
        .help(L10n.t("sidebar.addLocalWorkspaceHelp"))
        .accessibilityLabel(L10n.t("sidebar.addLocalWorkspaceHelp"))
      }
      .padding(.horizontal, 10)
      .padding(.top, 10)
      .padding(.bottom, 2)

      if expanded {
        let currentVisible = computeVisibleProjects()
        if currentVisible.isEmpty {
          Button {
            onAddLocalProject()
          } label: {
            HStack(spacing: ForgeRhythm.navIconTextGap) {
              ForgeIcon(.folder, size: ForgeRhythm.compactIconSize)
                .foregroundStyle(theme.ink.tertiary.color)
                .frame(width: ForgeRhythm.navIconBox, height: ForgeRhythm.navIconBox)
              Text(L10n.t("sidebar.addLocalProjectPlaceholder"))
                .font(.system(size: ForgeRhythm.compactTextSize))
                .foregroundStyle(theme.ink.tertiary.color)
              Spacer(minLength: 0)
            }
            .padding(.horizontal, 10)
            .frame(height: 28)
            .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .forgeHoverFill(cornerRadius: 7)
        } else {
          let groups = metadataStore.groupedByParentFolder(currentVisible)
          let showGroupHeaders = groups.count > 1
          ForEach(groups) { group in
            let groupExpanded = !showGroupHeaders || !collapsedGroupIds.contains(group.id)
            if showGroupHeaders {
              Button {
                withAnimation(reduceMotion ? nil : .easeOut(duration: 0.14)) {
                  if collapsedGroupIds.contains(group.id) {
                    collapsedGroupIds.remove(group.id)
                  } else {
                    collapsedGroupIds.insert(group.id)
                  }
                }
              } label: {
                HStack(spacing: 5) {
                  ForgeIcon(groupExpanded ? .chevronDown : .chevronRight, size: 8)
                    .foregroundStyle(theme.ink.tertiary.color.opacity(0.75))
                  Text(group.title)
                    .font(.system(size: 10.5, weight: .semibold))
                    .foregroundStyle(theme.ink.tertiary.color)
                    .lineLimit(1)
                  Spacer(minLength: 4)
                  Text("\(group.projects.count)")
                    .font(.system(size: 10).monospacedDigit())
                    .foregroundStyle(theme.ink.tertiary.color.opacity(0.8))
                }
                .padding(.horizontal, 10)
                .padding(.top, 5)
                .padding(.bottom, 1)
                .contentShape(Rectangle())
              }
              .buttonStyle(.plain)
            }

            if groupExpanded {
              ForEach(group.projects) { project in
                ForgeSidebarProjectRow(
                  project: project,
                  displayName: metadataStore.effectiveName(for: project),
                  isSelected: project.repoId == activeRepoId && destination == .project,
                  hasRunningThread: runningRepoIds.contains(project.repoId),
                  showGroupHeaders: showGroupHeaders,
                  isActionOpen: Binding(
                    get: { activeActionProjectId == project.repoId },
                    set: { isOpen in
                      if isOpen {
                        activeActionProjectId = project.repoId
                      } else if activeActionProjectId == project.repoId {
                        activeActionProjectId = nil
                      }
                    }
                  ),
                  isHidden: hiddenProjectIds.contains(project.repoId),
                  onOpen: { onOpenProject(project.repoId) },
                  onToggleHidden: { toggleHidden(project.repoId) },
                  onRemove: { removeProject(project.repoId) }
                )
              }
            }
          }
        }
      }
    }
  }
}

private struct ForgeSidebarProjectRow: View {
  let project: ForgeProject
  let displayName: String
  let isSelected: Bool
  let hasRunningThread: Bool
  let showGroupHeaders: Bool
  @Binding var isActionOpen: Bool
  let isHidden: Bool
  let onOpen: () -> Void
  let onToggleHidden: () -> Void
  let onRemove: () -> Void

  @Environment(\.forgeTheme) private var theme
  @State private var isHovered = false

  var body: some View {
    let showActions = isHovered || isActionOpen
    HStack(alignment: .center, spacing: 2) {
      Button(action: onOpen) {
        HStack(alignment: .center, spacing: ForgeRhythm.navIconTextGap) {
          ForgeIcon(.folder, size: ForgeRhythm.compactIconSize)
            .foregroundStyle(
              isSelected ? theme.semantic.accent.color : theme.ink.secondary.color
            )
            .frame(width: ForgeRhythm.navIconBox, height: ForgeRhythm.navIconBox)
          Text(displayName)
            .font(
              .system(
                size: ForgeRhythm.compactTextSize,
                weight: isSelected ? .medium : .regular)
            )
            .foregroundStyle(
              isSelected ? theme.ink.primary.color : theme.ink.secondary.color
            )
            .lineLimit(1)
          Spacer(minLength: 4)
          if hasRunningThread && !showActions {
            ForgeStatusDot(status: .running, size: 6)
          }
        }
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)

      if showActions {
        Button {
          isActionOpen = true
        } label: {
          ForgeIcon(.ellipsis, size: 11)
            .foregroundStyle(theme.ink.tertiary.color)
            .frame(width: 20, height: 20)
            .forgeHoverFill(cornerRadius: 5)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(L10n.t("common.moreActions"))
        .accessibilityLabel(L10n.t("common.moreActions"))
        .popover(isPresented: $isActionOpen, arrowEdge: .trailing) {
          ForgeProjectActionPopover(
            project: project,
            isHidden: isHidden,
            onToggleHidden: onToggleHidden,
            onRemove: onRemove,
            onDismiss: { isActionOpen = false }
          )
        }
      }
    }
    .padding(.leading, showGroupHeaders ? 18 : 10)
    .padding(.trailing, 8)
    .frame(height: 28)
    .background(
      isSelected ? theme.surfaces.sidebarSelection.color : .clear,
      in: RoundedRectangle(cornerRadius: 7, style: .continuous)
    )
    .forgeHoverFill(cornerRadius: 7)
    .onHover { isHovered = $0 }
  }
}

/// Sidebar visibility toggle shown in General Settings.
struct SettingsSidebarPreferencesRow: View {
  @AppStorage("forge.v4.showProjectsInSidebar") private var showProjectsInSidebar = false
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    VStack(alignment: .leading, spacing: 24) {
      Rectangle()
        .fill(theme.strokes.hairline.color.opacity(0.6))
        .frame(height: 0.5)

      HStack(spacing: 16) {
        VStack(alignment: .leading, spacing: 3) {
          Text(L10n.t("settings.sidebarProjects.title"))
            .font(.system(size: 13.5, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          Text(L10n.t("settings.sidebarProjects.subtitle"))
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.tertiary.color)
        }
        Spacer()
        Toggle("", isOn: $showProjectsInSidebar)
          .labelsHidden()
          .toggleStyle(.switch)
      }
    }
  }
}
