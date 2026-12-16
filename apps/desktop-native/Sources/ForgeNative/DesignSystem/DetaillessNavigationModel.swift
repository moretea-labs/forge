import SwiftUI

/// Single authoritative navigation model for Forge Desktop (#743).
/// - 个人助手核心 (4): 对话 · 任务 · 自动化 · 收件箱（实时活动收束为全局抽屉与任务详情内的执行观测）
/// - 更多资源 (4): 工作区 · 浏览器 · 知识 · 扩展
/// - 系统 (1): 设置
/// Primary client interaction mode (#649):
/// - `bot`: global task management, full delegation, and result delivery (with global Activity drawer).
/// - `agent`: session-scoped engineering workbench with full trace and inspector.
enum ForgeClientMode: String, CaseIterable, Identifiable, Hashable, Sendable {
  case bot = "Bot"
  case agent = "Agent"
  var id: String { rawValue }
}

enum DetaillessDestination: String, CaseIterable, Identifiable, Equatable, Sendable {
  case bot
  case requirements
  case activity
  case project
  case browser
  case inbox
  case workflows
  case knowledge
  case plugins
  case usage
  case settings

  var id: String { rawValue }

  static let primaryCases: [DetaillessDestination] = [
    .bot, .requirements, .workflows, .inbox,
  ]
  static let libraryCases: [DetaillessDestination] = [
    .project, .browser, .knowledge, .plugins,
  ]
  static let utilityCases: [DetaillessDestination] = [.settings]

  var title: String {
    switch self {
    case .bot: return "对话"
    case .requirements: return "任务"
    case .activity: return "活动"
    case .project: return "工作区"
    case .browser: return "浏览器"
    case .inbox: return "收件箱"
    case .workflows: return "自动化"
    case .knowledge: return "知识"
    case .plugins: return "扩展"
    case .usage: return "用量"
    case .settings: return "设置"
    }
  }

  var accessibilityIdentifier: String { "forge.nav.\(rawValue)" }

  var systemSymbol: String {
    switch self {
    case .bot: return "sparkles"
    case .requirements: return "square.stack.3d.up"
    case .activity: return "waveform.path.ecg"
    case .project: return "folder"
    case .browser: return "globe"
    case .inbox: return "tray"
    case .workflows: return "point.3.connected.trianglepath.dotted"
    case .knowledge: return "books.vertical"
    case .plugins: return "puzzlepiece.extension"
    case .usage: return "chart.bar"
    case .settings: return "gearshape"
    }
  }
}

/// Reusable Canvas-on-Glass sidebar destination row with quiet wash selection.
struct DetaillessSidebarRow: View {
  let destination: DetaillessDestination
  let selected: Bool
  var badgeCount: Int = 0
  var activeDot: Bool = false
  let action: () -> Void
  @Environment(\.forgeTheme) private var theme
  @State private var hovering = false

  var body: some View {
    Button(action: action) {
      HStack(alignment: .center, spacing: ForgeRhythm.navIconTextGap) {
        ForgeIcon(systemName: destination.systemSymbol, size: ForgeRhythm.navIconSize)
          .foregroundStyle(selected ? theme.ink.primary.color : theme.ink.secondary.color)
          .frame(width: ForgeRhythm.navIconBox, height: ForgeRhythm.navIconBox, alignment: .center)
        Text(destination.title)
          .font(.system(size: ForgeRhythm.navTextSize, weight: selected ? .medium : .regular))
          .foregroundStyle(selected ? theme.ink.primary.color : theme.ink.secondary.color)
          .lineLimit(1)
        Spacer(minLength: 4)
        if badgeCount > 0 {
          Text("\(badgeCount)")
            .font(.system(size: 10.5, weight: .medium).monospacedDigit())
            .foregroundStyle(theme.ink.primary.color)
            .padding(.horizontal, 6)
            .padding(.vertical, 1.5)
            .background(theme.surfaces.controlSecondary.color, in: Capsule())
        } else if activeDot {
          Circle()
            .fill(theme.semantic.running.color)
            .frame(width: 6, height: 6)
        }
      }
      .padding(.horizontal, 10)
      .frame(height: ForgeRhythm.navRowHeight)
      .background(
        selected
          ? theme.surfaces.sidebarSelection.color
          : (hovering ? theme.surfaces.sidebarHover.color : .clear),
        in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
      )
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .onHover { hovering = $0 }
    .animation(.easeOut(duration: 0.12), value: hovering)
    .accessibilityIdentifier(destination.accessibilityIdentifier)
  }
}

struct ForgeBotSummonRequest: Equatable, Sendable {
  let prompt: String
  let contextTitle: String?
  let preferredBotId: String?

  init(prompt: String = "", contextTitle: String? = nil, preferredBotId: String? = nil) {
    self.prompt = prompt
    self.contextTitle = contextTitle
    self.preferredBotId = preferredBotId
  }
}

struct ForgeShellHistoryEntry: Equatable {
  let destination: DetaillessDestination
  let threadId: String?
  let subsystemId: String?
}

struct ForgeActivityOpenRequest: Equatable, Sendable {
  let itemId: String?
  let sourceMessageId: String?
}

enum ForgeBrowserPaneAction: Equatable, Sendable {
  case open
  case toggle
  case close
  case expandFull
}

struct ForgeBrowserPaneRequest: Equatable, Sendable {
  let action: ForgeBrowserPaneAction
  let url: String?
  let newTab: Bool
  let profile: String?

  init(
    action: ForgeBrowserPaneAction = .open,
    url: String? = nil,
    newTab: Bool = false,
    profile: String? = nil
  ) {
    self.action = action
    self.url = url
    self.newTab = newTab
    self.profile = profile
  }
}

enum BotInspectorTab: String, CaseIterable, Identifiable {
  case progress = "进度"
  case attachments = "附件"
  case changes = "改动"
  case knowledge = "记忆"
  case capabilities = "能力"
  var id: String { rawValue }
}

enum BotProgressDisplayMode: String, CaseIterable, Identifiable {
  case timeline = "时间轴"
  case tree = "执行树"
  var id: String { rawValue }
}

enum ExtensionsHubTab: String, CaseIterable, Identifiable {
  case plugins = "插件与能力"
  case components = "组件库"
  case subsystems = "子系统"
  var id: String { rawValue }
}

enum AutomationTab: String, CaseIterable, Identifiable {
  case workflows = "工作流"
  case schedules = "定时任务"
  var id: String { rawValue }
}

enum WorkflowFilterTab: String, CaseIterable, Identifiable {
  case all = "全部"
  case active = "已启用"
  case inactive = "已停用"
  var id: String { rawValue }
}

enum WorkflowViewMode: String, CaseIterable, Identifiable {
  case list = "列表"
  case canvas = "画布"
  var id: String { rawValue }
}
