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
  static func renderMenuBarIcon(
    style: ForgeBotMascotStyle,
    running: Bool,
    frame: Int
  ) -> NSImage {
    let size = NSSize(width: 18, height: 18)
    let image = NSImage(size: size, flipped: false) { rect in
      NSColor.labelColor.setStroke()
      NSColor.labelColor.setFill()
      let center = NSPoint(x: rect.midX, y: rect.midY)

      if running {
        let startAngle = CGFloat(frame) * -45.0
        let arc = NSBezierPath()
        arc.lineWidth = 1.6
        arc.lineCapStyle = .round
        arc.appendArc(
          withCenter: center,
          radius: 7.0,
          startAngle: startAngle,
          endAngle: startAngle + 225.0,
          clockwise: false
        )
        arc.stroke()
      }

      switch style {
      case .classicBot:
        let s: CGFloat = running ? 0.68 : 1.0
        let w: CGFloat = 11.6 * s
        let h: CGFloat = 8.4 * s
        let yShift: CGFloat = -1.0 * s
        let head = NSBezierPath(
          roundedRect: NSRect(
            x: center.x - w / 2, y: center.y - h / 2 + yShift, width: w, height: h),
          xRadius: 2.8 * s,
          yRadius: 2.8 * s
        )
        head.lineWidth = running ? 1.2 : 1.45
        head.stroke()
        let stem = NSBezierPath()
        stem.move(to: NSPoint(x: center.x, y: center.y + h / 2 + yShift))
        stem.line(to: NSPoint(x: center.x, y: center.y + h / 2 + yShift + 1.5 * s))
        stem.lineWidth = 1.2
        stem.stroke()
        let tip: CGFloat = 2.4 * s
        NSBezierPath(
          ovalIn: NSRect(
            x: center.x - tip / 2, y: center.y + h / 2 + yShift + 1.2 * s, width: tip, height: tip)
        ).fill()
        let ew: CGFloat = 1.6 * s
        let eh: CGFloat = 2.6 * s
        let dx: CGFloat = 2.3 * s
        NSBezierPath(
          roundedRect: NSRect(
            x: center.x - dx - ew / 2, y: center.y - eh / 2 + yShift, width: ew, height: eh),
          xRadius: 0.8, yRadius: 0.8
        ).fill()
        NSBezierPath(
          roundedRect: NSRect(
            x: center.x + dx - ew / 2, y: center.y - eh / 2 + yShift, width: ew, height: eh),
          xRadius: 0.8, yRadius: 0.8
        ).fill()

      case .auraOrb:
        if !running {
          let orb = NSBezierPath(
            ovalIn: NSRect(x: center.x - 6, y: center.y - 6, width: 12, height: 12))
          orb.lineWidth = 1.45
          orb.stroke()
        }
        let ew: CGFloat = running ? 1.3 : 1.6
        let eh: CGFloat = running ? 2.6 : 3.4
        let dx: CGFloat = running ? 1.7 : 2.2
        NSBezierPath(
          roundedRect: NSRect(
            x: center.x - dx - ew / 2, y: center.y - eh / 2, width: ew, height: eh), xRadius: 0.8,
          yRadius: 0.8
        ).fill()
        NSBezierPath(
          roundedRect: NSRect(
            x: center.x + dx - ew / 2, y: center.y - eh / 2, width: ew, height: eh), xRadius: 0.8,
          yRadius: 0.8
        ).fill()

      case .pulseWave:
        if !running {
          let outer = NSBezierPath(
            ovalIn: NSRect(x: center.x - 6.3, y: center.y - 6.3, width: 12.6, height: 12.6))
          outer.lineWidth = 1.2
          outer.stroke()
        }
        let midR: CGFloat = running ? 3.5 : 4.0
        let mid = NSBezierPath(
          ovalIn: NSRect(x: center.x - midR, y: center.y - midR, width: midR * 2, height: midR * 2))
        mid.lineWidth = 1.2
        mid.stroke()
        NSBezierPath(ovalIn: NSRect(x: center.x - 1.6, y: center.y - 1.6, width: 3.2, height: 3.2))
          .fill()

      case .prismStar:
        let star = curvedFourPointStarPath(center: center, radius: running ? 4.4 : 6.4)
        star.fill()

      case .jellyBuddy:
        let r: CGFloat = running ? 4.2 : 5.8
        let body = NSBezierPath(
          roundedRect: NSRect(
            x: center.x - r, y: center.y - r * 0.82, width: r * 2, height: r * 1.68),
          xRadius: r * 0.82,
          yRadius: r * 0.82
        )
        body.lineWidth = 1.35
        body.stroke()
        let dotR: CGFloat = running ? 0.75 : 0.95
        let dx: CGFloat = r * 0.38
        NSBezierPath(
          ovalIn: NSRect(
            x: center.x - dx - dotR, y: center.y + 0.4, width: dotR * 2, height: dotR * 2)
        ).fill()
        NSBezierPath(
          ovalIn: NSRect(
            x: center.x + dx - dotR, y: center.y + 0.4, width: dotR * 2, height: dotR * 2)
        ).fill()
        let smile = NSBezierPath()
        smile.lineWidth = 1.15
        smile.lineCapStyle = .round
        smile.move(to: NSPoint(x: center.x - r * 0.28, y: center.y - r * 0.18))
        smile.curve(
          to: NSPoint(x: center.x + r * 0.28, y: center.y - r * 0.18),
          controlPoint1: NSPoint(x: center.x - r * 0.10, y: center.y - r * 0.42),
          controlPoint2: NSPoint(x: center.x + r * 0.10, y: center.y - r * 0.42)
        )
        smile.stroke()

      case .pixelCat:
        let s: CGFloat = running ? 0.72 : 1.0
        let w: CGFloat = 11.2 * s
        let h: CGFloat = 8.4 * s
        let yShift: CGFloat = -1.0 * s
        let head = NSBezierPath(
          roundedRect: NSRect(
            x: center.x - w / 2, y: center.y - h / 2 + yShift, width: w, height: h),
          xRadius: 3.4 * s, yRadius: 3.4 * s
        )
        head.lineWidth = running ? 1.15 : 1.35
        head.stroke()
        for sign in [-1.0, 1.0] as [CGFloat] {
          let ear = NSBezierPath()
          ear.move(
            to: NSPoint(x: center.x + sign * 3.8 * s, y: center.y + h / 2 + yShift + 2.6 * s))
          ear.line(to: NSPoint(x: center.x + sign * 1.4 * s, y: center.y + h / 2 + yShift))
          ear.line(
            to: NSPoint(x: center.x + sign * 4.8 * s, y: center.y + h / 2 + yShift - 0.8 * s))
          ear.close()
          ear.fill()
        }
        for sign in [-1.0, 1.0] as [CGFloat] {
          NSBezierPath(
            ovalIn: NSRect(
              x: center.x + sign * 2.2 * s - 0.9 * s, y: center.y + yShift - 0.4 * s,
              width: 1.8 * s, height: 2.2 * s)
          ).fill()
        }

      case .mechOwl:
        let s: CGFloat = running ? 0.72 : 1.0
        let r: CGFloat = 5.4 * s
        let body = NSBezierPath(
          roundedRect: NSRect(
            x: center.x - r, y: center.y - r * 0.9, width: r * 2, height: r * 1.8),
          xRadius: r * 0.78, yRadius: r * 0.78
        )
        body.lineWidth = running ? 1.15 : 1.35
        body.stroke()
        for sign in [-1.0, 1.0] as [CGFloat] {
          let lens = NSBezierPath(
            ovalIn: NSRect(
              x: center.x + sign * 2.1 * s - 1.7 * s, y: center.y - 1.1 * s, width: 3.4 * s,
              height: 3.4 * s)
          )
          lens.lineWidth = 1.1
          lens.stroke()
        }

      case .orbitAtom:
        let s: CGFloat = running ? 0.70 : 1.0
        for angle in [34.0, -34.0] as [CGFloat] {
          NSGraphicsContext.saveGraphicsState()
          let transform = NSAffineTransform()
          transform.translateX(by: center.x, yBy: center.y)
          transform.rotate(byDegrees: angle)
          transform.concat()
          let orbit = NSBezierPath(
            ovalIn: NSRect(x: -6.2 * s, y: -2.5 * s, width: 12.4 * s, height: 5.0 * s))
          orbit.lineWidth = 1.15
          orbit.stroke()
          NSGraphicsContext.restoreGraphicsState()
        }
        NSBezierPath(
          ovalIn: NSRect(
            x: center.x - 1.7 * s, y: center.y - 1.7 * s, width: 3.4 * s, height: 3.4 * s)
        ).fill()

      case .cloudSprite:
        let s: CGFloat = running ? 0.72 : 1.0
        let cloud = cloudPath(center: center, width: 12.4 * s, height: 8.6 * s)
        cloud.lineWidth = running ? 1.15 : 1.35
        cloud.stroke()
        for sign in [-1.0, 1.0] as [CGFloat] {
          NSBezierPath(
            ovalIn: NSRect(
              x: center.x + sign * 2.1 * s - 0.8 * s, y: center.y - 1.4 * s, width: 1.6 * s,
              height: 1.8 * s)
          ).fill()
        }

      case .flameCore:
        let s: CGFloat = running ? 0.72 : 1.0
        let flame = flamePath(center: center, width: 9.8 * s, height: 12.2 * s)
        flame.lineWidth = running ? 1.15 : 1.35
        flame.stroke()
        for sign in [-1.0, 1.0] as [CGFloat] {
          NSBezierPath(
            ovalIn: NSRect(
              x: center.x + sign * 1.7 * s - 0.75 * s, y: center.y - 2.4 * s, width: 1.5 * s,
              height: 2.0 * s)
          ).fill()
        }
      }

      return true
    }
    image.isTemplate = true
    return image
  }

  private static func cloudPath(center: NSPoint, width w: CGFloat, height h: CGFloat)
    -> NSBezierPath
  {
    let originX = center.x - w / 2
    let originY = center.y - h / 2
    let p = NSBezierPath()
    p.appendRoundedRect(
      NSRect(x: originX + w * 0.06, y: originY + h * 0.06, width: w * 0.88, height: h * 0.50),
      xRadius: h * 0.25,
      yRadius: h * 0.25
    )
    p.appendOval(
      in: NSRect(x: originX + w * 0.14, y: originY + h * 0.24, width: w * 0.40, height: h * 0.56))
    p.appendOval(
      in: NSRect(x: originX + w * 0.36, y: originY + h * 0.30, width: w * 0.44, height: h * 0.64))
    p.appendOval(
      in: NSRect(x: originX + w * 0.56, y: originY + h * 0.22, width: w * 0.34, height: h * 0.50))
    return p
  }

  private static func flamePath(center: NSPoint, width w: CGFloat, height h: CGFloat)
    -> NSBezierPath
  {
    let left = center.x - w / 2
    let bottom = center.y - h / 2
    let p = NSBezierPath()
    p.move(to: NSPoint(x: left + w * 0.50, y: bottom + h))
    p.curve(
      to: NSPoint(x: left + w * 0.96, y: bottom + h * 0.36),
      controlPoint1: NSPoint(x: left + w * 0.82, y: bottom + h * 0.78),
      controlPoint2: NSPoint(x: left + w * 0.98, y: bottom + h * 0.56)
    )
    p.curve(
      to: NSPoint(x: left + w * 0.50, y: bottom),
      controlPoint1: NSPoint(x: left + w * 0.95, y: bottom + h * 0.12),
      controlPoint2: NSPoint(x: left + w * 0.74, y: bottom)
    )
    p.curve(
      to: NSPoint(x: left + w * 0.04, y: bottom + h * 0.36),
      controlPoint1: NSPoint(x: left + w * 0.26, y: bottom),
      controlPoint2: NSPoint(x: left + w * 0.05, y: bottom + h * 0.12)
    )
    p.curve(
      to: NSPoint(x: left + w * 0.50, y: bottom + h),
      controlPoint1: NSPoint(x: left + w * 0.02, y: bottom + h * 0.56),
      controlPoint2: NSPoint(x: left + w * 0.18, y: bottom + h * 0.78)
    )
    p.close()
    return p
  }

  private static func curvedFourPointStarPath(center: NSPoint, radius r: CGFloat) -> NSBezierPath {
    let ctrl = r * 0.16
    let p = NSBezierPath()
    p.move(to: NSPoint(x: center.x, y: center.y + r))
    p.curve(
      to: NSPoint(x: center.x + r, y: center.y),
      controlPoint1: NSPoint(x: center.x + ctrl, y: center.y + ctrl),
      controlPoint2: NSPoint(x: center.x + ctrl, y: center.y + ctrl)
    )
    p.curve(
      to: NSPoint(x: center.x, y: center.y - r),
      controlPoint1: NSPoint(x: center.x + ctrl, y: center.y - ctrl),
      controlPoint2: NSPoint(x: center.x + ctrl, y: center.y - ctrl)
    )
    p.curve(
      to: NSPoint(x: center.x - r, y: center.y),
      controlPoint1: NSPoint(x: center.x - ctrl, y: center.y - ctrl),
      controlPoint2: NSPoint(x: center.x - ctrl, y: center.y - ctrl)
    )
    p.curve(
      to: NSPoint(x: center.x, y: center.y + r),
      controlPoint1: NSPoint(x: center.x - ctrl, y: center.y + ctrl),
      controlPoint2: NSPoint(x: center.x - ctrl, y: center.y + ctrl)
    )
    p.close()
    return p
  }
}
