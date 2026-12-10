import AppKit
import SwiftUI

/// Open-canvas Workspace view: active delivery targets + registered repositories, zero card walls.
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
        || ($0.remoteUrl?.localizedCaseInsensitiveContains(q) ?? false)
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
            subtitle: "按真实需求与执行证据投影状态计数，不伪造进度百分比；点击可查看活动或进入对话推进。"
          ) {
            if projectItems.isEmpty {
              ForgeInlineEmptyNotice("当前工作区暂无活跃需求。")
            } else {
              let runningCount = projectItems.filter(\.actuallyRunning).count
              let decisionCount = projectItems.filter { $0.status == .waitingDecision }.count
              let blockedCount = projectItems.filter {
                $0.status == .blocked || $0.status == .failed
              }.count
              let idleCount = projectItems.filter { $0.status == .idleRequirement }.count
              let deliveredCount = projectItems.filter { $0.status == .delivered }.count
              HStack(spacing: 6) {
                if runningCount > 0 {
                  ForgeMetaBadge(text: "推进中 \(runningCount)", tone: .accent, showDot: true)
                }
                if decisionCount > 0 {
                  ForgeMetaBadge(text: "待确认 \(decisionCount)", tone: .caution, showDot: true)
                }
                if blockedCount > 0 {
                  ForgeMetaBadge(text: "阻塞/失败 \(blockedCount)", tone: .critical, showDot: true)
                }
                if idleCount > 0 {
                  ForgeMetaBadge(text: "待推进 \(idleCount)", tone: .neutral)
                }
                if deliveredCount > 0 {
                  ForgeMetaBadge(text: "已交付 \(deliveredCount)", tone: .positive)
                }
                Spacer()
              }

              ForgeListContainer {
                ForEach(Array(projectItems.enumerated()), id: \.element.id) { idx, item in
                  ForgeListRow(showDivider: idx < projectItems.count - 1) {
                    HStack(spacing: 10) {
                      ForgeStatusDot(status: item.status)
                      VStack(alignment: .leading, spacing: 2) {
                        Text(item.title)
                          .font(.system(size: 12.5, weight: .medium))
                          .foregroundStyle(theme.ink.primary.color)
                        Text(item.blocker ?? item.stageSummary)
                          .font(.system(size: 11.5))
                          .foregroundStyle(
                            item.blocker != nil
                              ? theme.semantic.decision.color : theme.ink.secondary.color
                          )
                          .lineLimit(1)
                      }
                      Spacer()
                      ForgeStatusPill(status: item.status)
                      Button("查看活动") {
                        NotificationCenter.default.post(
                          name: .forgeOpenActivityItem, object: item.id)
                      }
                      .buttonStyle(.forgeGhost)
                      Button("在对话中推进") {
                        onContinueInBot("继续推进工作区任务：\(item.title) (\(item.taskRef))")
                      }
                      .buttonStyle(.forgeGhost)
                    }
                  }
                }
              }
            }
          }

          ForgeOpenSection("已注册仓库", subtitle: "由 Forge 自动发现或手动登记的本地代码工作区。", showTopDivider: true) {
            ForgeSearchField(placeholder: "筛选仓库名称或本地路径…", text: $searchQuery)
              .frame(maxWidth: 340)

            if filteredProjects.isEmpty {
              ForgeInlineEmptyNotice("未找到匹配的本地仓库。")
            } else {
              ForgeListContainer {
                ForEach(Array(filteredProjects.enumerated()), id: \.element.id) { idx, proj in
                  let active = proj.repoId == model.repoId
                  ForgeListRow(
                    showDivider: idx < filteredProjects.count - 1, selected: active,
                    verticalPadding: 10
                  ) {
                    HStack(spacing: 10) {
                      Image(systemName: active ? "folder.fill" : "folder")
                        .font(.system(size: 12.5))
                        .foregroundStyle(
                          active ? theme.semantic.accent.color : theme.ink.secondary.color)
                      VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 6) {
                          Text(proj.displayName)
                            .font(.system(size: 12.5, weight: active ? .semibold : .medium))
                            .foregroundStyle(theme.ink.primary.color)
                          if let branch = proj.defaultBranch, !branch.isEmpty {
                            ForgeMetaBadge(text: branch, tone: .neutral)
                          }
                          if active {
                            ForgeMetaBadge(text: "当前", tone: .accent)
                          }
                        }
                        if let root = proj.localRoot, !root.isEmpty {
                          Text(root)
                            .font(.system(size: 10.5, design: .monospaced))
                            .foregroundStyle(theme.ink.tertiary.color)
                            .lineLimit(1)
                            .truncationMode(.middle)
                        }
                      }
                      Spacer()
                      if let root = proj.localRoot, !root.isEmpty {
                        Button("Finder") {
                          NSWorkspace.shared.activateFileViewerSelecting([
                            URL(fileURLWithPath: root)
                          ])
                        }
                        .buttonStyle(.forgeGhost)
                      }
                      Button("在此对话") {
                        model.openProject(proj.repoId)
                        onContinueInBot("")
                      }
                      .buttonStyle(.forgeGhost)
                      if !active {
                        Button("设为当前") {
                          model.openProject(proj.repoId)
                        }
                        .buttonStyle(.forgeSecondary)
                      }
                    }
                  }
                }
              }
            }
          }
        }
        .frame(maxWidth: 920, alignment: .leading)
        .padding(theme.metrics.canvasPadding)
      }
    }
  }
}
