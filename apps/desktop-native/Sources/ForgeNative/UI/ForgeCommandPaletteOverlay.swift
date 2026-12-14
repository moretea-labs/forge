import ForgeExtensionHost
import SwiftUI

/// Desktop Command Palette (⌘K) overlay for jumping across destinations, subsystems,
/// threads, workspaces, and C06 settings deep-links.
struct ForgeCommandPaletteOverlay: View {
  @ObservedObject var model: NativeWorkspace
  let enabledSubsystems: [ForgeExtensionRegistryEntry]
  @Binding var isPresented: Bool
  @Binding var commandQuery: String
  @Binding var activeSubsystemId: String?
  @Binding var settingsTab: SettingsTab
  @Binding var automationTab: AutomationTab
  @Binding var extensionsTab: ExtensionsHubTab
  let onSelectDestination: (DetaillessDestination) -> Void

  @EnvironmentObject private var appearanceStore: ForgeAppearanceStore
  @Environment(\.forgeTheme) private var theme
  @FocusState private var commandInputFocused: Bool

  var body: some View {
    let q = commandQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let navMatches = DetaillessDestination.allCases.filter {
      q.isEmpty || $0.title.lowercased().contains(q) || $0.rawValue.contains(q)
    }
    let subsystemMatches = enabledSubsystems.filter {
      q.isEmpty || $0.title.lowercased().contains(q) || $0.id.lowercased().contains(q)
    }
    let threadMatches = model.threads.filter {
      !$0.messages.isEmpty && !q.isEmpty && $0.title.lowercased().contains(q)
    }.prefix(6)
    let projectMatches = model.projects.filter {
      !q.isEmpty && $0.displayName.lowercased().contains(q)
    }.prefix(5)
    let quickActions = buildQuickActions()
    let matchedActions = quickActions.filter {
      q.isEmpty || $0.title.lowercased().contains(q) || $0.keywords.lowercased().contains(q)
    }
    let hasAnyMatch =
      !subsystemMatches.isEmpty || !navMatches.isEmpty || !threadMatches.isEmpty
      || !projectMatches.isEmpty || !matchedActions.isEmpty

    ZStack(alignment: .top) {
      Color.black.opacity(theme.isDark ? 0.45 : 0.18)
        .ignoresSafeArea()
        .onTapGesture { isPresented = false }

      VStack(spacing: 0) {
        HStack(spacing: 8) {
          Image(systemName: "magnifyingglass")
            .font(.system(size: 13))
            .foregroundStyle(theme.ink.tertiary.color)
          TextField("跳转页面、子系统、对话、工作区或快捷操作…", text: $commandQuery)
            .textFieldStyle(.plain)
            .font(.system(size: 13))
            .foregroundStyle(theme.ink.primary.color)
            .focused($commandInputFocused)
            .onExitCommand { isPresented = false }
            .onSubmit {
              if let firstSub = subsystemMatches.first {
                activeSubsystemId = firstSub.id
                isPresented = false
              } else if let firstNav = navMatches.first {
                onSelectDestination(firstNav)
                isPresented = false
              } else if let firstThread = threadMatches.first {
                onSelectDestination(.bot)
                model.selectThread(firstThread.id)
                isPresented = false
              } else if let firstProj = projectMatches.first {
                model.openProject(firstProj.repoId)
                onSelectDestination(.project)
                isPresented = false
              } else if let firstAction = matchedActions.first {
                firstAction.run()
                isPresented = false
              }
            }
          Button {
            isPresented = false
          } label: {
            Image(systemName: "xmark")
              .font(.system(size: 10.5, weight: .medium))
              .foregroundStyle(theme.ink.tertiary.color)
              .frame(width: 22, height: 22)
          }
          .buttonStyle(.plain)
        }
        .onAppear {
          commandInputFocused = true
        }
        .padding(.horizontal, 14)
        .frame(height: 44)

        Rectangle()
          .fill(theme.strokes.hairline.color)
          .frame(height: 0.5)

        ScrollView {
          VStack(alignment: .leading, spacing: 6) {
            if !subsystemMatches.isEmpty {
              paletteSectionLabel("子系统")
              ForEach(subsystemMatches, id: \.id) { sub in
                paletteRow(symbol: "square.stack.3d.up", title: "打开子系统 · \(sub.title)") {
                  activeSubsystemId = sub.id
                  isPresented = false
                }
              }
            }

            if !navMatches.isEmpty {
              paletteSectionLabel("导航")
              ForEach(navMatches) { dest in
                paletteRow(symbol: dest.systemSymbol, title: "前往 \(dest.title)") {
                  onSelectDestination(dest)
                  isPresented = false
                }
              }
            }

            if !threadMatches.isEmpty {
              paletteSectionLabel("匹配对话")
              ForEach(Array(threadMatches)) { thread in
                paletteRow(
                  symbol: "bubble.left", title: thread.title.isEmpty ? "新对话" : thread.title
                ) {
                  onSelectDestination(.bot)
                  model.selectThread(thread.id)
                  isPresented = false
                }
              }
            }

            if !projectMatches.isEmpty {
              paletteSectionLabel("匹配项目")
              ForEach(Array(projectMatches)) { project in
                paletteRow(symbol: "folder", title: "切换项目 · \(project.displayName)") {
                  model.openProject(project.repoId)
                  onSelectDestination(.project)
                  isPresented = false
                }
              }
            }

            if !matchedActions.isEmpty {
              paletteSectionLabel("快捷操作与深链")
              ForEach(Array(matchedActions.enumerated()), id: \.offset) { _, item in
                paletteRow(symbol: item.symbol, title: item.title) {
                  item.run()
                  isPresented = false
                }
              }
            }

            if !hasAnyMatch {
              HStack(spacing: 8) {
                Text(
                  "未找到与「\(commandQuery.trimmingCharacters(in: .whitespacesAndNewlines))」匹配的页面、对话或操作。"
                )
                .font(.system(size: 12))
                .foregroundStyle(theme.ink.tertiary.color)
                Spacer()
                Button("清空") {
                  commandQuery = ""
                }
                .buttonStyle(.forgeSecondary)
              }
              .padding(.horizontal, 10)
              .padding(.vertical, 12)
            }
          }
          .padding(8)
        }
        .frame(maxHeight: 340)
      }
      .frame(width: 500)
      .background(
        theme.surfaces.canvasOpaque.color,
        in: RoundedRectangle(cornerRadius: 12, style: .continuous)
      )
      .shadow(color: .black.opacity(theme.isDark ? 0.45 : 0.12), radius: 22, y: 10)
      .padding(.top, 72)
    }
  }

  private func buildQuickActions() -> [(
    keywords: String, symbol: String, title: String, run: () -> Void
  )] {
    [
      (
        "新对话 new chat", "square.and.pencil", "新建对话",
        {
          onSelectDestination(.bot)
          if model.thread?.messages.isEmpty != true || !model.draft.isEmpty {
            model.newThread()
          }
        }
      ),
      (
        "工作流 workflow", "point.3.connected.trianglepath.dotted", "前往 工作流",
        {
          automationTab = .workflows
          onSelectDestination(.workflows)
        }
      ),
      (
        "定时任务 调度 schedule automation", "clock.arrow.circlepath", "前往 定时任务调度",
        {
          automationTab = .schedules
          onSelectDestination(.workflows)
        }
      ),
      (
        "组件库 components", "square.grid.2x2", "前往 扩展 · 组件库",
        {
          extensionsTab = .components
          onSelectDestination(.plugins)
        }
      ),
      (
        "子系统管理 subsystems", "square.stack.3d.up", "前往 扩展 · 子系统目录",
        {
          extensionsTab = .subsystems
          onSelectDestination(.plugins)
        }
      ),
      (
        "工作区 项目 目录 workspace project", "folder", "管理已注册工作区目录",
        {
          onSelectDestination(.project)
        }
      ),
      (
        "bot 协作 模式 spotlight delegation", "sparkles", "前往 Bot 协作与默认模式设置",
        {
          settingsTab = .bot
          onSelectDestination(.settings)
        }
      ),
      (
        "模型服务 编排 路由 受管密钥 api key routing", "cpu", "前往 模型与路由设置",
        {
          settingsTab = .models
          onSelectDestination(.settings)
        }
      ),
      (
        "连接 凭据库 密钥 vault connections", "key", "前往 连接与代理凭据库",
        {
          settingsTab = .credentials
          onSelectDestination(.settings)
        }
      ),
      (
        "安全扫描 权限 授权策略矩阵 policy security permissions", "checkmark.shield", "前往 权限与安全 / 运行本地安全扫描",
        {
          settingsTab = .security
          onSelectDestination(.settings)
          Task { await model.runLocalSecurityScan() }
        }
      ),
      (
        "用量 预算 费用 额度 token usage budget", "chart.bar", "前往 用量与预算设置",
        {
          settingsTab = .usage
          onSelectDestination(.settings)
        }
      ),
      (
        "数据 备份 恢复 灾备 backup restore data", "externaldrive", "前往 数据与全局备份",
        {
          settingsTab = .backup
          onSelectDestination(.settings)
        }
      ),
      (
        "运行环境 诊断 清理 runtime cleanup advanced", "stethoscope", "前往 高级与运行环境诊断",
        {
          settingsTab = .runtime
          onSelectDestination(.settings)
        }
      ),
      (
        "外观 主题 亮色 暗色 theme", "circle.lefthalf.filled", "切换亮色 / 暗色主题",
        {
          appearanceStore.mode = appearanceStore.mode == .dark ? .light : .dark
        }
      ),
    ]
  }

  private func paletteSectionLabel(_ text: String) -> some View {
    Text(text)
      .font(.system(size: 10.5, weight: .semibold))
      .foregroundStyle(theme.ink.tertiary.color)
      .padding(.horizontal, 10)
      .padding(.top, 4)
  }

  private func paletteRow(symbol: String, title: String, action: @escaping () -> Void) -> some View
  {
    Button(action: action) {
      ForgeListRow(showDivider: false, verticalPadding: 7) {
        HStack(spacing: 9) {
          Image(systemName: symbol)
            .font(.system(size: 12.5))
            .foregroundStyle(theme.ink.secondary.color)
            .frame(width: 18)
          Text(title)
            .font(.system(size: 12.5))
            .foregroundStyle(theme.ink.primary.color)
            .lineLimit(1)
          Spacer()
        }
      }
    }
    .buttonStyle(.plain)
  }
}
