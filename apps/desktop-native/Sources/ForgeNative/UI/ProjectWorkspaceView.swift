import AppKit
import SwiftUI

/// Open-canvas Workspace & Project Directory manager:
/// focuses on local project registration, active workspace summary, and quick entry into Requirements or Bot.
struct ProjectWorkspaceView: View {
  @ObservedObject var model: NativeWorkspace
  @ObservedObject private var projectCatalogStore: ProjectCatalogStore
  @Binding var sidebarCollapsed: Bool
  let onAddLocalProject: () -> Void
  let onContinueInBot: (String) -> Void

  init(
    model: NativeWorkspace,
    sidebarCollapsed: Binding<Bool>,
    onAddLocalProject: @escaping () -> Void,
    onContinueInBot: @escaping (String) -> Void
  ) {
    self._model = ObservedObject(wrappedValue: model)
    self._projectCatalogStore = ObservedObject(wrappedValue: model.projectCatalogStore)
    self._sidebarCollapsed = sidebarCollapsed
    self.onAddLocalProject = onAddLocalProject
    self.onContinueInBot = onContinueInBot
  }

  @State private var searchQuery = ""
  @State private var debouncedSearchQuery = ""
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    ForgePageShell(
      title: "",
      showHeaderDivider: false,
      leadingExtra: {},
      trailing: {
        ForgeFlatIconButton(
          systemName: "arrow.clockwise",
          helpText: "刷新工作区",
          isLoading: model.projectsLoading
        ) {
          Task { await model.refresh() }
        }
      },
      content: {
        ForgeScrollView {
          VStack(alignment: .leading, spacing: 24) {
            HStack(spacing: 12) {
              Text("工作区")
                .font(.system(size: 22, weight: .semibold))
                .foregroundStyle(theme.ink.primary.color)
                .lineLimit(1)

              Text("\(model.projects.count)")
                .font(.system(size: 12, design: .monospaced))
                .foregroundStyle(theme.ink.tertiary.color)

              Spacer()

              if model.projects.count > 2 {
                ForgeSearchField(placeholder: "搜索工作区、项目或标签", text: $searchQuery)
                  .frame(width: 210)
              }

              Button("查看任务") {
                ForgeWindowRouter.shared.navigate(to: .requirements)
              }
              .buttonStyle(.forgeGhost)

              Button("添加工作区", action: onAddLocalProject)
                .buttonStyle(.forgePrimary)
            }

            if let activeProject = model.project {
              ForgeSpatialTile(
                recessed: true, cornerRadius: 16, horizontalPadding: 18, verticalPadding: 14
              ) {
                HStack(spacing: 12) {
                  ForgeIcon(.folder, size: 16)
                    .foregroundStyle(theme.semantic.accent.color)
                  VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                      Text(model.semanticProject?.displayName ?? activeProject.displayName)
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
              projects: model.projects,
              searchQuery: debouncedSearchQuery,
              onOpenProject: { repoId in model.openProject(repoId) },
              onRemoveProject: { repoId in model.removeProjectFromList(repoId) }
            )
          }
          .frame(maxWidth: 960, alignment: .leading)
          .padding(.horizontal, 36)
          .padding(.vertical, 18)
          .frame(maxWidth: .infinity, alignment: .center)
        }
        .task(id: searchQuery) {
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
