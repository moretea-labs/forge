import SwiftUI

/// Single authoritative navigation model for Forge Desktop (#743).
/// - 个人助手核心 (4): 对话 · 活动 · 自动化 · 待我确认
/// - 更多资源 (4): 工作区 · 知识 · 扩展 · 用量
/// - 系统 (1): 设置
/// Primary client interaction mode (#649):
/// - `bot`: global requirement management, full delegation, and result delivery (with global Activity).
/// - `agent`: session-scoped workspace without independent global Activity.
enum ForgeClientMode: String, CaseIterable, Identifiable, Hashable, Sendable {
  case bot = "Bot"
  case agent = "Agent"
  var id: String { rawValue }
}

enum DetaillessDestination: String, CaseIterable, Identifiable, Equatable, Sendable {
  case bot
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

  static let primaryCases: [DetaillessDestination] = [.bot, .activity, .workflows, .inbox]
  static let libraryCases: [DetaillessDestination] = [
    .project, .browser, .knowledge, .plugins, .usage,
  ]
  static let utilityCases: [DetaillessDestination] = [.settings]

  var title: String {
    switch self {
    case .bot: return "对话"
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

extension Notification.Name {
  static let forgeNavigateDestination = Notification.Name("forge.navigate.destination")
  static let forgeToggleCommandPalette = Notification.Name("forge.toggle.command.palette")
  static let forgeToggleSidebar = Notification.Name("forge.toggle.sidebar")
  static let forgeToggleInspector = Notification.Name("forge.toggle.inspector")
  static let forgeToggleBrowserSplit = Notification.Name("forge.toggle.browser.split")
  static let forgeOpenBrowserPane = Notification.Name("forge.open.browser.pane")
  static let forgeOpenSettingsTab = Notification.Name("forge.open.settings.tab")
  static let forgeToggleSettings = Notification.Name("forge.toggle.settings")
  static let forgeOpenActivityMode = Notification.Name("forge.open.activity.mode")
  static let forgeOpenActivityItem = Notification.Name("forge.open.activity.item")
  static let forgeOpenActivityPanel = Notification.Name("forge.open.activity.panel")
  static let forgeReturnToMessage = Notification.Name("forge.return.to.message")
  static let forgeOpenSubsystem = Notification.Name("forge.open.subsystem")
  static let forgeOpenExtensionsTab = Notification.Name("forge.open.extensions.tab")
  static let forgeOpenBotSpotlight = Notification.Name("forge.open.bot.spotlight")
  static let forgeOpenCredentialVault = Notification.Name("forge.open.credential.vault")
  static let forgeOpenAutomationTab = Notification.Name("forge.open.automation.tab")
  static let forgeOpenWorkflowCanvas = Notification.Name("forge.open.workflow.canvas")
  static let forgeSummonBot = Notification.Name("forge.summon.bot")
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
