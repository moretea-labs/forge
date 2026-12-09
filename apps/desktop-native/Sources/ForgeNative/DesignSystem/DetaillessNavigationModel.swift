import SwiftUI

/// #743 primary Detailless IA contract:
/// Four peer destinations (`Bot`, `Activity`, `Project`, `Inbox`) plus a separate `Settings`.
enum DetaillessDestination: String, CaseIterable, Identifiable, Equatable, Sendable {
  case bot
  case activity
  case project
  case inbox
  case settings

  var id: String { rawValue }

  static let primaryCases: [DetaillessDestination] = [.bot, .activity, .project, .inbox]
  static let utilityCases: [DetaillessDestination] = [.settings]

  var title: String {
    switch self {
    case .bot: return "Bot"
    case .activity: return "Activity"
    case .project: return "Project"
    case .inbox: return "Inbox"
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
    case .settings: return .settings
    }
  }

  static func from(legacy: ForgeSidebarDestination) -> DetaillessDestination {
    switch legacy {
    case .agent: return .bot
    case .projects: return .project
    case .workbench, .automations, .analytics, .resources: return .activity
    case .settings: return .settings
    }
  }
}

/// Reusable Scheme 1 translucent sidebar destination row with indigo active state & badge.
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
          .foregroundStyle(selected ? theme.ink.primary.color : theme.ink.secondary.color)
          .frame(width: 18)
        Text(destination.title)
          .font(.system(size: 12.5, weight: selected ? .semibold : .regular))
          .foregroundStyle(selected ? theme.ink.primary.color : theme.ink.secondary.color)
        Spacer(minLength: 4)
        if badgeCount > 0 {
          Text("\(badgeCount)")
            .font(.system(size: 10, weight: .semibold).monospacedDigit())
            .foregroundStyle(theme.ink.primary.color)
            .padding(.horizontal, 6)
            .padding(.vertical, 1.5)
            .background(theme.semantic.accent.color.opacity(0.85), in: Capsule())
        } else if activeDot {
          Circle()
            .fill(theme.semantic.accent.color)
            .frame(width: 6, height: 6)
        }
      }
      .padding(.horizontal, 10)
      .frame(height: 32)
      .background(
        selected
          ? theme.surfaces.sidebarSelection.color
          : (hovering ? theme.surfaces.sidebarHover.color : .clear),
        in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
      )
      .overlay {
        if selected {
          RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
            .strokeBorder(theme.semantic.accent.color.opacity(0.28), lineWidth: 0.6)
        }
      }
      .contentShape(RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous))
    }
    .buttonStyle(.plain)
    .onHover { hovering = $0 }
    .accessibilityLabel(destination.title)
    .accessibilityAddTraits(selected ? [.isSelected] : [])
    .accessibilityIdentifier(destination.accessibilityIdentifier)
  }
}
