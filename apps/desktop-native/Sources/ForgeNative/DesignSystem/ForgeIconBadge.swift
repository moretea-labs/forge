import SwiftUI

/// Pastel-tinted rounded-square icon anchor matching modern tactile desktop cards.
struct ForgeIconBadge: View {
  private let systemName: String?
  private let lucideIcon: ForgeLucideIcon?
  var tone: ForgeNeutralTone = .accent
  var size: CGFloat = 26
  @Environment(\.forgeTheme) private var theme

  init(systemName: String, tone: ForgeNeutralTone = .accent, size: CGFloat = 26) {
    self.systemName = systemName
    self.lucideIcon = nil
    self.tone = tone
    self.size = size
  }

  init(icon: ForgeLucideIcon, tone: ForgeNeutralTone = .accent, size: CGFloat = 26) {
    self.systemName = nil
    self.lucideIcon = icon
    self.tone = tone
    self.size = size
  }

  var body: some View {
    let tint = tone.color(in: theme)
    let radius = max(8, size * 0.27)
    let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
    let iconPt = max(14, (size * 0.47).rounded())
    Group {
      if let lucideIcon {
        ForgeIcon(lucideIcon, size: iconPt)
      } else {
        ForgeIcon(systemName: systemName ?? "circle", size: iconPt)
      }
    }
      .foregroundStyle(tint)
      .frame(width: size, height: size, alignment: .center)
      .background(
        tone == .neutral
          ? theme.surfaces.canvasRecessed.color
          : tint.opacity(theme.isDark ? 0.17 : 0.10),
        in: shape
      )
      .accessibilityHidden(true)
  }
}
