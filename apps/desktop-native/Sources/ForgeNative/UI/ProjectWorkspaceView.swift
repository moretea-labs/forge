import AppKit
import SwiftUI

/// Open-canvas Workspace & Project Directory manager:
/// focuses on local project registration, active workspace summary, and quick entry into Requirements or Bot.
struct ProjectWorkspaceView: View {
  @ObservedObject private var projectCatalogStore: ProjectCatalogStore
  let projects: [ForgeProject]
  let activeProject: ForgeProject?
  let activeProjectDisplayName: String?
  let clientMode: ForgeClientMode
  @Binding var sidebarCollapsed: Bool
  let onRefresh: () async -> Void
  let onOpenProject: (String) -> Void
  let onRemoveProject: (String) -> Void
  let onAddLocalProject: () -> Void
  let onContinueInBot: (String) -> Void

  init(
    projectCatalogStore: ProjectCatalogStore,
    projects: [ForgeProject],
    activeProject: ForgeProject?,
    activeProjectDisplayName: String?,
    clientMode: ForgeClientMode = .bot,
    sidebarCollapsed: Binding<Bool>,
    onRefresh: @escaping () async -> Void,
    onOpenProject: @escaping (String) -> Void,
    onRemoveProject: @escaping (String) -> Void,
    onAddLocalProject: @escaping () -> Void,
    onContinueInBot: @escaping (String) -> Void
  ) {
    self._projectCatalogStore = ObservedObject(wrappedValue: projectCatalogStore)
    self.projects = projects
    self.activeProject = activeProject
    self.activeProjectDisplayName = activeProjectDisplayName
    self.clientMode = clientMode
    self._sidebarCollapsed = sidebarCollapsed
    self.onRefresh = onRefresh
    self.onOpenProject = onOpenProject
    self.onRemoveProject = onRemoveProject
    self.onAddLocalProject = onAddLocalProject
    self.onContinueInBot = onContinueInBot
  }

  @State private var searchQuery = ""
  @State private var debouncedSearchQuery = ""
  @AppStorage("forge.v4.removedProjectIds") private var removedProjectIdsRaw = ""
  @Environment(\.forgeTheme) private var theme

  private var visibleProjectCount: Int {
    let removed = Set(removedProjectIdsRaw.split(separator: ",").map(String.init))
    return projects.filter { !removed.contains($0.repoId) }.count
  }

  var body: some View {
    ForgePageShell(
      title: L10n.t("nav.project"),
      metaBadge: (.neutral, "\(visibleProjectCount)"),
      showHeaderDivider: true,
      leadingExtra: {},
      trailing: {
        HStack(spacing: 8) {
          if projects.count > 2 {
            ForgeSearchField(placeholder: L10n.t("projectWorkspace.searchPlaceholder"), text: $searchQuery)
              .frame(minWidth: 110, idealWidth: 160, maxWidth: 190)
          }
          Button(L10n.t("agentActivityStrip.viewTasks")) {
            ForgeWindowRouter.shared.navigate(to: .requirements)
          }
          .buttonStyle(.forgeGhost)
          .lineLimit(1)
          .fixedSize(horizontal: true, vertical: false)
          Button(L10n.t("botProjectPicker.addWorkspace"), action: onAddLocalProject)
            .buttonStyle(.forgePrimary(size: .sm))
            .lineLimit(1)
            .fixedSize(horizontal: true, vertical: false)
          ForgeFlatIconButton(
            systemName: "arrow.clockwise",
            helpText: L10n.t("nav.refreshWorkspace"),
            isLoading: projectCatalogStore.projectsLoading
          ) {
            Task { await onRefresh() }
          }
        }
      },
      content: {
        ForgeScrollView {
          VStack(alignment: .leading, spacing: 24) {

            if let activeProject {
              ForgeSpatialTile(
                recessed: true, cornerRadius: 16, horizontalPadding: 18, verticalPadding: 14
              ) {
                VStack(alignment: .leading, spacing: 12) {
                  HStack(spacing: 12) {
                    ForgeIcon(.folder, size: 16)
                      .foregroundStyle(theme.semantic.accent.color)
                    VStack(alignment: .leading, spacing: 3) {
                      HStack(spacing: 6) {
                        Text(activeProjectDisplayName ?? activeProject.displayName)
                          .font(.system(size: 14, weight: .semibold))
                          .foregroundStyle(theme.ink.primary.color)
                          .lineLimit(1)
                          .truncationMode(.tail)
                        ForgeMetaBadge(text: L10n.t("projectWorkspace.currentWorkspace"), tone: .neutral)
                          .fixedSize()
                      }
                      if !activeProject.abbreviatedPath.isEmpty {
                        Text(activeProject.abbreviatedPath)
                          .font(.system(size: 11.5, design: .monospaced))
                          .foregroundStyle(theme.ink.tertiary.color)
                          .lineLimit(1)
                          .truncationMode(.middle)
                      }
                    }
                    Spacer(minLength: 8)
                    Button(L10n.t("projectWorkspace.collaborateInChat")) {
                      onContinueInBot("")
                    }
                    .buttonStyle(.forgeSecondary)
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
                  }

                  if clientMode == .agent,
                    activeProject.isGitRepository,
                    let checkoutId = activeProject.checkoutId,
                    !checkoutId.isEmpty
                  {
                    Rectangle()
                      .fill(theme.strokes.hairline.color)
                      .frame(height: 0.5)
                    ProjectCheckoutPolicyStrip(
                      repoId: activeProject.repoId,
                      checkoutId: checkoutId
                    )
                  }
                }
              }
            }

            WorkspaceGroupsSection(
              projects: projects,
              activeProjectId: activeProject?.repoId,
              searchQuery: projects.count > 2 ? debouncedSearchQuery : "",
              onOpenProject: onOpenProject,
              onRemoveProject: onRemoveProject
            )
          }
          .frame(maxWidth: 960, alignment: .leading)
          .padding(.horizontal, 36)
          .padding(.vertical, 18)
          .frame(maxWidth: .infinity, alignment: .center)
        }
        .onChange(of: projects.count) { newCount in
          if newCount <= 2 && (!searchQuery.isEmpty || !debouncedSearchQuery.isEmpty) {
            searchQuery = ""
            debouncedSearchQuery = ""
          }
        }
        .task(id: searchQuery) {
          guard projects.count > 2 else {
            debouncedSearchQuery = ""
            return
          }
          let trimmed = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
          if trimmed.isEmpty {
            debouncedSearchQuery = ""
            return
          }
          try? await Task.sleep(for: .milliseconds(100))
          guard !Task.isCancelled else { return }
          debouncedSearchQuery = trimmed
        }
      }
    )
  }
}
