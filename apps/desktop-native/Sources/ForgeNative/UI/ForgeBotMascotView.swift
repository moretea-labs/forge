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
  @Environment(\.forgeTheme) var theme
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

  var isEnergetic: Bool {
    switch resolvedState {
    case .thinking, .localAction, .streaming:
      return true
    case .idle, .listening, .completed, .waitingDecision:
      return false
    }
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
        case .pixelCat: pixelCatBody(breathing: breathing, blinking: blinking)
        case .mechOwl: mechOwlBody(breathing: breathing, blinking: blinking)
        case .orbitAtom: orbitAtomBody(breathing: breathing, rotating: rotating)
        case .cloudSprite: cloudSpriteBody(breathing: breathing, blinking: blinking)
        case .flameCore: flameCoreBody(breathing: breathing, blinking: blinking)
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
}
