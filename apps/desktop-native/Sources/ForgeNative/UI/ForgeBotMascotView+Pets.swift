import SwiftUI

extension ForgeBotMascotView {
  // MARK: - 6. Pixel Cat (Rose-Coral Cyber Cat with Ear Twitch & Blinking OLED Eyes)

  func pixelCatBody(breathing: Bool, blinking: Bool) -> some View {
    let colors = ForgeBotMascotStyle.pixelCat.signatureColors
    let visorInk = ForgeColorSpec(hex: 0x1D1322, alpha: 0.94).color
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
            startRadius: 8,
            endRadius: 46
          )
        )
        .frame(width: 96, height: 96)
        .scaleEffect(isTyping ? 1.10 : (breathing ? 1.05 : 0.95))

      ZStack {
        HStack(spacing: 24) {
          ForgeCatEarShape()
            .fill(
              LinearGradient(
                colors: [colors.primary.color, colors.secondary.color],
                startPoint: .top,
                endPoint: .bottom
              )
            )
            .frame(width: 17, height: 18)
            .rotationEffect(.degrees(breathing ? -14 : -9), anchor: .bottom)
          ForgeCatEarShape()
            .fill(
              LinearGradient(
                colors: [colors.primary.color, colors.secondary.color],
                startPoint: .top,
                endPoint: .bottom
              )
            )
            .frame(width: 17, height: 18)
            .rotationEffect(.degrees(breathing ? 14 : 9), anchor: .bottom)
        }
        .offset(y: -22)

        RoundedRectangle(cornerRadius: 22, style: .continuous)
          .fill(
            LinearGradient(
              colors: [colors.primary.color, colors.secondary.color],
              startPoint: .topLeading,
              endPoint: .bottomTrailing
            )
          )
          .frame(width: 58, height: 46)
          .overlay {
            RoundedRectangle(cornerRadius: 22, style: .continuous)
              .fill(
                RadialGradient(
                  colors: [Color.white.opacity(0.32), .clear],
                  center: .topLeading,
                  startRadius: 2,
                  endRadius: 26
                )
              )
          }
          .shadow(color: colors.primary.color.opacity(0.32), radius: 11, y: 5)

        RoundedRectangle(cornerRadius: 14, style: .continuous)
          .fill(visorInk)
          .frame(width: 44, height: 28)
          .overlay {
            VStack(spacing: 3.5) {
              HStack(spacing: 11) {
                Capsule()
                  .fill(Color.white.opacity(0.96))
                  .frame(width: 5, height: blinking ? 1.5 : (isTyping ? 9.5 : 7.5))
                  .shadow(color: colors.secondary.color.opacity(0.65), radius: 3)
                Capsule()
                  .fill(Color.white.opacity(0.96))
                  .frame(width: 5, height: blinking ? 1.5 : (isTyping ? 9.5 : 7.5))
                  .shadow(color: colors.secondary.color.opacity(0.65), radius: 3)
              }
              ForgeDiamondShape()
                .fill(colors.secondary.color)
                .frame(width: 5, height: 3.5)
            }
            .offset(y: isTyping ? -1 : 0.5)
          }
          .offset(y: 1.5)
      }
      .offset(y: breathing ? -3 : 2.5)
    }
  }

  // MARK: - 7. Mech Owl (Emerald-Teal Optical Lens Eyes & Focused Gaze)

  func mechOwlBody(breathing: Bool, blinking: Bool) -> some View {
    let colors = ForgeBotMascotStyle.mechOwl.signatureColors
    let bodyDark = ForgeColorSpec(hex: 0x0F2622, alpha: 0.96).color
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
        .scaleEffect(isTyping ? 1.10 : (breathing ? 1.04 : 0.95))

      ZStack {
        HStack(spacing: 32) {
          Capsule()
            .fill(colors.primary.color)
            .frame(width: 7, height: 14)
            .rotationEffect(.degrees(breathing ? -26 : -20))
          Capsule()
            .fill(colors.primary.color)
            .frame(width: 7, height: 14)
            .rotationEffect(.degrees(breathing ? 26 : 20))
        }
        .offset(y: -21)

        RoundedRectangle(cornerRadius: 24, style: .continuous)
          .fill(
            LinearGradient(
              colors: [colors.primary.color, colors.secondary.color],
              startPoint: .topLeading,
              endPoint: .bottomTrailing
            )
          )
          .frame(width: 56, height: 52)
          .shadow(color: colors.primary.color.opacity(0.30), radius: 11, y: 5)

        RoundedRectangle(cornerRadius: 18, style: .continuous)
          .fill(bodyDark)
          .frame(width: 46, height: 34)
          .offset(y: 1)

        VStack(spacing: 2.5) {
          HStack(spacing: 6) {
            owlLensEye(colors: colors, blinking: blinking)
            owlLensEye(colors: colors, blinking: blinking)
          }
          ForgeDiamondShape()
            .fill(ForgeColorSpec(hex: 0xFBBF24).color)
            .frame(width: 6.5, height: 5.5)
        }
        .offset(y: isTyping ? 0 : 1.5)
      }
      .offset(y: breathing ? -2.5 : 2.5)
    }
  }

  private func owlLensEye(colors: (primary: ForgeColorSpec, secondary: ForgeColorSpec), blinking: Bool) -> some View
  {
    ZStack {
      Circle()
        .strokeBorder(colors.secondary.color, lineWidth: 2.2)
        .frame(width: 17, height: 17)
        .scaleEffect(isTyping ? 1.06 : 1.0)
      Circle()
        .fill(Color.white.opacity(0.95))
        .frame(width: 8, height: blinking ? 1.5 : 8)
      if !blinking {
        Circle()
          .fill(ForgeColorSpec(hex: 0x0A1A17).color)
          .frame(width: isTyping ? 4.5 : 3.8, height: isTyping ? 4.5 : 3.8)
      }
    }
  }
}
