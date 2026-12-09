import SwiftUI

/// #743 primary Detailless IA + first-class Library destinations.
/// - Workspace (4): Bot · Activity · Project · Inbox
/// - Library (3): Knowledge · Plugins · Usage (never buried inside Settings)
/// - System (1): Settings (Appearance, Model Routing, Accounts, Runtime)
enum DetaillessDestination: String, CaseIterable, Identifiable, Equatable, Sendable {
  case bot
  case activity
  case project
  case inbox
  case knowledge
  case plugins
  case usage
  case settings

  var id: String { rawValue }

  static let primaryCases: [DetaillessDestination] = [.bot, .activity, .project, .inbox]
  static let libraryCases: [DetaillessDestination] = [.knowledge, .plugins, .usage]
  static let utilityCases: [DetaillessDestination] = [.settings]

  var title: String {
    switch self {
    case .bot: return "Bot"
    case .activity: return "Activity"
    case .project: return "Project"
    case .inbox: return "Inbox"
    case .knowledge: return "Knowledge"
    case .plugins: return "Plugins"
    case .usage: return "Usage"
    case .settings: return "Settings"
    }
  }

  var accessibilityIdentifier: String { "forge.detailless.nav.\(rawValue)" }

  var systemSymbol: String {
    switch self {
    case .bot: return "sparkles"
    case .activity: return "waveform.path.ecg"
    case .project: return "folder"
    case .inbox: return "tray"
    case .knowledge: return "books.vertical"
    case .plugins: return "puzzlepiece.extension"
    case .usage: return "chart.bar"
    case .settings: return "gearshape"
    }
  }

  /// Bridge to legacy `ForgeSidebarDestination` during incremental shell migration.
  var legacySidebarDestination: ForgeSidebarDestination {
    switch self {
    case .bot: return .agent
    case .activity: return .workbench
    case .project: return .projects
    case .inbox: return .workbench
    case .knowledge: return .resources
    case .plugins: return .resources
    case .usage: return .analytics
    case .settings: return .settings
    }
  }

  static func from(legacy: ForgeSidebarDestination) -> DetaillessDestination {
    switch legacy {
    case .agent: return .bot
    case .projects: return .project
    case .workbench, .automations: return .activity
    case .resources: return .knowledge
    case .analytics: return .usage
    case .settings: return .settings
    }
  }
}

/// Reusable Canvas-on-Glass sidebar destination row with indigo active state & badge.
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
      HStack(spacing: 9) {
        Image(systemName: destination.systemSymbol)
          .font(.system(size: 12.5, weight: selected ? .semibold : .regular))
          .foregroundStyle(selected ? theme.semantic.accent.color : theme.ink.secondary.color)
          .frame(width: 18)
        Text(destination.title)
          .font(.system(size: 12.5, weight: selected ? .semibold : .regular))
          .foregroundStyle(selected ? theme.ink.primary.color : theme.ink.secondary.color)
        Spacer(minLength: 4)
        if badgeCount > 0 {
          Text("\(badgeCount)")
            .font(.system(size: 10, weight: .semibold).monospacedDigit())
            .foregroundStyle(theme.ink.onAccent.color)
            .padding(.horizontal, 6)
            .padding(.vertical, 1.5)
            .background(theme.semantic.accent.color, in: Capsule())
        } else if activeDot {
          Circle()
            .fill(theme.semantic.accent.color)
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
      .overlay {
        if selected {
          RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
            .strokeBorder(theme.semantic.accent.color.opacity(0.14), lineWidth: 0.75)
        }
      }
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .onHover { hovering = $0 }
    .animation(.easeOut(duration: 0.14), value: hovering)
    .accessibilityIdentifier(destination.accessibilityIdentifier)
  }
}

extension Notification.Name {
  static let forgeNavigateDestination = Notification.Name("forge.navigate.destination")
  static let forgeOpenSettingsTab = Notification.Name("forge.open.settings.tab")
  static let forgeOpenActivityMode = Notification.Name("forge.open.activity.mode")
  static let forgeToggleCommandPalette = Notification.Name("forge.toggle.command.palette")
  static let forgeToggleSidebar = Notification.Name("forge.toggle.sidebar")
  static let forgeToggleInspector = Notification.Name("forge.toggle.inspector")
}
