import SwiftUI

enum ForgeProjectHubTab: String, CaseIterable, Identifiable {
  case overview = "项目概览"
  case board = "需求看板"
  var id: String { rawValue }
}

/// Unified Scheme 1 Precision Graphite Project Hub:
/// Combines project overview, Requirement/Plan progress, and Zen workspace board
/// inside one consistent Canvas-on-Glass surface.
struct ForgeUnifiedProjectHubView<BoardContent: View>: View {
  @ObservedObject var model: NativeWorkspace
  let onAddLocalProject: () -> Void
  let onOpenInBot: (String?) -> Void
  @ViewBuilder let boardContent: BoardContent

  @State private var selectedTab: ForgeProjectHubTab = .overview
  @Environment(\.forgeTheme) private var theme

  private var projectItems: [DetaillessActivityItem] {
    DetaillessActivityProjectionEngine.build(
      records: model.records,
      autopilotStatuses: model.planningAutopilotStatuses,
      projectName: model.semanticProject?.displayName ?? model.project?.displayName
    )
  }

  private var runningCount: Int { projectItems.filter(\.actuallyRunning).count }
  private var activeReqCount: Int { projectItems.filter(\.requirementActive).count }

  var body: some View {
    ForgeUnifiedPageChrome(
      breadcrumb: "Workspace / Project",
      title: model.semanticProject?.displayName ?? model.project?.displayName ?? "Projects",
      statusPill: runningCount > 0
        ? (.running, "\(runningCount) 项运行中")
        : (activeReqCount > 0 ? (.idleRequirement, "\(activeReqCount) 项活跃需求") : nil)
    ) {
      HStack(spacing: 8) {
        Picker("视图", selection: $selectedTab) {
          ForEach(ForgeProjectHubTab.allCases) { tab in
            Text(tab.rawValue).tag(tab)
          }
        }
        .pickerStyle(.segmented)
        .labelsHidden()
        .frame(width: 180)

        Button("添加本地项目") {
          onAddLocalProject()
        }
        .buttonStyle(.forgeText)
      }
    } content: {
      switch selectedTab {
      case .overview:
        overviewBody
      case .board:
        boardContent
      }
    }
    .accessibilityIdentifier("forge.unified.project.hub")
  }

  private var overviewBody: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: theme.metrics.sectionGap) {
        if model.projects.isEmpty && model.semanticProjects.isEmpty {
          ForgeSurfaceCard {
            VStack(alignment: .leading, spacing: 8) {
              Text("尚未关联本地项目")
                .font(.system(size: 13.5, weight: .semibold))
                .foregroundStyle(theme.ink.primary.color)
              Text("添加 Git 仓库后，Forge 可在同一权威数据源上跟踪需求、Plan、代码改动与后台自主执行。")
                .font(.system(size: 12))
                .foregroundStyle(theme.ink.secondary.color)
              HStack(spacing: 10) {
                Button("添加本地项目") { onAddLocalProject() }
                  .buttonStyle(.borderedProminent)
                  .controlSize(.small)
                Button("直接在 Bot 中委派") { onOpenInBot(nil) }
                  .buttonStyle(.forgeText)
              }
            }
          }
        } else {
          // Unified summary strip
          HStack(spacing: 10) {
            projectMetric(title: "活跃需求", value: "\(activeReqCount)", status: .idleRequirement)
            projectMetric(title: "正在执行", value: "\(runningCount)", status: .running)
            projectMetric(
              title: "关联仓库",
              value: "\(model.projects.count)",
              status: .delivered
            )
          }

          // Project directory cards
          ForgeSurfaceCard {
            HStack {
              Text("工作区项目")
                .font(.system(size: 12.5, weight: .semibold))
                .foregroundStyle(theme.ink.primary.color)
              Spacer()
              Text("\(model.projects.count) 个仓库")
                .font(.system(size: 11).monospacedDigit())
                .foregroundStyle(theme.ink.tertiary.color)
            }
            ForEach(model.projects) { project in
              let isSelected = model.repoId == project.repoId
              Button {
                model.selectProject(project.repoId)
              } label: {
                HStack(spacing: 10) {
                  ForgeStatusDot(status: isSelected ? .running : .idleRequirement, size: 7)
                  VStack(alignment: .leading, spacing: 2) {
                    Text(project.label)
                      .font(.system(size: 12.5, weight: isSelected ? .semibold : .medium))
                      .foregroundStyle(theme.ink.primary.color)
                    if let root = project.localRoot {
                      Text(root)
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundStyle(theme.ink.tertiary.color)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    }
                  }
                  Spacer(minLength: 8)
                  if isSelected {
                    ForgeStatusPill(status: .delivered, detail: "当前上下文")
                  }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .background(
                  isSelected ? theme.surfaces.cardElevated.color : .clear,
                  in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
                )
                .contentShape(Rectangle())
              }
              .buttonStyle(.plain)
            }
          }

          // Active requirements preview (L0/L1 default)
          if !projectItems.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
              HStack {
                Text("项目任务与需求（L0 / L1）")
                  .font(.system(size: 12, weight: .semibold))
                  .foregroundStyle(theme.ink.secondary.color)
                Spacer()
                Button("进入完整看板") { selectedTab = .board }
                  .buttonStyle(.forgeText)
              }
              ForEach(projectItems.prefix(8)) { item in
                ForgeSurfaceCard(padding: 13) {
                  HStack(alignment: .top, spacing: 10) {
                    VStack(alignment: .leading, spacing: 4) {
                      HStack(spacing: 8) {
                        Text(item.title)
                          .font(.system(size: 12.5, weight: .semibold))
                          .foregroundStyle(theme.ink.primary.color)
                        ForgeStatusPill(status: item.status)
                      }
                      Text(item.stageSummary)
                        .font(.system(size: 11.5))
                        .foregroundStyle(theme.ink.secondary.color)
                        .lineLimit(2)
                    }
                    Spacer(minLength: 8)
                    Button("在 Bot 中继续") { onOpenInBot(item.title) }
                      .buttonStyle(.forgeText)
                  }
                }
              }
            }
          }
        }
      }
      .padding(theme.metrics.canvasPadding)
      .frame(maxWidth: 920, alignment: .leading)
      .frame(maxWidth: .infinity, alignment: .center)
    }
  }

  private func projectMetric(title: String, value: String, status: ForgeTaskStatus) -> some View {
    ForgeSurfaceCard(padding: 12) {
      HStack(spacing: 6) {
        ForgeStatusDot(status: status, size: 7)
        Text(title)
          .font(.system(size: 11, weight: .medium))
          .foregroundStyle(theme.ink.secondary.color)
      }
      Text(value)
        .font(.system(size: 18, weight: .semibold).monospacedDigit())
        .foregroundStyle(theme.ink.primary.color)
    }
  }
}
