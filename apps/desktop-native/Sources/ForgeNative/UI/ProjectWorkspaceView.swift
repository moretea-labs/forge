import AppKit
import SwiftUI

/// Open-canvas Workspace & Project Directory manager:
/// focuses on local project registration, active workspace summary, and quick entry into Requirements or Bot.
struct ProjectWorkspaceView: View {
  @ObservedObject private var projectCatalogStore: ProjectCatalogStore
  let projects: [ForgeProject]
  let activeProject: ForgeProject?
  let activeProjectDisplayName: String?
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
    self._sidebarCollapsed = sidebarCollapsed
    self.onRefresh = onRefresh
    self.onOpenProject = onOpenProject
    self.onRemoveProject = onRemoveProject
    self.onAddLocalProject = onAddLocalProject
    self.onContinueInBot = onContinueInBot
  }

  @State private var searchQuery = ""
  @State private var debouncedSearchQuery = ""
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    ForgePageShell(
      title: "工作区",
      metaBadge: (.neutral, "\(projects.count)"),
      showHeaderDivider: true,
      leadingExtra: {},
      trailing: {
        HStack(spacing: 8) {
          if projects.count > 2 {
            ForgeSearchField(placeholder: "搜索工作区、项目或标签", text: $searchQuery)
              .frame(width: 190)
          }
          Button("查看任务") {
            ForgeWindowRouter.shared.navigate(to: .requirements)
          }
          .buttonStyle(.forgeGhost)
          Button("添加工作区", action: onAddLocalProject)
            .buttonStyle(.forgePrimary(size: .sm))
          ForgeFlatIconButton(
            systemName: "arrow.clockwise",
            helpText: "刷新工作区",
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
                HStack(spacing: 12) {
                  ForgeIcon(.folder, size: 16)
                    .foregroundStyle(theme.semantic.accent.color)
                  VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                      Text(activeProjectDisplayName ?? activeProject.displayName)
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(theme.ink.primary.color)
                      ForgeMetaBadge(text: "当前工作区", tone: .neutral)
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
                  Button("在对话中协作") {
                    onContinueInBot("")
                  }
                  .buttonStyle(.forgeSecondary)
                }
              }
            }

            WorkspaceGroupsSection(
              projects: projects,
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
