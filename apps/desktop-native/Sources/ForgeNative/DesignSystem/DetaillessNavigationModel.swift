import SwiftUI

/// Single authoritative navigation model for Forge Desktop (#743).
/// - 个人助手核心 (3): 对话 · 任务 · 自动化（待处理决策直接内嵌于 Bot 对话流与任务详情；实时活动收束为全局抽屉与任务详情内的执行观测）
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
  case project
  case browser
  case workflows
  case knowledge
  case plugins
  case settings

  var id: String { rawValue }

  static let primaryCases: [DetaillessDestination] = [
    .bot, .requirements, .workflows,
  ]
  static let libraryCases: [DetaillessDestination] = [
    .project, .browser, .knowledge, .plugins,
  ]
  static let utilityCases: [DetaillessDestination] = [.settings]

  var title: String {
    switch self {
    case .bot: return L10n.t("nav.bot")
    case .requirements: return L10n.t("nav.requirements")
    case .project: return L10n.t("nav.project")
    case .browser: return L10n.t("nav.browser")
    case .workflows: return L10n.t("nav.workflows")
    case .knowledge: return L10n.t("nav.knowledge")
    case .plugins: return L10n.t("nav.plugins")
    case .settings: return L10n.t("nav.settings")
    }
  }

  var accessibilityIdentifier: String { "forge.nav.\(rawValue)" }

  var systemSymbol: String {
    switch self {
    case .bot: return "sparkles"
    case .requirements: return "square.stack.3d.up"
    case .project: return "folder"
    case .browser: return "globe"
    case .workflows: return "point.3.connected.trianglepath.dotted"
    case .knowledge: return "books.vertical"
    case .plugins: return "puzzlepiece.extension"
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
  let assistantPrompt: String?

  init(
    prompt: String = "",
    contextTitle: String? = nil,
    preferredBotId: String? = nil,
    assistantPrompt: String? = nil
  ) {
    self.prompt = prompt
    self.contextTitle = contextTitle
    self.preferredBotId = preferredBotId
    self.assistantPrompt = assistantPrompt
  }
}

struct ForgeShellHistoryEntry: Equatable {
  let destination: DetaillessDestination
  let threadId: String?
  let subsystemId: String?
  var clientMode: ForgeClientMode = .bot
  var rightRailPane: ForgeRightRailPane = .none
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
  case progress, attachments, changes, knowledge, capabilities
  var id: String { rawValue }
  var title: String { L10n.t("enum.botInspectorTab.\(rawValue)") }
}

enum BotProgressDisplayMode: String, CaseIterable, Identifiable {
  case timeline, tree
  var id: String { rawValue }
  var title: String { L10n.t("enum.botProgressDisplayMode.\(rawValue)") }
}

enum ExtensionsHubTab: String, CaseIterable, Identifiable {
  case plugins, components, subsystems
  var id: String { rawValue }
  var title: String { L10n.t("enum.extensionsHubTab.\(rawValue)") }
}

enum AutomationTab: String, CaseIterable, Identifiable {
  case workflows, schedules
  var id: String { rawValue }
  var title: String { L10n.t("enum.automationTab.\(rawValue)") }
}

enum WorkflowFilterTab: String, CaseIterable, Identifiable {
  case all, active, inactive
  var id: String { rawValue }
  var title: String { L10n.t("enum.workflowFilterTab.\(rawValue)") }
}

enum WorkflowViewMode: String, CaseIterable, Identifiable {
  case list, canvas
  var id: String { rawValue }
  var title: String { L10n.t("enum.workflowViewMode.\(rawValue)") }
}
