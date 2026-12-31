import SwiftUI

/// Single authoritative 3-space navigation model for Forge Desktop V4.
/// - 核心空间 (3): 指挥台 (Mission/.bot) · 目标与交付 (Goals/.requirements) · 飞轮 (Flywheel/.workflows)
/// - 上下文接管: 浏览器改为实时接管抽屉/独立窗（不占平铺一级导航）
/// - 次级工具 (secondaryCases): 工作区 · 知识 · 扩展（收敛至 ⌘K 命令面板、工具子菜单与设置）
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
  /// Kept empty so the primary sidebar stays focused on the 3 core spaces.
  static let libraryCases: [DetaillessDestination] = []
  /// Secondary destinations reached via ⌘K command palette, Tools submenu, contextual drawer, or Settings.
  static let secondaryCases: [DetaillessDestination] = [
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

  /// Canonical menu keyboard shortcut badge aligned 1:1 with `ForgeNativeApp` Navigate menu.
  /// Secondary destinations (.project/.knowledge/.plugins) live in the Tools submenu without
  /// top-level Cmd+4/5/6 shortcuts under the V4 3-Space IA.
  var menuShortcutBadge: String? {
    switch self {
    case .bot: return "⌘1"
    case .requirements: return "⌘2"
    case .workflows: return "⌘3"
    case .project, .knowledge, .plugins: return nil
    case .browser: return "⌘⌥B"
    case .settings: return "⌘,"
    }
  }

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
