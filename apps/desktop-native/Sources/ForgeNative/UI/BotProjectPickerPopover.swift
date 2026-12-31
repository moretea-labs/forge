import AppKit
import SwiftUI

/// Workspace/project selector trigger and floating picker popover above the Bot composer.
struct BotProjectPickerPopover: View {
  let projects: [ForgeProject]
  let activeRepoId: String?
  let activeProjectName: String?
  @Binding var showProjectPopover: Bool
  @Binding var showRoutingPopover: Bool
  var showTrigger: Bool = true
  let onOpenProject: (String) -> Void
  let onSwitchToAssistant: () -> Void
  let onRemoveProject: (String) -> Void
  let onRegisterFolder: (String) -> Void

  @State private var projectTriggerHover = false
  @State private var projectSearchQuery = ""
  @State private var hoveredProjectId: String?
  @State private var showHiddenProjects = false
  @State private var activeActionProjectId: String? = nil
  @ObservedObject private var metadataStore = ForgeProjectMetadataStore.shared
  @AppStorage("forge.v4.hiddenProjectIds") private var hiddenProjectIdsRaw = ""
  @AppStorage("forge.v4.removedProjectIds") private var removedProjectIdsRaw = ""
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    Group {
      if showTrigger {
        composerProjectTrigger
      } else {
        Color.clear.frame(height: 1)
      }
    }
    .overlay(alignment: .bottomLeading) {
      if showProjectPopover {
        projectPopoverCard
          .fixedSize(horizontal: false, vertical: true)
          .padding(.bottom, showTrigger ? 28 : 8)
          .transition(.opacity.combined(with: .scale(scale: 0.96, anchor: .bottomLeading)))
      }
    }
  }

  private var composerProjectTrigger: some View {
    Button {
      showRoutingPopover = false
      showProjectPopover.toggle()
    } label: {
      HStack(spacing: 4) {
        if let activeProjectName {
          Text(activeProjectName)
            .font(.system(size: 11.5, weight: .medium))
            .lineLimit(1)
        }
        ForgeIcon(systemName: "chevron.down", size: 8.5)
          .foregroundStyle(theme.ink.tertiary.color)
      }
      .foregroundStyle(
        (projectTriggerHover || showProjectPopover)
          ? theme.ink.primary.color : theme.ink.secondary.color
      )
      .padding(.horizontal, activeProjectName == nil ? 0 : 8)
      .frame(minWidth: 24, minHeight: 22)
      .frame(height: 22)
      .background(
        (projectTriggerHover || showProjectPopover)
          ? theme.surfaces.controlSecondary.color : .clear,
        in: RoundedRectangle(cornerRadius: 6, style: .continuous)
      )
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .onHover { projectTriggerHover = $0 }
    .padding(.leading, 4)
  }

  private var hiddenProjectIds: Set<String> {
    Set(hiddenProjectIdsRaw.split(separator: ",").map(String.init))
  }

  private var removedProjectIds: Set<String> {
    Set(removedProjectIdsRaw.split(separator: ",").map(String.init))
  }

  private func toggleHiddenProject(_ repoId: String) {
    var set = hiddenProjectIds
    if set.contains(repoId) {
      set.remove(repoId)
    } else {
      set.insert(repoId)
    }
    hiddenProjectIdsRaw = set.sorted().joined(separator: ",")
  }

  private func removeProjectFromList(_ proj: ForgeProject) {
    var set = removedProjectIds
    set.insert(proj.repoId)
    removedProjectIdsRaw = set.sorted().joined(separator: ",")
    onRemoveProject(proj.repoId)
  }

  private var projectPopoverCard: some View {
    let query = projectSearchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    let availableProjects = projects.filter { !removedProjectIds.contains($0.repoId) }
    let hiddenCount = availableProjects.filter { hiddenProjectIds.contains($0.repoId) }.count
    let filteredProjects = availableProjects.filter { proj in
      let visibleByHide =
        showHiddenProjects || !query.isEmpty || !hiddenProjectIds.contains(proj.repoId)
      guard visibleByHide else { return false }
      return query.isEmpty || metadataStore.matchesQuery(proj, query: query)
    }

    return VStack(alignment: .leading, spacing: 2) {
      HStack(spacing: 6) {
        HStack(spacing: 6) {
          TextField(L10n.t("botProjectPicker.searchProjects"), text: $projectSearchQuery)
            .textFieldStyle(.plain)
            .font(.system(size: 12))
            .foregroundStyle(theme.ink.primary.color)
          if !projectSearchQuery.isEmpty {
            Button {
              projectSearchQuery = ""
            } label: {
              Text(L10n.t("common.clearShort"))
                .font(.system(size: 10.5))
                .foregroundStyle(theme.ink.tertiary.color)
            }
            .buttonStyle(.plain)
          }
        }
        .padding(.horizontal, 9)
        .frame(height: 28)
        .background(
          theme.surfaces.canvasRecessed.color,
          in: RoundedRectangle(cornerRadius: 7, style: .continuous)
        )

        Button {
          showProjectPopover = false
          projectSearchQuery = ""
          chooseWorkspaceFolder()
        } label: {
          ForgeIcon(systemName: "plus", size: 12)
            .foregroundStyle(theme.ink.secondary.color)
            .frame(width: 28, height: 28)
            .background(
              theme.surfaces.canvasRecessed.color,
              in: RoundedRectangle(cornerRadius: 7, style: .continuous)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(L10n.t("sidebar.addLocalWorkspaceHelp"))
        .accessibilityLabel(L10n.t("sidebar.addLocalWorkspaceHelp"))
      }
      .padding(.bottom, 4)

      Button {
        showProjectPopover = false
        projectSearchQuery = ""
        if activeRepoId != nil {
          onSwitchToAssistant()
        }
      } label: {
        HStack(spacing: 8) {
          VStack(alignment: .leading, spacing: 1) {
            Text(L10n.t("botProjectPicker.assistantMode"))
              .font(.system(size: 12, weight: activeRepoId == nil ? .medium : .regular))
              .foregroundStyle(theme.ink.primary.color)
            Text(L10n.t("botProjectPicker.autoDetectDirectory"))
              .font(.system(size: 10.5))
              .foregroundStyle(theme.ink.tertiary.color)
          }
          Spacer()
          if activeRepoId == nil {
            ForgeIcon(systemName: "checkmark", size: 10.5)
              .foregroundStyle(theme.ink.primary.color)
          }
        }
        .padding(.horizontal, 9)
        .padding(.vertical, 6)
        .background(
          activeRepoId == nil ? theme.surfaces.controlSecondary.color.opacity(0.65) : .clear,
          in: RoundedRectangle(cornerRadius: 7, style: .continuous)
        )
        .forgeHoverFill(cornerRadius: 7)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)

      if !availableProjects.isEmpty {
        Rectangle()
          .fill(theme.strokes.hairline.color)
          .frame(height: 0.5)
          .padding(.vertical, 4)

        if filteredProjects.isEmpty {
          Text(L10n.t("botProjectPicker.noMatchingProjects"))
            .font(.system(size: 11.5))
            .foregroundStyle(theme.ink.tertiary.color)
            .padding(.horizontal, 9)
            .padding(.vertical, 8)
        } else {
          let listHeight = min(CGFloat(filteredProjects.count) * 40 + 4, 260)
          ForgeScrollView {
            LazyVStack(alignment: .leading, spacing: 2) {
              ForEach(filteredProjects) { proj in
                let isSelected = proj.repoId == activeRepoId
                let isHovered = hoveredProjectId == proj.repoId
                let isHidden = hiddenProjectIds.contains(proj.repoId)

                HStack(spacing: 6) {
                  Button {
                    showProjectPopover = false
                    projectSearchQuery = ""
                    onOpenProject(proj.repoId)
                  } label: {
                    VStack(alignment: .leading, spacing: 1) {
                      HStack(spacing: 5) {
                        Text(metadataStore.effectiveName(for: proj))
                          .font(.system(size: 12, weight: isSelected ? .medium : .regular))
                          .foregroundStyle(
                            isHidden ? theme.ink.tertiary.color : theme.ink.primary.color
                          )
                          .lineLimit(1)
                        if !proj.isGitRepository {
                          Text(L10n.t("botProjectPicker.directory"))
                            .font(.system(size: 9.5, weight: .medium))
                            .foregroundStyle(theme.ink.tertiary.color)
                            .padding(.horizontal, 4)
                            .padding(.vertical, 1)
                            .background(
                              theme.surfaces.controlSecondary.color.opacity(0.7), in: Capsule())
                        }
                      }
                      if !proj.abbreviatedPath.isEmpty {
                        Text(proj.abbreviatedPath)
                          .font(.system(size: 10))
                          .foregroundStyle(theme.ink.tertiary.color)
                          .lineLimit(1)
                          .truncationMode(.middle)
                      }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .contentShape(Rectangle())
                  }
                  .buttonStyle(.plain)

                  if isHovered || activeActionProjectId == proj.repoId {
                    Button {
                      activeActionProjectId =
                        (activeActionProjectId == proj.repoId) ? nil : proj.repoId
                    } label: {
                      ForgeIcon(systemName: "ellipsis", size: 11)
                        .foregroundStyle(theme.ink.tertiary.color)
                        .frame(width: 22, height: 22)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .help(L10n.t("common.moreActions"))
                    .accessibilityLabel(L10n.t("common.moreActions"))
                    .popover(
                      isPresented: Binding(
                        get: { activeActionProjectId == proj.repoId },
                        set: {
                          if !$0 && activeActionProjectId == proj.repoId {
                            activeActionProjectId = nil
                          }
                        }
                      ),
                      arrowEdge: .trailing
                    ) {
                      ForgeProjectActionPopover(
                        project: proj,
                        isHidden: isHidden,
                        onToggleHidden: { toggleHiddenProject(proj.repoId) },
                        onRemove: { removeProjectFromList(proj) },
                        onDismiss: { activeActionProjectId = nil }
                      )
                    }
                  } else if isSelected {
                    ForgeIcon(systemName: "checkmark", size: 10.5)
                      .foregroundStyle(theme.ink.primary.color)
                  }
                }
                .padding(.horizontal, 9)
                .padding(.vertical, 6)
                .background(
                  isSelected ? theme.surfaces.controlSecondary.color.opacity(0.65) : .clear,
                  in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                )
                .forgeHoverFill(cornerRadius: 7)
                .onHover { inside in
                  hoveredProjectId =
                    inside
                    ? proj.repoId : (hoveredProjectId == proj.repoId ? nil : hoveredProjectId)
                }
              }
            }
          }
          .frame(height: listHeight)
        }

        if hiddenCount > 0 && query.isEmpty {
          Button {
            showHiddenProjects.toggle()
          } label: {
            Text(showHiddenProjects ? L10n.t("botProjectPicker.hideHiddenProjects") : L10n.t("botProjectPicker.showHiddenCount", "\(hiddenCount)"))
              .font(.system(size: 11))
              .foregroundStyle(theme.ink.tertiary.color)
              .padding(.horizontal, 9)
              .padding(.vertical, 4)
              .frame(maxWidth: .infinity, alignment: .leading)
              .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
        }
      }
    }
    .padding(6)
    .frame(width: 256)
    .forgeGlassOverlay(cornerRadius: 14, material: .popover)
  }

  private func chooseWorkspaceFolder() {
    let panel = NSOpenPanel()
    panel.canChooseDirectories = true
    panel.canChooseFiles = false
    panel.allowsMultipleSelection = false
    panel.prompt = L10n.t("botProjectPicker.addWorkspace")
    if panel.runModal() == .OK, let url = panel.url {
      onRegisterFolder(url.path)
    }
  }
}
