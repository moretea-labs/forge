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
          Button(L10n.t("botProjectPicker.addWorkspace"), action: onAddLocalProject)
            .buttonStyle(.forgePrimary(size: .sm))
            .lineLimit(1)
            .fixedSize(horizontal: true, vertical: false)
          ForgeFlatIconButton(
            systemName: "arrow.clockwise",
            helpText: L10n.t("nav.refreshWorkspace"),
            isLoading: projectCatalogStore.projectsLoading
          ) {
            triggerRefresh()
          }
        }
      },
      content: {
        ForgeScrollView {
          VStack(alignment: .leading, spacing: 24) {

            if clientMode == .agent,
              let activeProject,
              activeProject.isGitRepository,
              let checkoutId = activeProject.checkoutId,
              !checkoutId.isEmpty
            {
              ForgeSpatialTile(
                recessed: true, cornerRadius: 16, horizontalPadding: 18, verticalPadding: 14
              ) {
                VStack(alignment: .leading, spacing: 10) {
                  HStack(spacing: 8) {
                    ForgeIcon(.folder, size: 15)
                      .foregroundStyle(theme.semantic.accent.color)
                    Text(activeProjectDisplayName ?? activeProject.displayName)
                      .font(.system(size: 13.5, weight: .semibold))
                      .foregroundStyle(theme.ink.primary.color)
                      .lineLimit(1)
                    ForgeMetaBadge(text: L10n.t("projectWorkspace.currentWorkspace"), tone: .neutral)
                      .fixedSize()
                    Spacer(minLength: 8)
                  }
                  ProjectCheckoutPolicyStrip(
                    repoId: activeProject.repoId,
                    checkoutId: checkoutId
                  )
                }
              }
            }

            WorkspaceGroupsSection(
              projects: projects,
              activeProjectId: clientMode == .agent ? activeProject?.repoId : nil,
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

  private func triggerRefresh() {
    Task { await onRefresh() }
  }
}
