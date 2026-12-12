import SwiftUI

/// Single authoritative navigation model for Forge Desktop (#743).
/// - 个人助手核心 (4): 对话 · 活动 · 工作流 · 待我确认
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
  case inbox
  case workflows
  case knowledge
  case plugins
  case usage
  case settings

  var id: String { rawValue }

  static let primaryCases: [DetaillessDestination] = [.bot, .activity, .workflows, .inbox]
  static let libraryCases: [DetaillessDestination] = [.project, .knowledge, .plugins, .usage]
  static let utilityCases: [DetaillessDestination] = [.settings]

  var title: String {
    switch self {
    case .bot: return "对话"
    case .activity: return "活动"
    case .project: return "工作区"
    case .inbox: return "待我确认"
    case .workflows: return "工作流"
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
      HStack(spacing: 8) {
        Image(systemName: destination.systemSymbol)
          .font(.system(size: 12.5, weight: selected ? .medium : .regular))
          .foregroundStyle(selected ? theme.ink.primary.color : theme.ink.secondary.color)
          .frame(width: 18)
        Text(destination.title)
          .font(.system(size: 12.5, weight: selected ? .medium : .regular))
          .foregroundStyle(selected ? theme.ink.primary.color : theme.ink.secondary.color)
        Spacer(minLength: 4)
        if badgeCount > 0 {
          Text("\(badgeCount)")
            .font(.system(size: 10, weight: .medium).monospacedDigit())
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
      .frame(height: 30)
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

extension Notification.Name {
  static let forgeNavigateDestination = Notification.Name("forge.navigate.destination")
  static let forgeToggleCommandPalette = Notification.Name("forge.toggle.command.palette")
  static let forgeToggleSidebar = Notification.Name("forge.toggle.sidebar")
  static let forgeToggleInspector = Notification.Name("forge.toggle.inspector")
  static let forgeOpenSettingsTab = Notification.Name("forge.open.settings.tab")
  static let forgeOpenActivityMode = Notification.Name("forge.open.activity.mode")
  static let forgeOpenActivityItem = Notification.Name("forge.open.activity.item")
  static let forgeOpenActivityPanel = Notification.Name("forge.open.activity.panel")
  static let forgeOpenSubsystem = Notification.Name("forge.open.subsystem")
  static let forgeOpenExtensionsTab = Notification.Name("forge.open.extensions.tab")
  static let forgeOpenBotSpotlight = Notification.Name("forge.open.bot.spotlight")
}
