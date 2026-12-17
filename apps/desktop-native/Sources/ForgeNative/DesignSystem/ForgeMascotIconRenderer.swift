import AppKit
import SwiftUI

/// Vector renderer keeping macOS Dock Icon and Menu Bar Status Icon 1:1 visually aligned
/// with `ForgeBotMascotView` for every `ForgeBotMascotStyle`.
enum ForgeMascotIconRenderer {
  static func renderDockIcon(style: ForgeBotMascotStyle, isDark: Bool) -> NSImage {
    let size = NSSize(width: 256, height: 256)
    let image = NSImage(size: size, flipped: false) { rect in
      let insetRect = rect.insetBy(dx: 22, dy: 22)
      let squircle = NSBezierPath(roundedRect: insetRect, xRadius: 50, yRadius: 50)

      // Outer shadow
      NSGraphicsContext.saveGraphicsState()
      let shadow = NSShadow()
      shadow.shadowColor = NSColor.black.withAlphaComponent(0.24)
      shadow.shadowBlurRadius = 14
      shadow.shadowOffset = NSSize(width: 0, height: -5)
      shadow.set()
      NSColor(srgbRed: 0.12, green: 0.13, blue: 0.16, alpha: 1.0).setFill()
      squircle.fill()
      NSGraphicsContext.restoreGraphicsState()

      // Interior backdrop + exact mascot silhouette
      NSGraphicsContext.saveGraphicsState()
      squircle.addClip()

      let colors = style.signatureColors
      let primaryNS = colors.primary.nsColor
      let secondaryNS = colors.secondary.nsColor

      let bgTop: NSColor
      let bgBottom: NSColor
      switch style {
      case .classicBot:
        bgTop =
          isDark
          ? NSColor(srgbRed: 0.15, green: 0.17, blue: 0.21, alpha: 1)
          : NSColor(srgbRed: 0.99, green: 0.985, blue: 0.975, alpha: 1)
        bgBottom =
          isDark
          ? NSColor(srgbRed: 0.10, green: 0.11, blue: 0.14, alpha: 1)
          : NSColor(srgbRed: 0.93, green: 0.94, blue: 0.96, alpha: 1)
      case .auraOrb:
        bgTop =
          isDark
          ? NSColor(srgbRed: 0.11, green: 0.13, blue: 0.20, alpha: 1)
          : NSColor(srgbRed: 0.96, green: 0.97, blue: 1.0, alpha: 1)
        bgBottom =
          isDark
          ? NSColor(srgbRed: 0.08, green: 0.09, blue: 0.15, alpha: 1)
          : NSColor(srgbRed: 0.90, green: 0.92, blue: 0.98, alpha: 1)
      case .pulseWave:
        bgTop = NSColor(srgbRed: 0.08, green: 0.14, blue: 0.21, alpha: 1)
        bgBottom = NSColor(srgbRed: 0.05, green: 0.09, blue: 0.14, alpha: 1)
      case .prismStar:
        bgTop = NSColor(srgbRed: 0.14, green: 0.11, blue: 0.22, alpha: 1)
        bgBottom = NSColor(srgbRed: 0.08, green: 0.07, blue: 0.14, alpha: 1)
      case .jellyBuddy:
        bgTop =
          isDark
          ? NSColor(srgbRed: 0.17, green: 0.14, blue: 0.12, alpha: 1)
          : NSColor(srgbRed: 1.0, green: 0.975, blue: 0.945, alpha: 1)
        bgBottom =
          isDark
          ? NSColor(srgbRed: 0.11, green: 0.09, blue: 0.08, alpha: 1)
          : NSColor(srgbRed: 0.97, green: 0.92, blue: 0.86, alpha: 1)
      case .pixelCat:
        bgTop =
          isDark
          ? NSColor(srgbRed: 0.18, green: 0.10, blue: 0.16, alpha: 1)
          : NSColor(srgbRed: 1.0, green: 0.96, blue: 0.98, alpha: 1)
        bgBottom =
          isDark
          ? NSColor(srgbRed: 0.11, green: 0.06, blue: 0.10, alpha: 1)
          : NSColor(srgbRed: 0.98, green: 0.89, blue: 0.93, alpha: 1)
      case .mechOwl:
        bgTop = NSColor(srgbRed: 0.07, green: 0.16, blue: 0.14, alpha: 1)
        bgBottom = NSColor(srgbRed: 0.04, green: 0.10, blue: 0.09, alpha: 1)
      case .orbitAtom:
        bgTop = NSColor(srgbRed: 0.06, green: 0.15, blue: 0.19, alpha: 1)
        bgBottom = NSColor(srgbRed: 0.04, green: 0.09, blue: 0.13, alpha: 1)
      case .cloudSprite:
        bgTop =
          isDark
          ? NSColor(srgbRed: 0.12, green: 0.14, blue: 0.24, alpha: 1)
          : NSColor(srgbRed: 0.95, green: 0.97, blue: 1.0, alpha: 1)
        bgBottom =
          isDark
          ? NSColor(srgbRed: 0.08, green: 0.10, blue: 0.17, alpha: 1)
          : NSColor(srgbRed: 0.88, green: 0.92, blue: 0.99, alpha: 1)
      case .flameCore:
        bgTop = NSColor(srgbRed: 0.21, green: 0.10, blue: 0.07, alpha: 1)
        bgBottom = NSColor(srgbRed: 0.12, green: 0.05, blue: 0.04, alpha: 1)
      }

      if let bgGrad = NSGradient(starting: bgTop, ending: bgBottom) {
        bgGrad.draw(in: insetRect, angle: -90)
      }

      // Soft ambient aura matching ForgeBotMascotView
      if let aura = NSGradient(
        starting: primaryNS.withAlphaComponent(isDark ? 0.28 : 0.18),
        ending: primaryNS.withAlphaComponent(0.0)
      ) {
        aura.draw(
          fromCenter: NSPoint(x: rect.midX, y: rect.midY),
          radius: 12,
          toCenter: NSPoint(x: rect.midX, y: rect.midY),
          radius: 102,
          options: []
        )
      }

      drawDockMascot(
        style: style,
        in: rect,
        isDark: isDark,
        primary: primaryNS,
        secondary: secondaryNS
      )

      NSGraphicsContext.restoreGraphicsState()

      // Subtle inner rim
      NSColor.white.withAlphaComponent(isDark ? 0.18 : 0.72).setStroke()
      squircle.lineWidth = 2.0
      squircle.stroke()
      return true
    }
    image.isTemplate = false
    return image
  }

  private static func drawDockMascot(
    style: ForgeBotMascotStyle,
    in rect: NSRect,
    isDark: Bool,
    primary: NSColor,
    secondary: NSColor
  ) {
    let cx = rect.midX
    let cy = rect.midY

    switch style {
    case .classicBot:
      // Exact match to classicBotBody: stem + glowing blue antenna tip + white/elevated head + dark visor + light eyes
      let stem = NSBezierPath(
        roundedRect: NSRect(x: cx - 3.5, y: cy + 44, width: 7, height: 18),
        xRadius: 3.5,
        yRadius: 3.5
      )
      (isDark
        ? NSColor.white.withAlphaComponent(0.45)
        : NSColor(srgbRed: 0.55, green: 0.58, blue: 0.65, alpha: 0.7)).setFill()
      stem.fill()

      let tip = NSBezierPath(ovalIn: NSRect(x: cx - 10, y: cy + 58, width: 20, height: 20))
      primary.setFill()
      tip.fill()

      let headRect = NSRect(x: cx - 72, y: cy - 58, width: 144, height: 112)
      let head = NSBezierPath(roundedRect: headRect, xRadius: 38, yRadius: 38)
      (isDark
        ? NSColor(srgbRed: 0.19, green: 0.21, blue: 0.26, alpha: 1)
        : NSColor.white).setFill()
      head.fill()
      (isDark
        ? NSColor.white.withAlphaComponent(0.14)
        : NSColor.black.withAlphaComponent(0.09)).setStroke()
      head.lineWidth = 2.5
      head.stroke()

      let visorRect = NSRect(x: cx - 52, y: cy - 32, width: 104, height: 60)
      let visor = NSBezierPath(roundedRect: visorRect, xRadius: 24, yRadius: 24)
      (isDark
        ? NSColor(srgbRed: 0.94, green: 0.95, blue: 0.98, alpha: 1)
        : NSColor(srgbRed: 0.10, green: 0.12, blue: 0.16, alpha: 1)).setFill()
      visor.fill()

      let eyeColor =
        isDark
        ? NSColor(srgbRed: 0.10, green: 0.12, blue: 0.16, alpha: 1)
        : NSColor.white
      eyeColor.setFill()
      NSBezierPath(
        roundedRect: NSRect(x: cx - 25, y: cy - 13, width: 13, height: 26), xRadius: 6.5,
        yRadius: 6.5
      ).fill()
      NSBezierPath(
        roundedRect: NSRect(x: cx + 12, y: cy - 13, width: 13, height: 26), xRadius: 6.5,
        yRadius: 6.5
      ).fill()

    case .auraOrb:
      // Exact match to auraOrbBody: filled blue-indigo gradient sphere + specular top-left highlight + white vertical eyes
      let orbRect = NSRect(x: cx - 64, y: cy - 64, width: 128, height: 128)
      let orb = NSBezierPath(ovalIn: orbRect)
      NSGraphicsContext.saveGraphicsState()
      orb.addClip()
      if let orbGrad = NSGradient(starting: primary, ending: secondary) {
        orbGrad.draw(in: orbRect, angle: -45)
      }
      if let specular = NSGradient(
        starting: NSColor.white.withAlphaComponent(0.45),
        ending: NSColor.white.withAlphaComponent(0.0)
      ) {
        specular.draw(
          fromCenter: NSPoint(x: cx - 22, y: cy + 28),
          radius: 4,
          toCenter: NSPoint(x: cx - 10, y: cy + 16),
          radius: 56,
          options: []
        )
      }
      NSGraphicsContext.restoreGraphicsState()

      NSColor.white.withAlphaComponent(0.95).setFill()
      NSBezierPath(
        roundedRect: NSRect(x: cx - 21, y: cy - 15, width: 12, height: 30), xRadius: 6, yRadius: 6
      ).fill()
      NSBezierPath(
        roundedRect: NSRect(x: cx + 9, y: cy - 15, width: 12, height: 30), xRadius: 6, yRadius: 6
      ).fill()

    case .pulseWave:
      // Exact match to pulseWaveBody: concentric cyan-blue rings + soft center glow + solid core
      let outer = NSBezierPath(ovalIn: NSRect(x: cx - 72, y: cy - 72, width: 144, height: 144))
      secondary.withAlphaComponent(0.32).setStroke()
      outer.lineWidth = 4
      outer.stroke()

      let mid = NSBezierPath(ovalIn: NSRect(x: cx - 48, y: cy - 48, width: 96, height: 96))
      primary.withAlphaComponent(0.85).setStroke()
      mid.lineWidth = 6
      mid.stroke()

      let innerFill = NSBezierPath(ovalIn: NSRect(x: cx - 28, y: cy - 28, width: 56, height: 56))
      secondary.withAlphaComponent(0.28).setFill()
      innerFill.fill()

      let core = NSBezierPath(ovalIn: NSRect(x: cx - 14, y: cy - 14, width: 28, height: 28))
      secondary.setFill()
      core.fill()

    case .prismStar:
      // Exact match to prismStarBody: curved 4-point violet-cyan star + white inner star
      let outerStar = curvedFourPointStarPath(center: NSPoint(x: cx, y: cy), radius: 74)
      NSGraphicsContext.saveGraphicsState()
      outerStar.addClip()
      if let starGrad = NSGradient(starting: primary, ending: secondary) {
        starGrad.draw(in: NSRect(x: cx - 74, y: cy - 74, width: 148, height: 148), angle: -45)
      }
      NSGraphicsContext.restoreGraphicsState()

      let innerStar = curvedFourPointStarPath(center: NSPoint(x: cx, y: cy), radius: 26)
      NSColor.white.withAlphaComponent(0.92).setFill()
      innerStar.fill()

    case .jellyBuddy:
      // Exact match to jellyBuddyBody: warm amber-peach pillow + two dark eyes + smile arc
      let bodyRect = NSRect(x: cx - 68, y: cy - 56, width: 136, height: 112)
      let body = NSBezierPath(roundedRect: bodyRect, xRadius: 56, yRadius: 52)
      NSGraphicsContext.saveGraphicsState()
      body.addClip()
      if let bodyGrad = NSGradient(
        starting: primary.withAlphaComponent(0.92),
        ending: secondary.withAlphaComponent(0.96)
      ) {
        bodyGrad.draw(in: bodyRect, angle: -55)
      }
      if let sheen = NSGradient(
        starting: NSColor.white.withAlphaComponent(0.36),
        ending: NSColor.white.withAlphaComponent(0.0)
      ) {
        sheen.draw(
          fromCenter: NSPoint(x: cx - 20, y: cy + 28),
          radius: 4,
          toCenter: NSPoint(x: cx - 10, y: cy + 16),
          radius: 56,
          options: []
        )
      }
      NSGraphicsContext.restoreGraphicsState()

      let faceInk = NSColor(srgbRed: 0.14, green: 0.10, blue: 0.08, alpha: 0.90)
      faceInk.setFill()
      faceInk.setStroke()
      NSBezierPath(
        roundedRect: NSRect(x: cx - 26, y: cy + 2, width: 12, height: 18), xRadius: 6, yRadius: 6
      ).fill()
      NSBezierPath(
        roundedRect: NSRect(x: cx + 14, y: cy + 2, width: 12, height: 18), xRadius: 6, yRadius: 6
      ).fill()

      let smile = NSBezierPath()
      smile.lineWidth = 5.5
      smile.lineCapStyle = .round
      smile.move(to: NSPoint(x: cx - 16, y: cy - 10))
      smile.curve(
        to: NSPoint(x: cx + 16, y: cy - 10),
        controlPoint1: NSPoint(x: cx - 6, y: cy - 22),
        controlPoint2: NSPoint(x: cx + 6, y: cy - 22)
      )
      smile.stroke()

    case .pixelCat:
      // Rose-coral cat ears + rounded head + dark visor + white eyes + coral nose
      let leftEar = NSBezierPath()
      leftEar.move(to: NSPoint(x: cx - 48, y: cy + 72))
      leftEar.line(to: NSPoint(x: cx - 18, y: cy + 36))
      leftEar.line(to: NSPoint(x: cx - 58, y: cy + 28))
      leftEar.close()
      primary.setFill()
      leftEar.fill()

      let rightEar = NSBezierPath()
      rightEar.move(to: NSPoint(x: cx + 48, y: cy + 72))
      rightEar.line(to: NSPoint(x: cx + 58, y: cy + 28))
      rightEar.line(to: NSPoint(x: cx + 18, y: cy + 36))
      rightEar.close()
      primary.setFill()
      rightEar.fill()

      let headRect = NSRect(x: cx - 68, y: cy - 54, width: 136, height: 108)
      let head = NSBezierPath(roundedRect: headRect, xRadius: 48, yRadius: 46)
      NSGraphicsContext.saveGraphicsState()
      head.addClip()
      if let grad = NSGradient(starting: primary, ending: secondary) {
        grad.draw(in: headRect, angle: -45)
      }
      NSGraphicsContext.restoreGraphicsState()

      let visor = NSBezierPath(
        roundedRect: NSRect(x: cx - 52, y: cy - 32, width: 104, height: 64), xRadius: 28,
        yRadius: 28
      )
      NSColor(srgbRed: 0.11, green: 0.07, blue: 0.13, alpha: 0.94).setFill()
      visor.fill()

      NSColor.white.withAlphaComponent(0.96).setFill()
      NSBezierPath(
        roundedRect: NSRect(x: cx - 26, y: cy - 6, width: 12, height: 22), xRadius: 6, yRadius: 6
      ).fill()
      NSBezierPath(
        roundedRect: NSRect(x: cx + 14, y: cy - 6, width: 12, height: 22), xRadius: 6, yRadius: 6
      ).fill()
      secondary.setFill()
      NSBezierPath(ovalIn: NSRect(x: cx - 6, y: cy - 20, width: 12, height: 8)).fill()

    case .mechOwl:
      // Emerald-teal owl body + dark mask + twin circular optical lenses + gold beak
      let bodyRect = NSRect(x: cx - 64, y: cy - 60, width: 128, height: 120)
      let body = NSBezierPath(roundedRect: bodyRect, xRadius: 52, yRadius: 52)
      NSGraphicsContext.saveGraphicsState()
      body.addClip()
      if let grad = NSGradient(starting: primary, ending: secondary) {
        grad.draw(in: bodyRect, angle: -45)
      }
      NSGraphicsContext.restoreGraphicsState()

      let mask = NSBezierPath(
        roundedRect: NSRect(x: cx - 52, y: cy - 38, width: 104, height: 76), xRadius: 34,
        yRadius: 34
      )
      NSColor(srgbRed: 0.06, green: 0.15, blue: 0.13, alpha: 0.96).setFill()
      mask.fill()

      for offsetX in [-22.0, 22.0] as [CGFloat] {
        let ring = NSBezierPath(
          ovalIn: NSRect(x: cx + offsetX - 18, y: cy - 12, width: 36, height: 36))
        secondary.setStroke()
        ring.lineWidth = 4.5
        ring.stroke()
        NSColor.white.withAlphaComponent(0.95).setFill()
        NSBezierPath(ovalIn: NSRect(x: cx + offsetX - 9, y: cy - 3, width: 18, height: 18)).fill()
        NSColor(srgbRed: 0.04, green: 0.10, blue: 0.09, alpha: 1).setFill()
        NSBezierPath(ovalIn: NSRect(x: cx + offsetX - 4.5, y: cy + 1.5, width: 9, height: 9)).fill()
      }
      let beak = NSBezierPath()
      beak.move(to: NSPoint(x: cx, y: cy - 12))
      beak.line(to: NSPoint(x: cx + 9, y: cy - 22))
      beak.line(to: NSPoint(x: cx, y: cy - 31))
      beak.line(to: NSPoint(x: cx - 9, y: cy - 22))
      beak.close()
      NSColor(srgbRed: 0.98, green: 0.75, blue: 0.14, alpha: 1).setFill()
      beak.fill()

    case .orbitAtom:
      // Dual tilted ellipses + glowing nucleus
      for (angle, strokeColor) in [(34.0, primary), (-34.0, secondary)] as [(CGFloat, NSColor)] {
        NSGraphicsContext.saveGraphicsState()
        let transform = NSAffineTransform()
        transform.translateX(by: cx, yBy: cy)
        transform.rotate(byDegrees: angle)
        transform.concat()
        let orbit = NSBezierPath(ovalIn: NSRect(x: -74, y: -30, width: 148, height: 60))
        strokeColor.withAlphaComponent(0.85).setStroke()
        orbit.lineWidth = 5.0
        orbit.stroke()
        strokeColor.setFill()
        NSBezierPath(ovalIn: NSRect(x: 66, y: -8, width: 16, height: 16)).fill()
        NSGraphicsContext.restoreGraphicsState()
      }
      let coreRect = NSRect(x: cx - 22, y: cy - 22, width: 44, height: 44)
      let core = NSBezierPath(ovalIn: coreRect)
      NSGraphicsContext.saveGraphicsState()
      core.addClip()
      if let grad = NSGradient(starting: primary, ending: secondary) {
        grad.draw(in: coreRect, angle: -45)
      }
      NSGraphicsContext.restoreGraphicsState()

    case .cloudSprite:
      // Sculpted cloud + twin dark eyes + rosy cheeks
      let cloud = cloudPath(center: NSPoint(x: cx, y: cy), width: 148, height: 100)
      NSGraphicsContext.saveGraphicsState()
      cloud.addClip()
      if let grad = NSGradient(starting: NSColor.white, ending: secondary.withAlphaComponent(0.88))
      {
        grad.draw(in: NSRect(x: cx - 74, y: cy - 50, width: 148, height: 100), angle: -90)
      }
      NSGraphicsContext.restoreGraphicsState()
      primary.withAlphaComponent(0.45).setStroke()
      cloud.lineWidth = 2.5
      cloud.stroke()

      NSColor(srgbRed: 0.12, green: 0.15, blue: 0.25, alpha: 0.90).setFill()
      NSBezierPath(
        roundedRect: NSRect(x: cx - 22, y: cy - 18, width: 11, height: 18), xRadius: 5.5,
        yRadius: 5.5
      ).fill()
      NSBezierPath(
        roundedRect: NSRect(x: cx + 11, y: cy - 18, width: 11, height: 18), xRadius: 5.5,
        yRadius: 5.5
      ).fill()
      NSColor(srgbRed: 0.96, green: 0.45, blue: 0.71, alpha: 0.65).setFill()
      NSBezierPath(ovalIn: NSRect(x: cx - 38, y: cy - 16, width: 11, height: 11)).fill()
      NSBezierPath(ovalIn: NSRect(x: cx + 27, y: cy - 16, width: 11, height: 11)).fill()

    case .flameCore:
      // Sculpted Forge flame + bright inner core + dark ember eyes
      let outerFlame = flamePath(center: NSPoint(x: cx, y: cy), width: 116, height: 140)
      NSGraphicsContext.saveGraphicsState()
      outerFlame.addClip()
      if let grad = NSGradient(
        colors: [NSColor(srgbRed: 0.98, green: 0.75, blue: 0.14, alpha: 1), primary, secondary]
      ) {
        grad.draw(in: NSRect(x: cx - 58, y: cy - 70, width: 116, height: 140), angle: -90)
      }
      NSGraphicsContext.restoreGraphicsState()

      let innerFlame = flamePath(center: NSPoint(x: cx, y: cy - 22), width: 64, height: 78)
      NSColor.white.withAlphaComponent(0.38).setFill()
      innerFlame.fill()

      NSColor(srgbRed: 0.17, green: 0.07, blue: 0.04, alpha: 0.92).setFill()
      NSBezierPath(
        roundedRect: NSRect(x: cx - 20, y: cy - 34, width: 11, height: 19), xRadius: 5.5,
        yRadius: 5.5
      ).fill()
      NSBezierPath(
        roundedRect: NSRect(x: cx + 9, y: cy - 34, width: 11, height: 19), xRadius: 5.5,
        yRadius: 5.5
      ).fill()
    }
  }

  /// Renders an 18x18 macOS template Menu Bar icon using the exact same silhouette as `ForgeBotMascotView`.
}
