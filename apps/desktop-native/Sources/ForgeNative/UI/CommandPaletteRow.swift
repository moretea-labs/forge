import SwiftUI

struct CommandPaletteRow: View {
  let entry: CommandPaletteEntry
  let isActive: Bool
  let action: () -> Void
  @Environment(\.forgeTheme) private var theme
  var body: some View {
    Button(action: action) {
      HStack(spacing: 9) {
        if entry.statusDot != .none {
          Circle()
            .fill(statusDotColor(for: entry.statusDot))
            .frame(width: 6, height: 6)
            .frame(width: 18)
        } else {
          ForgeIcon(systemName: entry.symbol, size: 13)
            .foregroundStyle(isActive ? theme.ink.primary.color : theme.ink.secondary.color)
            .frame(width: 18)
        }
        Text(entry.title)
          .font(.system(size: 12.5, weight: isActive ? .medium : .regular))
          .foregroundStyle(theme.ink.primary.color)
          .lineLimit(1)
        Spacer(minLength: 8)
        if let tag = entry.trailingTag, !tag.isEmpty {
          Text(tag)
            .font(.system(size: 11))
            .foregroundStyle(theme.ink.tertiary.color)
            .lineLimit(1)
            .truncationMode(.middle)
            .frame(maxWidth: 140, alignment: .trailing)
        }
        if let shortcut = entry.shortcut {
          Text(shortcut)
            .font(.system(size: 10.5, weight: .medium, design: .monospaced))
            .foregroundStyle(theme.ink.secondary.color)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(
              theme.surfaces.controlSecondary.color,
              in: RoundedRectangle(cornerRadius: 5, style: .continuous))
        }
      }
      .padding(.horizontal, 10)
      .frame(height: 32)
      .background(
        isActive ? theme.surfaces.sidebarSelection.color : .clear,
        in: RoundedRectangle(cornerRadius: 8, style: .continuous)
      )
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .forgeHoverFill(cornerRadius: 8)
  }

  private func statusDotColor(for tone: CommandPaletteStatusTone) -> Color {
    switch tone {
    case .running: return theme.semantic.running.color
    case .pinned: return theme.ink.tertiary.color
    case .current: return theme.semantic.accent.color
    case .active: return theme.semantic.delivered.color
    case .none: return .clear
    }
  }
}
