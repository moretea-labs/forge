import AppKit
import SwiftUI

struct WorkspaceGroupsSection: View {
  let projects: [ForgeProject]
  var activeProjectId: String? = nil
  let searchQuery: String
  let onOpenProject: (String) -> Void
  let onRemoveProject: (String) -> Void

  @State private var collapsedWorkspaceGroupIds: Set<String> = []
  @State private var showHiddenProjects = false
  @State private var activeActionProjectId: String? = nil
  @AppStorage("forge.v4.hiddenProjectIds") private var hiddenProjectIdsRaw = ""
  @AppStorage("forge.v4.removedProjectIds") private var removedProjectIdsRaw = ""
  @ObservedObject private var metadataStore = ForgeProjectMetadataStore.shared
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private var hiddenProjectIds: Set<String> {
    Set(hiddenProjectIdsRaw.split(separator: ",").map(String.init))
  }

  private var removedProjectIds: Set<String> {
    Set(removedProjectIdsRaw.split(separator: ",").map(String.init))
  }

  private var availableProjects: [ForgeProject] {
    projects.filter { !removedProjectIds.contains($0.repoId) }
  }

  private var hiddenCount: Int {
    availableProjects.filter { hiddenProjectIds.contains($0.repoId) }.count
  }

  private var filteredProjects: [ForgeProject] {
    let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    let base = availableProjects.filter { proj in
      if !q.isEmpty { return true }
      return showHiddenProjects || !hiddenProjectIds.contains(proj.repoId)
    }
    guard !q.isEmpty else { return base }
    return base.filter { metadataStore.matchesQuery($0, query: q) }
  }

  private var workspaceGroups: [ForgeWorkspaceGroup] {
    metadataStore.groupedByParentFolder(filteredProjects)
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

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      HStack(spacing: 10) {
        Text(L10n.t("workspace.groups.sectionTitle"))
          .font(.system(size: 14, weight: .semibold))
          .foregroundStyle(theme.ink.primary.color)

        Text(L10n.t("workspace.groups.foldersAndProjectsCount", "\(workspaceGroups.count)", "\(filteredProjects.count)"))
          .font(.system(size: 12))
          .foregroundStyle(theme.ink.tertiary.color)

        Spacer()

        if hiddenCount > 0 && searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
          Button(showHiddenProjects ? L10n.t("workspace.groups.collapseHidden") : L10n.t("botProjectPicker.showHiddenCount", "\(hiddenCount)")) {
            showHiddenProjects.toggle()
          }
          .buttonStyle(.forgeGhost)
        }
      }

      if workspaceGroups.isEmpty {
        Text(availableProjects.isEmpty ? L10n.t("workspace.groups.noRegisteredWorkspaces") : L10n.t("workspace.groups.noMatchingProjects"))
          .font(.system(size: 13))
          .foregroundStyle(theme.ink.tertiary.color)
          .padding(.vertical, 8)
      } else {
        ForEach(workspaceGroups) { group in
          let isGroupExpanded = !collapsedWorkspaceGroupIds.contains(group.id)
          VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
              Button {
                withAnimation(reduceMotion ? nil : .easeOut(duration: 0.14)) {
                  if isGroupExpanded {
                    collapsedWorkspaceGroupIds.insert(group.id)
                  } else {
                    collapsedWorkspaceGroupIds.remove(group.id)
                  }
                }
              } label: {
                HStack(spacing: 7) {
                  ForgeIcon(isGroupExpanded ? .chevronDown : .chevronRight, size: 10)
                    .foregroundStyle(theme.ink.tertiary.color)
                  ForgeIcon(.folder, size: 13)
                    .foregroundStyle(theme.ink.secondary.color)
                  Text(group.title)
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(theme.ink.primary.color)
                  Text(group.subtitle)
                    .font(.system(size: 11.5))
                    .foregroundStyle(theme.ink.tertiary.color)
                    .lineLimit(1)
                    .truncationMode(.middle)
                  Text("\(group.projects.count)")
                    .font(.system(size: 11, weight: .medium).monospacedDigit())
                    .foregroundStyle(theme.ink.tertiary.color)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 1)
                    .background(theme.surfaces.controlSecondary.color.opacity(0.65), in: Capsule())
                }
                .contentShape(Rectangle())
              }
              .buttonStyle(.plain)

              Spacer()

              if !group.parentPath.isEmpty {
                ForgeFlatIconButton(systemName: "doc.on.doc", helpText: L10n.t("workspace.groups.copyParentPath")) {
                  ForgeProjectMetadataStore.copyPath(group.parentPath)
                }
                ForgeFlatIconButton(
                  systemName: "arrow.up.forward.square", helpText: L10n.t("workspace.groups.openFolderInFinder")
                ) {
                  ForgeProjectMetadataStore.revealInFinder(group.parentPath)
                }
              }
            }

            if isGroupExpanded {
              LazyVGrid(
                columns: [GridItem(.adaptive(minimum: 340, maximum: 520), spacing: 18)],
                spacing: 4
              ) {
                ForEach(group.projects) { proj in
                  let isHidden = hiddenProjectIds.contains(proj.repoId)
                  let isCurrent = activeProjectId == proj.repoId
                  ForgeOpenGridItem(
                    title: metadataStore.effectiveName(for: proj),
                    subtitle: proj.abbreviatedPath.isEmpty
                      ? proj.defaultBranch : proj.abbreviatedPath,
                    symbol: isCurrent ? "folder.fill" : "folder",
                    tone: isCurrent ? .accent : .neutral,
                    badge: isCurrent
                      ? (L10n.t("projectWorkspace.currentWorkspace"), .accent)
                      : (!proj.isGitRepository
                        ? (L10n.t("botProjectPicker.directory"), .neutral)
                        : (isHidden ? (L10n.t("workspace.groups.hidden"), .neutral) : nil))
                  ) {
                    HStack(spacing: 4) {
                      ForgeFlatIconButton(systemName: "ellipsis", helpText: L10n.t("common.moreActions")) {
                        activeActionProjectId = proj.repoId
                      }
                      .popover(
                        isPresented: Binding(
                          get: { activeActionProjectId == proj.repoId },
                          set: { if !$0 { activeActionProjectId = nil } }
                        ),
                        arrowEdge: .bottom
                      ) {
                        ForgeProjectActionPopover(
                          project: proj,
                          isHidden: isHidden,
                          onToggleHidden: { toggleHiddenProject(proj.repoId) },
                          onRemove: { removeProjectFromList(proj) },
                          onDismiss: { activeActionProjectId = nil }
                        )
                      }

                      if let root = proj.localRoot, !root.isEmpty {
                        ForgeFlatIconButton(
                          systemName: "arrow.up.forward.square", helpText: L10n.t("workspace.groups.openInFinder")
                        ) {
                          ForgeProjectMetadataStore.revealInFinder(root)
                        }
                      }
                      ForgeFlatIconButton(
                        systemName: "arrow.up.right",
                        helpText: L10n.t("projectWorkspace.collaborateInChat")
                      ) {
                        onOpenProject(proj.repoId)
                      }
                    }
                  }
                  .opacity(isHidden ? 0.62 : 1.0)
                  .onTapGesture {
                    onOpenProject(proj.repoId)
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}
