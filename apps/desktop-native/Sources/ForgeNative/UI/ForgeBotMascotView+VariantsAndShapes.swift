import SwiftUI

extension ForgeBotMascotView {
  // MARK: - 8. Orbit Atom (Dual Tilted Cyan-Mint Electron Orbits + Luminous Core)

  func orbitAtomBody(breathing: Bool, rotating: Bool) -> some View {
    let colors = ForgeBotMascotStyle.orbitAtom.signatureColors
    return ZStack {
      Circle()
        .fill(
          RadialGradient(
            colors: [
              colors.primary.color.opacity(theme.isDark ? 0.28 : 0.16),
              colors.secondary.color.opacity(theme.isDark ? 0.10 : 0.05),
              .clear,
            ],
            center: .center,
            startRadius: 6,
            endRadius: 46
          )
        )
        .frame(width: 96, height: 96)
        .scaleEffect(isTyping ? 1.10 : (breathing ? 1.05 : 0.95))

      ZStack {
        Ellipse()
          .stroke(colors.primary.color.opacity(0.75), lineWidth: 2.2)
          .frame(width: 64, height: 26)
          .overlay {
            Circle()
              .fill(colors.secondary.color)
              .frame(width: 6.5, height: 6.5)
              .shadow(color: colors.secondary.color.opacity(0.7), radius: 4)
              .offset(x: 32)
          }
          .rotationEffect(.degrees(34 + (rotating ? 360 : 0)))

        Ellipse()
          .stroke(colors.secondary.color.opacity(0.78), lineWidth: 2.2)
          .frame(width: 64, height: 26)
          .overlay {
            Circle()
              .fill(Color.white)
              .frame(width: 5.5, height: 5.5)
              .shadow(color: colors.primary.color.opacity(0.8), radius: 4)
              .offset(x: -32)
          }
          .rotationEffect(.degrees(-34 + (rotating ? -360 : 0)))

        Circle()
          .fill(
            LinearGradient(
              colors: [colors.primary.color, colors.secondary.color],
              startPoint: .topLeading,
              endPoint: .bottomTrailing
            )
          )
          .frame(width: isTyping ? 20 : 18, height: isTyping ? 20 : 18)
          .overlay {
            Circle()
              .fill(Color.white.opacity(0.6))
              .frame(width: 6, height: 6)
              .offset(x: -3, y: -3)
          }
          .scaleEffect(breathing ? 1.08 : 0.94)
          .shadow(color: colors.primary.color.opacity(0.5), radius: 8)
      }
    }
  }

  // MARK: - 9. Cloud Sprite (Soft Floating Periwinkle Cloud with Rosy Cheeks)

  func cloudSpriteBody(breathing: Bool, blinking: Bool) -> some View {
    let colors = ForgeBotMascotStyle.cloudSprite.signatureColors
    let faceInk = ForgeColorSpec(hex: 0x1E2540, alpha: 0.90).color
    return ZStack {
      Circle()
        .fill(
          RadialGradient(
            colors: [
              colors.primary.color.opacity(theme.isDark ? 0.28 : 0.16),
              .clear,
            ],
            center: .center,
            startRadius: 8,
            endRadius: 46
          )
        )
        .frame(width: 96, height: 96)
        .scaleEffect(isTyping ? 1.10 : (breathing ? 1.05 : 0.95))

      ZStack {
        ForgeCloudShape()
          .fill(
            LinearGradient(
              colors: [
                Color.white.opacity(theme.isDark ? 0.92 : 0.98),
                colors.secondary.color.opacity(0.85),
              ],
              startPoint: .top,
              endPoint: .bottom
            )
          )
          .frame(width: 64, height: 44)
          .overlay {
            ForgeCloudShape()
              .stroke(colors.primary.color.opacity(0.45), lineWidth: 1.2)
          }
          .shadow(color: colors.primary.color.opacity(0.32), radius: 11, y: 5)

        HStack(spacing: 4) {
          Circle()
            .fill(ForgeColorSpec(hex: 0xF472B6).color.opacity(isTyping ? 0.72 : 0.42))
            .frame(width: 5, height: 5)
          HStack(spacing: 11) {
            Capsule()
              .fill(faceInk)
              .frame(width: 4.5, height: blinking ? 1.5 : (isTyping ? 8 : 6.5))
            Capsule()
              .fill(faceInk)
              .frame(width: 4.5, height: blinking ? 1.5 : (isTyping ? 8 : 6.5))
          }
          Circle()
            .fill(ForgeColorSpec(hex: 0xF472B6).color.opacity(isTyping ? 0.72 : 0.42))
            .frame(width: 5, height: 5)
        }
        .offset(y: isTyping ? 3 : 4.5)
      }
      .offset(y: breathing ? -4 : 3)
    }
  }

  // MARK: - 10. Flame Core (Forge Spirit Flame with Inner Glow & Rising Spark)

  func flameCoreBody(breathing: Bool, blinking: Bool) -> some View {
    let colors = ForgeBotMascotStyle.flameCore.signatureColors
    let emberInk = ForgeColorSpec(hex: 0x2B110A, alpha: 0.92).color
    return ZStack {
      Circle()
        .fill(
          RadialGradient(
            colors: [
              colors.primary.color.opacity(theme.isDark ? 0.30 : 0.18),
              colors.secondary.color.opacity(theme.isDark ? 0.12 : 0.06),
              .clear,
            ],
            center: .center,
            startRadius: 8,
            endRadius: 46
          )
        )
        .frame(width: 96, height: 96)
        .scaleEffect(isTyping ? 1.12 : (breathing ? 1.06 : 0.94))

      ZStack {
        if isEnergetic {
          Circle()
            .fill(ForgeColorSpec(hex: 0xFDE047).color.opacity(breathing ? 0.9 : 0.35))
            .frame(width: 5.5, height: 5.5)
            .offset(x: breathing ? 6 : -4, y: breathing ? -34 : -26)
        }

        ForgeFlameShape()
          .fill(
            LinearGradient(
              colors: [
                ForgeColorSpec(hex: 0xFBBF24).color, colors.primary.color, colors.secondary.color,
              ],
              startPoint: .top,
              endPoint: .bottom
            )
          )
          .frame(width: 50, height: 60)
          .scaleEffect(x: breathing ? 0.96 : 1.03, y: breathing ? 1.05 : 0.97, anchor: .bottom)
          .shadow(color: colors.primary.color.opacity(0.38), radius: 12, y: 5)

        ForgeFlameShape()
          .fill(Color.white.opacity(0.38))
          .frame(width: 28, height: 34)
          .offset(y: 10)

        HStack(spacing: 10) {
          Capsule()
            .fill(emberInk)
            .frame(width: 4.5, height: blinking ? 1.5 : (isTyping ? 8.5 : 7))
          Capsule()
            .fill(emberInk)
            .frame(width: 4.5, height: blinking ? 1.5 : (isTyping ? 8.5 : 7))
        }
        .offset(y: isTyping ? 8 : 10)
      }
      .offset(y: breathing ? -2.5 : 2)
    }
  }
}

struct ForgeFourPointStarShape: Shape {
  func path(in rect: CGRect) -> Path {
    let cx = rect.midX
    let cy = rect.midY
    let r = min(rect.width, rect.height) / 2
    let ctrl = r * 0.16
    var path = Path()
    path.move(to: CGPoint(x: cx, y: cy - r))
    path.addQuadCurve(to: CGPoint(x: cx + r, y: cy), control: CGPoint(x: cx + ctrl, y: cy - ctrl))
    path.addQuadCurve(to: CGPoint(x: cx, y: cy + r), control: CGPoint(x: cx + ctrl, y: cy + ctrl))
    path.addQuadCurve(to: CGPoint(x: cx - r, y: cy), control: CGPoint(x: cx - ctrl, y: cy + ctrl))
    path.addQuadCurve(to: CGPoint(x: cx, y: cy - r), control: CGPoint(x: cx - ctrl, y: cy - ctrl))
    path.closeSubpath()
    return path
  }
}

struct ForgeSmileArcShape: Shape {
  func path(in rect: CGRect) -> Path {
    var path = Path()
    path.move(to: CGPoint(x: rect.minX, y: rect.minY))
    path.addQuadCurve(
      to: CGPoint(x: rect.maxX, y: rect.minY),
      control: CGPoint(x: rect.midX, y: rect.maxY + 2)
    )
    return path
  }
}

struct ForgeCatEarShape: Shape {
  func path(in rect: CGRect) -> Path {
    var path = Path()
    path.move(to: CGPoint(x: rect.midX, y: rect.minY))
    path.addQuadCurve(
      to: CGPoint(x: rect.maxX, y: rect.maxY),
      control: CGPoint(x: rect.maxX * 0.92, y: rect.midY * 0.7)
    )
    path.addLine(to: CGPoint(x: rect.minX, y: rect.maxY))
    path.addQuadCurve(
      to: CGPoint(x: rect.midX, y: rect.minY),
      control: CGPoint(x: rect.maxX * 0.08, y: rect.midY * 0.7)
    )
    path.closeSubpath()
    return path
  }
}

struct ForgeDiamondShape: Shape {
  func path(in rect: CGRect) -> Path {
    var path = Path()
    path.move(to: CGPoint(x: rect.midX, y: rect.minY))
    path.addLine(to: CGPoint(x: rect.maxX, y: rect.midY))
    path.addLine(to: CGPoint(x: rect.midX, y: rect.maxY))
    path.addLine(to: CGPoint(x: rect.minX, y: rect.midY))
    path.closeSubpath()
    return path
  }
}

struct ForgeCloudShape: Shape {
  func path(in rect: CGRect) -> Path {
    let w = rect.width
    let h = rect.height
    var path = Path()
    path.addRoundedRect(
      in: CGRect(x: w * 0.06, y: h * 0.42, width: w * 0.88, height: h * 0.54),
      cornerSize: CGSize(width: h * 0.27, height: h * 0.27)
    )
    path.addEllipse(in: CGRect(x: w * 0.14, y: h * 0.16, width: w * 0.40, height: h * 0.58))
    path.addEllipse(in: CGRect(x: w * 0.36, y: h * 0.04, width: w * 0.44, height: h * 0.64))
    path.addEllipse(in: CGRect(x: w * 0.56, y: h * 0.22, width: w * 0.34, height: h * 0.52))
    return path
  }
}

struct ForgeFlameShape: Shape {
  func path(in rect: CGRect) -> Path {
    let w = rect.width
    let h = rect.height
    var path = Path()
    path.move(to: CGPoint(x: w * 0.50, y: 0))
    path.addCurve(
      to: CGPoint(x: w * 0.96, y: h * 0.64),
      control1: CGPoint(x: w * 0.82, y: h * 0.22),
      control2: CGPoint(x: w * 0.98, y: h * 0.44)
    )
    path.addCurve(
      to: CGPoint(x: w * 0.50, y: h),
      control1: CGPoint(x: w * 0.95, y: h * 0.88),
      control2: CGPoint(x: w * 0.74, y: h)
    )
    path.addCurve(
      to: CGPoint(x: w * 0.04, y: h * 0.64),
      control1: CGPoint(x: w * 0.26, y: h),
      control2: CGPoint(x: w * 0.05, y: h * 0.88)
    )
    path.addCurve(
      to: CGPoint(x: w * 0.50, y: 0),
      control1: CGPoint(x: w * 0.02, y: h * 0.44),
      control2: CGPoint(x: w * 0.18, y: h * 0.22)
    )
    path.closeSubpath()
    return path
  }
}
