import AppKit

extension ForgeMascotIconRenderer {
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

  static func cloudPath(center: NSPoint, width w: CGFloat, height h: CGFloat)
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

  static func flamePath(center: NSPoint, width w: CGFloat, height h: CGFloat)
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

  static func curvedFourPointStarPath(center: NSPoint, radius r: CGFloat) -> NSBezierPath {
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
