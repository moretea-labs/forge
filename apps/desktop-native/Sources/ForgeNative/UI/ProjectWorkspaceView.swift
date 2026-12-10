import SwiftUI

/// Open-canvas Project view: active delivery targets + registered repositories, zero card walls.
struct ProjectWorkspaceView: View {
  @ObservedObject var model: NativeWorkspace
  @Binding var sidebarCollapsed: Bool
  let onAddLocalProject: () -> Void
  let onContinueInBot: (String) -> Void
  @State private var searchQuery = ""
  @Environment(\.forgeTheme) private var theme

  private var projectItems: [DetaillessActivityItem] {
    DetaillessActivityProjectionEngine.build(
      records: model.records,
      autopilotStatuses: model.planningAutopilotStatuses,
      projectName: model.semanticProject?.displayName ?? model.project?.displayName
    )
  }

  private var filteredProjects: [ForgeProject] {
    let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !q.isEmpty else { return model.projects }
    return model.projects.filter {
      $0.displayName.localizedCaseInsensitiveContains(q)
        || ($0.localRoot?.localizedCaseInsensitiveContains(q) ?? false)
    }
  }

  var body: some View {
    ForgePageShell(
      title: model.semanticProject?.displayName ?? model.project?.displayName ?? "工作区",
      metaBadge: (.neutral, "\(model.projects.count) 个仓库"),
      leadingExtra: {
        if sidebarCollapsed {
          ForgeFlatIconButton(systemName: "sidebar.left", helpText: "展开侧栏 (⌘\\)") {
            sidebarCollapsed = false
          }
        }
      },
      trailing: {
        HStack(spacing: 8) {
          ForgeFlatIconButton(
            systemName: "arrow.clockwise",
            helpText: "刷新工作区",
            isLoading: model.projectsLoading
          ) {
            Task { await model.refresh() }
          }
          Button("添加本地工作区", action: onAddLocalProject)
            .buttonStyle(.forgeSecondary)
        }
      }
    ) {
      ScrollView {
        VStack(alignment: .leading, spacing: 22) {
          ForgeOpenSection(
            "当前交付目标",
            subtitle: "按需求与执行状态投影，点击可直接进入对话推进。"
          ) {
            if projectItems.isEmpty {
              ForgeInlineEmptyNotice("当前工作区暂无活跃需求。")
            } else {
              ForgeListContainer {
                ForEach(Array(projectItems.enumerated()), id: \.element.id) { idx, item in
                  ForgeListRow(showDivider: idx < projectItems.count - 1) {
                    HStack(spacing: 10) {
                      ForgeStatusDot(status: item.status)
                      VStack(alignment: .leading, spacing: 2) {
                        Text(item.title)
                          .font(.system(size: 12.5, weight: .medium))
                          .foregroundStyle(theme.ink.primary.color)
                        Text(item.stageSummary)
                          .font(.system(size: 11.5))
                          .foregroundStyle(theme.ink.secondary.color)
                          .lineLimit(1)
                      }
                      Spacer()
                      ForgeStatusPill(status: item.status)
                      Button("在对话中推进") {
                        onContinueInBot("继续推进项目任务：\(item.title)")
                      }
                      .buttonStyle(.forgeGhost)
                    }
                  }
                }
              }
            }
          }

          ForgeOpenSection("已注册仓库", showTopDivider: true) {
            ForgeSearchField(placeholder: "筛选仓库…", text: $searchQuery)
              .frame(maxWidth: 320)

            if filteredProjects.isEmpty {
              ForgeInlineEmptyNotice("未找到匹配的本地仓库。")
            } else {
              ForgeListContainer {
                ForEach(Array(filteredProjects.enumerated()), id: \.element.id) { idx, proj in
                  let active = proj.repoId == model.repoId
                  ForgeListRow(showDivider: idx < filteredProjects.count - 1, selected: active) {
                    HStack(spacing: 10) {
                      Image(systemName: active ? "folder.fill" : "folder")
                        .font(.system(size: 12))
                        .foregroundStyle(active ? theme.semantic.accent.color : theme.ink.secondary.color)
                      VStack(alignment: .leading, spacing: 2) {
                        Text(proj.displayName)
                          .font(.system(size: 12.5, weight: active ? .semibold : .regular))
                          .foregroundStyle(theme.ink.primary.color)
                        if let branch = proj.defaultBranch {
                          Text(branch)
                            .font(.system(size: 11, design: .monospaced))
                            .foregroundStyle(theme.ink.tertiary.color)
                        }
                      }
                      Spacer()
                      if active {
                        ForgeMetaBadge(text: "当前", tone: .accent)
                      } else {
                        Button("切换") {
                          model.openProject(proj.repoId)
                        }
                        .buttonStyle(.forgeGhost)
                      }
                    }
                  }
                }
              }
            }
          }
        }
        .padding(theme.metrics.canvasPadding)
      }
    }
  }
}
