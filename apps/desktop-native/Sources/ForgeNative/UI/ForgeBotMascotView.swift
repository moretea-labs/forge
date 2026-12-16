import SwiftUI

/// Multi-style animated Bot mascot view sharing 1:1 geometry & signature palette
/// with the macOS Dock icon, Menu Bar icon, and Spotlight header emblem.
enum ForgeBotMascotState: Equatable, Sendable {
  case idle
  case listening
  case thinking
  case localAction
  case streaming
  case completed
  case waitingDecision
}

struct ForgeBotMascotView: View {
  var isTyping: Bool = false
  var state: ForgeBotMascotState? = nil
  var overrideStyle: ForgeBotMascotStyle? = nil
  var scale: CGFloat = 1.0
  var animated: Bool = true

  @ObservedObject private var mascotStore = ForgeMascotStore.shared
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var breathing = false
  @State private var blinking = false
  @State private var rotating = false

  private var activeStyle: ForgeBotMascotStyle {
    overrideStyle ?? mascotStore.style
  }

  private var resolvedState: ForgeBotMascotState {
    state ?? (isTyping ? .listening : .idle)
  }

  private var isEnergetic: Bool {
    resolvedState != .idle
  }

  var body: some View {
    ZStack {
      if resolvedState == .thinking && !reduceMotion {
        Circle()
          .trim(from: 0.08, to: 0.72)
          .stroke(
            activeStyle.signatureColors.primary.color.opacity(0.65),
            style: StrokeStyle(lineWidth: 2.2, lineCap: .round)
          )
          .frame(width: 78, height: 78)
          .rotationEffect(.degrees(rotating ? 360 : 0))
      } else if resolvedState == .localAction {
        Circle()
          .strokeBorder(theme.semantic.accent.color.opacity(0.45), lineWidth: 2)
          .frame(width: 76, height: 76)
          .scaleEffect(breathing ? 1.06 : 0.96)
      } else if resolvedState == .waitingDecision {
        Circle()
          .strokeBorder(theme.semantic.decision.color.opacity(0.65), lineWidth: 2.2)
          .frame(width: 78, height: 78)
          .scaleEffect(breathing ? 1.08 : 0.96)
      } else if resolvedState == .completed {
        Circle()
          .strokeBorder(theme.semantic.delivered.color.opacity(0.38), lineWidth: 1.6)
          .frame(width: 74, height: 74)
      }

      Group {
        switch activeStyle {
        case .classicBot: classicBotBody
        case .auraOrb: auraOrbBody
        case .pulseWave: pulseWaveBody
        case .prismStar: prismStarBody
        case .jellyBuddy: jellyBuddyBody
        case .pixelCat: pixelCatBody
        case .mechOwl: mechOwlBody
        case .orbitAtom: orbitAtomBody
        case .cloudSprite: cloudSpriteBody
        case .flameCore: flameCoreBody
        }
      }
      .rotationEffect(
        .degrees(resolvedState == .thinking && !reduceMotion ? (breathing ? 4 : -4) : 0)
      )
      .scaleEffect(
        resolvedState == .localAction
          ? 1.06 : (resolvedState == .streaming && breathing ? 1.04 : 1.0))
    }
    .scaleEffect(scale)
    .frame(width: 96 * scale, height: 96 * scale)
    .animation(reduceMotion ? nil : ForgeTheme.interactiveSpring, value: resolvedState)
    .animation(reduceMotion ? nil : ForgeTheme.interactiveSpring, value: activeStyle)
    .onAppear {
      syncAnimations()
    }
    .onChange(of: resolvedState) { _ in
      syncAnimations()
    }
    .onChange(of: animated) { _ in
      syncAnimations()
    }
    .task(id: "\(animated)-\(isEnergetic)-\(scale >= 0.45)") {
      guard animated, !reduceMotion, scale >= 0.45, isEnergetic else {
        blinking = false
        return
      }
      while !Task.isCancelled {
        do {
          try await Task.sleep(nanoseconds: 3_400_000_000)
          guard !Task.isCancelled else { break }
          withAnimation(.easeOut(duration: 0.08)) { blinking = true }
          try await Task.sleep(nanoseconds: 120_000_000)
          guard !Task.isCancelled else { break }
          withAnimation(.easeIn(duration: 0.10)) { blinking = false }
        } catch {
          blinking = false
          break
        }
      }
    }
    .accessibilityHidden(true)
  }

  private var usesKineticRotation: Bool {
    switch activeStyle {
    case .pulseWave, .prismStar, .orbitAtom: return true
    default: return false
    }
  }

  private func syncAnimations() {
    guard animated, !reduceMotion else {
      breathing = false
      rotating = false
      return
    }
    if isEnergetic {
      if !breathing {
        withAnimation(.easeInOut(duration: 2.6).repeatForever(autoreverses: true)) {
          breathing = true
        }
      }
    } else {
      breathing = false
    }
    if resolvedState == .thinking || (isEnergetic && usesKineticRotation) {
      if !rotating {
        withAnimation(.linear(duration: 14).repeatForever(autoreverses: false)) {
          rotating = true
        }
      }
    } else {
      rotating = false
    }
  }

  // MARK: - 1. Classic Bot (Original Preserved Design)

  private var classicBotBody: some View {
    let colors = ForgeBotMascotStyle.classicBot.signatureColors
    let elevation = theme.elevatedShadow
    return ZStack {
      Circle()
        .fill(
          RadialGradient(
            colors: [
              colors.primary.color.opacity(theme.isDark ? 0.24 : 0.14),
              .clear,
            ],
            center: .center,
            startRadius: 6,
            endRadius: 46
          )
        )
        .frame(width: 96, height: 96)
        .scaleEffect(isTyping ? 1.08 : (breathing ? 1.04 : 0.96))

      VStack(spacing: 0) {
        Circle()
          .fill(colors.primary.color)
          .frame(width: 6.5, height: 6.5)
          .shadow(color: colors.primary.color.opacity(0.45), radius: 4)
          .offset(y: isTyping ? -2 : 0)

        RoundedRectangle(cornerRadius: 1.5, style: .continuous)
          .fill(theme.ink.tertiary.color.opacity(0.6))
          .frame(width: 2.2, height: 5.5)

        ZStack {
          RoundedRectangle(cornerRadius: 18, style: .continuous)
            .fill(theme.surfaces.cardElevated.color)
            .frame(width: 58, height: 46)
            .overlay(
              RoundedRectangle(cornerRadius: 18, style: .continuous)
                .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.75)
            )
            .shadow(
              color: elevation.ambient.color.color,
              radius: elevation.ambient.radius * 0.7,
              x: 0,
              y: elevation.ambient.y * 0.7
            )

          RoundedRectangle(cornerRadius: 11, style: .continuous)
            .fill(theme.ink.primary.color)
            .frame(width: 42, height: 25)
            .overlay {
              HStack(spacing: 9) {
                Capsule()
                  .fill(theme.surfaces.canvasOpaque.color)
                  .frame(width: 5, height: blinking ? 1.5 : (isTyping ? 9.5 : 7.5))
                Capsule()
                  .fill(theme.surfaces.canvasOpaque.color)
                  .frame(width: 5, height: blinking ? 1.5 : (isTyping ? 9.5 : 7.5))
              }
              .offset(y: isTyping ? -1 : 0)
            }
        }
      }
      .offset(y: breathing ? -3.5 : 3.5)
    }
  }

  // MARK: - 2. Aura Orb (1:1 Match with Dock Blue-Indigo Gradient Sphere)

  private var auraOrbBody: some View {
    let colors = ForgeBotMascotStyle.auraOrb.signatureColors
    return ZStack {
      Circle()
        .fill(
          RadialGradient(
            colors: [
              colors.primary.color.opacity(theme.isDark ? 0.28 : 0.18),
              colors.secondary.color.opacity(theme.isDark ? 0.10 : 0.06),
              .clear,
            ],
            center: .center,
            startRadius: 10,
            endRadius: 48
          )
        )
        .frame(width: 96, height: 96)
        .scaleEffect(isTyping ? 1.12 : (breathing ? 1.06 : 0.94))

      ZStack {
        Circle()
          .fill(
            LinearGradient(
              colors: [colors.primary.color, colors.secondary.color],
              startPoint: .topLeading,
              endPoint: .bottomTrailing
            )
          )
          .frame(width: 54, height: 54)
          .overlay {
            Circle()
              .fill(
                RadialGradient(
                  colors: [Color.white.opacity(0.42), .clear],
                  center: .topLeading,
                  startRadius: 2,
                  endRadius: 28
                )
              )
          }
          .shadow(color: colors.primary.color.opacity(0.32), radius: 12, y: 5)

        HStack(spacing: 8) {
          Capsule()
            .fill(Color.white.opacity(0.95))
            .frame(width: 4.5, height: blinking ? 1.5 : (isTyping ? 10 : 8))
          Capsule()
            .fill(Color.white.opacity(0.95))
            .frame(width: 4.5, height: blinking ? 1.5 : (isTyping ? 10 : 8))
        }
        .offset(y: isTyping ? -1.5 : 0.5)
      }
      .offset(y: breathing ? -2.5 : 2.5)
    }
  }

  // MARK: - 3. Pulse Wave (1:1 Match with Dock Cyan-Blue Rings)

  private var pulseWaveBody: some View {
    let colors = ForgeBotMascotStyle.pulseWave.signatureColors
    return ZStack {
      Circle()
        .strokeBorder(colors.secondary.color.opacity(0.30), lineWidth: 1.5)
        .frame(width: 72, height: 72)
        .scaleEffect(isTyping ? 1.10 : (breathing ? 1.06 : 0.93))

      Circle()
        .strokeBorder(
          AngularGradient(
            colors: [
              colors.primary.color.opacity(0.90),
              colors.secondary.color.opacity(0.20),
              colors.primary.color.opacity(0.90),
            ],
            center: .center
          ),
          lineWidth: 2.5
        )
        .frame(width: 48, height: 48)
        .rotationEffect(.degrees(rotating ? 360 : 0))

      Circle()
        .fill(colors.secondary.color.opacity(0.24))
        .frame(width: 28, height: 28)
        .scaleEffect(breathing ? 1.08 : 0.92)

      Circle()
        .fill(colors.secondary.color)
        .frame(width: isTyping ? 14 : 12, height: isTyping ? 14 : 12)
        .shadow(color: colors.primary.color.opacity(0.55), radius: 8)
    }
  }

  // MARK: - 4. Prism Star (1:1 Match with Dock Violet-Cyan Star)

  private var prismStarBody: some View {
    let colors = ForgeBotMascotStyle.prismStar.signatureColors
    return ZStack {
      Circle()
        .fill(
          RadialGradient(
            colors: [
              colors.primary.color.opacity(theme.isDark ? 0.30 : 0.18),
              colors.secondary.color.opacity(theme.isDark ? 0.10 : 0.06),
              .clear,
            ],
            center: .center,
            startRadius: 6,
            endRadius: 46
          )
        )
        .frame(width: 96, height: 96)
        .scaleEffect(isTyping ? 1.12 : (breathing ? 1.05 : 0.95))

      ForgeFourPointStarShape()
        .fill(
          LinearGradient(
            colors: [colors.primary.color, colors.secondary.color],
            startPoint: .topLeading,
            endPoint: .bottomTrailing
          )
        )
        .frame(width: 54, height: 54)
        .rotationEffect(.degrees(rotating ? 360 : 0))
        .scaleEffect(isTyping ? 1.08 : (breathing ? 1.02 : 0.94))
        .shadow(color: colors.primary.color.opacity(0.35), radius: 12, y: 4)

      ForgeFourPointStarShape()
        .fill(Color.white.opacity(0.92))
        .frame(width: 19, height: 19)
        .rotationEffect(.degrees(rotating ? -180 : 0))
    }
  }

  // MARK: - 5. Jelly Buddy (1:1 Match with Dock Amber-Peach Pillow)

  private var jellyBuddyBody: some View {
    let colors = ForgeBotMascotStyle.jellyBuddy.signatureColors
    let faceInk = ForgeColorSpec(hex: 0x241A14, alpha: 0.90).color
    return ZStack {
      Circle()
        .fill(
          RadialGradient(
            colors: [
              colors.primary.color.opacity(theme.isDark ? 0.26 : 0.16),
              .clear,
            ],
            center: .center,
            startRadius: 8,
            endRadius: 46
          )
        )
        .frame(width: 96, height: 96)
        .scaleEffect(isTyping ? 1.1 : (breathing ? 1.04 : 0.95))

      ZStack {
        RoundedRectangle(cornerRadius: 26, style: .continuous)
          .fill(
            LinearGradient(
              colors: [colors.primary.color.opacity(0.92), colors.secondary.color.opacity(0.96)],
              startPoint: .topLeading,
              endPoint: .bottomTrailing
            )
          )
          .frame(width: breathing ? 60 : 56, height: breathing ? 48 : 51)
          .overlay {
            RoundedRectangle(cornerRadius: 26, style: .continuous)
              .fill(
                RadialGradient(
                  colors: [Color.white.opacity(0.36), .clear],
                  center: .topLeading,
                  startRadius: 2,
                  endRadius: 28
                )
              )
          }
          .shadow(color: colors.primary.color.opacity(0.30), radius: 12, y: 5)

        VStack(spacing: 5) {
          HStack(spacing: 12) {
            Capsule()
              .fill(faceInk)
              .frame(width: 5, height: blinking ? 1.5 : (isTyping ? 8 : 6.5))
            Capsule()
              .fill(faceInk)
              .frame(width: 5, height: blinking ? 1.5 : (isTyping ? 8 : 6.5))
          }
          ForgeSmileArcShape()
            .stroke(
              faceInk,
              style: StrokeStyle(lineWidth: 2.2, lineCap: .round)
            )
            .frame(width: isTyping ? 14 : 11, height: 5)
        }
        .offset(y: isTyping ? -1 : 1)
      }
      .offset(y: breathing ? -3 : 2)
    }
  }

  // MARK: - 6. Pixel Cat (Rose-Coral Cyber Cat with Ear Twitch & Blinking OLED Eyes)

  private var pixelCatBody: some View {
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

  private var mechOwlBody: some View {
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
            owlLensEye(colors: colors)
            owlLensEye(colors: colors)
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

  private func owlLensEye(colors: (primary: ForgeColorSpec, secondary: ForgeColorSpec)) -> some View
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

  // MARK: - 8. Orbit Atom (Dual Tilted Cyan-Mint Electron Orbits + Luminous Core)

  private var orbitAtomBody: some View {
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

  private var cloudSpriteBody: some View {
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

  private var flameCoreBody: some View {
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

private struct ForgeFourPointStarShape: Shape {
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

private struct ForgeSmileArcShape: Shape {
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

private struct ForgeCatEarShape: Shape {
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

private struct ForgeDiamondShape: Shape {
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

private struct ForgeCloudShape: Shape {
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

private struct ForgeFlameShape: Shape {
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
