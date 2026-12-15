import SwiftUI

/// Pastel-tinted rounded-square icon anchor matching modern tactile desktop cards.
struct ForgeIconBadge: View {
  let systemName: String
  var tone: ForgeNeutralTone = .accent
  var size: CGFloat = 26
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    let tint = tone.color(in: theme)
    let radius = max(8, size * 0.27)
    let shape = RoundedRectangle(cornerRadius: radius, style: .continuous)
    let iconPt = max(14, (size * 0.47).rounded())
    ForgeIcon(systemName: systemName, size: iconPt)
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
