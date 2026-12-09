import AppKit
import SwiftUI

enum ForgeProjectHubTab: String, CaseIterable, Identifiable {
  case overview = "项目概览"
  case board = "需求看板"
  var id: String { rawValue }
}

/// Unified Scheme 1 Project Hub:
/// Focused spotlight on the active workspace project, compact interactive KPI strip,
/// active L0/L1 requirements, and a refined searchable repository directory.
struct ForgeUnifiedProjectHubView<BoardContent: View>: View {
  @ObservedObject var model: NativeWorkspace
  let onAddLocalProject: () -> Void
  let onOpenInBot: (String?) -> Void
  @ViewBuilder let boardContent: BoardContent

  @State private var selectedTab: ForgeProjectHubTab = .overview
  @State private var projectSearchQuery = ""
  @State private var copiedRepoId: String? = nil
  @State private var hoveredRepoId: String? = nil
  @Environment(\.forgeTheme) private var theme

  private var projectItems: [DetaillessActivityItem] {
    DetaillessActivityProjectionEngine.build(
      records: model.records,
      autopilotStatuses: model.planningAutopilotStatuses,
      projectName: model.semanticProject?.displayName ?? model.project?.displayName
    )
  }

  private var filteredProjects: [ForgeProject] {
    let trimmed = projectSearchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return model.projects }
    return model.projects.filter { project in
      project.label.localizedCaseInsensitiveContains(trimmed)
        || project.displayName.localizedCaseInsensitiveContains(trimmed)
        || (project.localRoot?.localizedCaseInsensitiveContains(trimmed) ?? false)
    }
  }

  private var runningCount: Int { projectItems.filter(\.actuallyRunning).count }
  private var activeReqCount: Int { projectItems.filter(\.requirementActive).count }
  private var currentProjectThreads: [ChatThread] {
    guard let repoId = model.repoId else { return [] }
    return model.threads.filter { $0.repoId == repoId }.sorted { $0.updatedAt > $1.updatedAt }
  }

  private var reloadKey: String {
    "\(model.selectedProjectId ?? "")|\(model.repoId ?? "")|\(selectedTab.rawValue)"
  }

  var body: some View {
    ForgeUnifiedPageChrome(
      breadcrumb: "Workspace / Project",
      title: model.semanticProject?.displayName ?? model.project?.displayName ?? "Projects",
      statusPill: runningCount > 0
        ? (.running, "\(runningCount) 项运行中")
        : (activeReqCount > 0 ? (.idleRequirement, "\(activeReqCount) 项活跃需求") : nil)
    ) {
      HStack(spacing: 8) {
        ForgeSegmentedControl(
          options: ForgeProjectHubTab.allCases,
          selection: $selectedTab,
          title: { $0.rawValue }
        )

        Button {
          Task { await reloadProjectContext() }
        } label: {
          if model.projectsLoading {
            ProgressView()
              .controlSize(.small)
              .frame(width: 28, height: 28)
              .forgeChromeSurface(cornerRadius: 7)
          } else {
            Image(systemName: "arrow.clockwise")
              .font(.system(size: 11.5, weight: .medium))
              .foregroundStyle(theme.ink.secondary.color)
              .frame(width: 28, height: 28)
              .forgeChromeSurface(cornerRadius: 7)
          }
        }
        .buttonStyle(.plain)
        .disabled(model.projectsLoading)
        .help("刷新项目列表与需求状态")
        .accessibilityLabel("刷新项目列表")

        Button("添加本地项目") {
          onAddLocalProject()
        }
        .buttonStyle(.forgeSecondary)
      }
    } content: {
      switch selectedTab {
      case .overview:
        overviewBody
      case .board:
        boardContent
      }
    }
    .task(id: reloadKey) {
      await reloadProjectContext()
    }
    .accessibilityIdentifier("forge.unified.project.hub")
  }

  private func reloadProjectContext() async {
    if model.selectedProjectId == nil, let repoId = model.repoId {
      let matches = model.semanticProjects.filter {
        $0.status == "active" && $0.repositoryIds.contains(repoId)
      }
      if matches.count == 1 {
        model.selectedProjectId = matches[0].projectId
      }
    }
    if model.page != .requirement {
      model.page = .requirement
    }
    if model.selectedProjectId != nil {
      await model.loadPage()
      await model.refreshPlanningAutopilotStatuses()
    }
  }

  private var overviewBody: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 14) {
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
                  .buttonStyle(.forgePrimary)
                  .controlSize(.small)
                Button("直接在 Bot 中委派") { onOpenInBot(nil) }
                  .buttonStyle(.forgeSecondary)
              }
            }
          }
        } else {
          // 1. Focused Active Project Spotlight Card
          if let active = model.project {
            activeProjectSpotlight(active)
          }

          // 2. Compact Interactive KPI Strip
          HStack(spacing: 10) {
            Button { selectedTab = .board } label: {
              projectMetric(
                icon: "checklist",
                title: "活跃需求",
                value: "\(activeReqCount)",
                status: .idleRequirement,
                interactive: true
              )
            }
            .buttonStyle(.plain)
            .help("点击进入需求看板")

            Button {
              NotificationCenter.default.post(
                name: .forgeOpenActivityMode,
                object: DetaillessActivityMode.live
              )
            } label: {
              projectMetric(
                icon: "bolt.horizontal.fill",
                title: "正在执行",
                value: "\(runningCount)",
                status: .running,
                interactive: true
              )
            }
            .buttonStyle(.plain)
            .help("点击查看实时活动")

            Button {
              NotificationCenter.default.post(
                name: .forgeNavigateDestination,
                object: DetaillessDestination.knowledge
              )
            } label: {
              projectMetric(
                icon: "books.vertical",
                title: "项目记忆",
                value: model.knowledgeResult.map { "\($0.items.count)" } ?? "查看",
                status: .delivered,
                interactive: true
              )
            }
            .buttonStyle(.plain)
            .help("点击查看当前项目的认知记忆")

            projectMetric(
              icon: "tray.full",
              title: "关联仓库",
              value: "\(model.projects.count)",
              status: .delivered,
              interactive: false
            )
          }

          // 3. Active requirements preview (L0/L1 default)
          if !projectItems.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
              HStack {
                Text("当前项目需求与进度")
                  .font(.system(size: 12, weight: .semibold))
                  .foregroundStyle(theme.ink.secondary.color)
                Spacer()
                Button("进入完整看板") { selectedTab = .board }
                  .buttonStyle(.forgeText)
              }
              ForEach(projectItems.prefix(6)) { item in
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
                      .buttonStyle(.forgeSecondary)
                  }
                }
              }
            }
          }

          // 4. Refined Repository Directory Card
          ForgeSurfaceCard(padding: 14) {
            HStack(spacing: 10) {
              HStack(spacing: 6) {
                Text("全部工作区仓库")
                  .font(.system(size: 12.5, weight: .semibold))
                  .foregroundStyle(theme.ink.primary.color)
                Text("\(filteredProjects.count)")
                  .font(.system(size: 10.5, weight: .medium).monospacedDigit())
                  .foregroundStyle(theme.ink.secondary.color)
                  .padding(.horizontal, 6)
                  .padding(.vertical, 1.5)
                  .background(theme.surfaces.canvasRecessed.color, in: Capsule())
              }
              Spacer()
              if model.projects.count > 3 {
                HStack(spacing: 6) {
                  Image(systemName: "magnifyingglass")
                    .font(.system(size: 10.5))
                    .foregroundStyle(theme.ink.tertiary.color)
                  TextField("筛选项目或路径…", text: $projectSearchQuery)
                    .textFieldStyle(.plain)
                    .font(.system(size: 11.5))
                    .frame(width: 175)
                  if !projectSearchQuery.isEmpty {
                    Button { projectSearchQuery = "" } label: {
                      Image(systemName: "xmark.circle.fill")
                        .font(.system(size: 10))
                        .foregroundStyle(theme.ink.tertiary.color)
                    }
                    .buttonStyle(.plain)
                  }
                }
                .padding(.horizontal, 8)
                .frame(height: 26)
                .background(
                  theme.surfaces.canvasRecessed.color.opacity(0.75),
                  in: RoundedRectangle(cornerRadius: 7, style: .continuous)
                )
                .overlay {
                  RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.6)
                }
              }
            }
            .padding(.bottom, 2)

            if filteredProjects.isEmpty {
              Text("没有匹配「\(projectSearchQuery)」的项目。")
                .font(.system(size: 11.5))
                .foregroundStyle(theme.ink.secondary.color)
                .padding(.vertical, 10)
            } else {
              VStack(spacing: 0) {
                ForEach(Array(filteredProjects.enumerated()), id: \.element.id) { index, project in
                  projectRow(project)
                  if index < filteredProjects.count - 1 {
                    Rectangle()
                      .fill(theme.strokes.hairline.color.opacity(0.65))
                      .frame(height: 0.5)
                      .padding(.leading, 40)
                  }
                }
              }
            }
          }
        }
      }
      .padding(theme.metrics.canvasPadding)
      .frame(maxWidth: 940, alignment: .leading)
      .frame(maxWidth: .infinity, alignment: .center)
    }
  }

  private func activeProjectSpotlight(_ active: ForgeProject) -> some View {
    ForgeSurfaceCard(padding: 15) {
      HStack(alignment: .center, spacing: 12) {
        ZStack {
          RoundedRectangle(cornerRadius: 10, style: .continuous)
            .fill(theme.semantic.accentSoft.color)
            .frame(width: 38, height: 38)
          Image(systemName: "folder.fill")
            .font(.system(size: 15, weight: .medium))
            .foregroundStyle(theme.semantic.accent.color)
        }

        VStack(alignment: .leading, spacing: 3) {
          HStack(spacing: 7) {
            Text(active.label)
              .font(.system(size: 14, weight: .semibold))
              .foregroundStyle(theme.ink.primary.color)
            if let branch = model.checkoutBranch ?? active.defaultBranch, !branch.isEmpty {
              HStack(spacing: 3) {
                Image(systemName: "arrow.triangle.branch")
                  .font(.system(size: 9, weight: .semibold))
                Text(branch)
                  .font(.system(size: 10, weight: .medium, design: .monospaced))
              }
              .foregroundStyle(theme.ink.secondary.color)
              .padding(.horizontal, 6.5)
              .padding(.vertical, 2)
              .background(theme.surfaces.canvasRecessed.color, in: Capsule())
            }
            if !currentProjectThreads.isEmpty {
              Text("\(currentProjectThreads.count) 个本地会话")
                .font(.system(size: 10.5))
                .foregroundStyle(theme.ink.tertiary.color)
            }
          }
          if let root = active.localRoot {
            Text(root)
              .font(.system(size: 11, design: .monospaced))
              .foregroundStyle(theme.ink.tertiary.color)
              .lineLimit(1)
              .truncationMode(.middle)
          }
        }

        Spacer(minLength: 8)

        HStack(spacing: 6) {
          if let root = active.localRoot, !root.isEmpty {
            Button {
              NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: root)])
            } label: {
              Image(systemName: "folder")
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(theme.ink.secondary.color)
                .frame(width: 28, height: 28)
                .forgeChromeSurface(cornerRadius: 7)
            }
            .buttonStyle(.plain)
            .help("在 Finder 中显示")

            Button {
              copyPath(root, repoId: active.repoId)
            } label: {
              Image(systemName: copiedRepoId == active.repoId ? "checkmark" : "doc.on.doc")
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(
                  copiedRepoId == active.repoId
                    ? theme.semantic.delivered.color
                    : theme.ink.secondary.color
                )
                .frame(width: 28, height: 28)
                .forgeChromeSurface(cornerRadius: 7)
            }
            .buttonStyle(.plain)
            .help(copiedRepoId == active.repoId ? "已复制路径" : "复制项目路径")
          }

          Button("在 Bot 中对话") {
            model.newThread(inProject: active.repoId)
            NotificationCenter.default.post(
              name: .forgeNavigateDestination,
              object: DetaillessDestination.bot
            )
          }
          .buttonStyle(.forgePrimary)
          .controlSize(.small)
          .disabled(model.busy || model.zenRefinementActive)
        }
      }
    }
  }

  private func projectRow(_ project: ForgeProject) -> some View {
    let isSelected = model.repoId == project.repoId
    let isHovered = hoveredRepoId == project.repoId
    let threadCount = model.threads.filter { $0.repoId == project.repoId }.count
    return HStack(spacing: 10) {
      Button {
        model.selectProject(project.repoId)
      } label: {
        HStack(spacing: 10) {
          ZStack {
            RoundedRectangle(cornerRadius: 7, style: .continuous)
              .fill(isSelected ? theme.semantic.accentSoft.color : theme.surfaces.canvasRecessed.color)
              .frame(width: 26, height: 26)
            Image(systemName: isSelected ? "folder.fill" : "folder")
              .font(.system(size: 11, weight: .medium))
              .foregroundStyle(isSelected ? theme.semantic.accent.color : theme.ink.secondary.color)
          }

          VStack(alignment: .leading, spacing: 1.5) {
            HStack(spacing: 6) {
              Text(project.label)
                .font(.system(size: 12.25, weight: isSelected ? .semibold : .medium))
                .foregroundStyle(theme.ink.primary.color)
                .lineLimit(1)
              if let branch = project.defaultBranch, !branch.isEmpty {
                Text(branch)
                  .font(.system(size: 9.5, design: .monospaced))
                  .foregroundStyle(theme.ink.tertiary.color)
                  .padding(.horizontal, 5)
                  .padding(.vertical, 1)
                  .background(theme.surfaces.canvasRecessed.color, in: Capsule())
              }
              if threadCount > 0 {
                Text("\(threadCount) 会话")
                  .font(.system(size: 9.5))
                  .foregroundStyle(theme.ink.tertiary.color)
              }
            }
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
            Text("当前")
              .font(.system(size: 10, weight: .semibold))
              .foregroundStyle(theme.semantic.accent.color)
              .padding(.horizontal, 7)
              .padding(.vertical, 2)
              .background(theme.semantic.accentSoft.color, in: Capsule())
          }
        }
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)

      HStack(spacing: 3) {
        if let root = project.localRoot, !root.isEmpty {
          Button {
            NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: root)])
          } label: {
            Image(systemName: "folder")
              .font(.system(size: 11))
              .foregroundStyle(theme.ink.secondary.color)
              .frame(width: 24, height: 24)
              .forgeHoverFill(cornerRadius: 6)
          }
          .buttonStyle(.plain)
          .help("在 Finder 中显示")
          .accessibilityLabel("在 Finder 中显示 \(project.label)")

          Button {
            copyPath(root, repoId: project.repoId)
          } label: {
            Image(systemName: copiedRepoId == project.repoId ? "checkmark" : "doc.on.doc")
              .font(.system(size: 10.5))
              .foregroundStyle(
                copiedRepoId == project.repoId
                  ? theme.semantic.delivered.color
                  : theme.ink.secondary.color
              )
              .frame(width: 24, height: 24)
              .forgeHoverFill(cornerRadius: 6)
          }
          .buttonStyle(.plain)
          .help(copiedRepoId == project.repoId ? "已复制路径" : "复制本地路径")
          .accessibilityLabel("复制 \(project.label) 路径")
        }

        Button {
          model.newThread(inProject: project.repoId)
          NotificationCenter.default.post(
            name: .forgeNavigateDestination,
            object: DetaillessDestination.bot
          )
        } label: {
          Image(systemName: "sparkles")
            .font(.system(size: 11))
            .foregroundStyle(theme.semantic.accent.color)
            .frame(width: 24, height: 24)
            .forgeHoverFill(cornerRadius: 6)
        }
        .buttonStyle(.plain)
        .disabled(model.busy || model.zenRefinementActive)
        .help("在此项目中新建 Bot 会话")
        .accessibilityLabel("在 \(project.label) 中新建会话")
      }
      .opacity(isHovered || isSelected || copiedRepoId == project.repoId ? 1.0 : 0.45)
    }
    .padding(.horizontal, 8)
    .padding(.vertical, 6.5)
    .background(
      isSelected
        ? theme.semantic.accentSoft.color.opacity(0.55)
        : (isHovered ? theme.surfaces.sidebarHover.color : .clear),
      in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
    )
    .onHover { inside in
      if inside {
        hoveredRepoId = project.repoId
      } else if hoveredRepoId == project.repoId {
        hoveredRepoId = nil
      }
    }
  }

  private func copyPath(_ root: String, repoId: String) {
    copyAgentText(root)
    copiedRepoId = repoId
    Task {
      try? await Task.sleep(nanoseconds: 1_400_000_000)
      if copiedRepoId == repoId { copiedRepoId = nil }
    }
  }

  private func projectMetric(
    icon: String,
    title: String,
    value: String,
    status: ForgeTaskStatus,
    interactive: Bool
  ) -> some View {
    let tint = status.color(in: theme)
    return ForgeSurfaceCard(padding: 11) {
      HStack(spacing: 10) {
        ZStack {
          RoundedRectangle(cornerRadius: 7, style: .continuous)
            .fill(tint.opacity(0.11))
            .frame(width: 28, height: 28)
          Image(systemName: icon)
            .font(.system(size: 11.5, weight: .semibold))
            .foregroundStyle(tint)
        }
        VStack(alignment: .leading, spacing: 1) {
          Text(title)
            .font(.system(size: 10.5, weight: .medium))
            .foregroundStyle(theme.ink.secondary.color)
            .lineLimit(1)
          Text(value)
            .font(.system(size: 15.5, weight: .semibold).monospacedDigit())
            .foregroundStyle(theme.ink.primary.color)
            .lineLimit(1)
        }
        Spacer(minLength: 2)
        if interactive {
          Image(systemName: "chevron.right")
            .font(.system(size: 9, weight: .semibold))
            .foregroundStyle(theme.ink.tertiary.color)
        }
      }
    }
  }
}
