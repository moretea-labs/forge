import AppKit
import Foundation
import SwiftUI

/// Thread-safe Retina NSImage template cache for 24x24 Lucide rounded-stroke vectors.
final class ForgeLucideIconCache: @unchecked Sendable {
  static let shared = ForgeLucideIconCache()

  /// Stroke width in 24x24 Lucide viewBox units (~1.04pt at 13.5pt display size).
  static let defaultStrokeWidth: CGFloat = 1.85

  private let lock = NSLock()
  private var compiledCache: [ForgeLucideIcon: CompiledIcon] = [:]
  private var imageCache: [CacheKey: NSImage] = [:]

  private struct CompiledIcon {
    let strokedPath: CGPath
    let filledPath: CGPath?
  }

  private struct CacheKey: Hashable {
    let icon: ForgeLucideIcon
    let halfPoints: Int
    let filled: Bool
  }

  static func snappedPointSize(_ size: CGFloat) -> CGFloat {
    max(9.0, (size * 2.0).rounded() / 2.0)
  }

  func templateImage(for icon: ForgeLucideIcon, pointSize: CGFloat, filled: Bool = false) -> NSImage
  {
    let snapped = Self.snappedPointSize(pointSize)
    let halfPoints = Int((snapped * 2.0).rounded())
    let key = CacheKey(icon: icon, halfPoints: halfPoints, filled: filled)

    lock.lock()
    if let existing = imageCache[key] {
      lock.unlock()
      return existing
    }
    let compiled = compiledIconLocked(for: icon)
    lock.unlock()

    let renderSize = CGFloat(halfPoints) / 2.0
    let image = NSImage(size: NSSize(width: renderSize, height: renderSize), flipped: true) {
      rect in
      guard let ctx = NSGraphicsContext.current?.cgContext else { return false }
      ctx.saveGState()
      ctx.setShouldAntialias(true)
      ctx.setAllowsAntialiasing(true)
      ctx.scaleBy(x: rect.width / 24.0, y: rect.height / 24.0)

      if filled, icon.supportsFillVariant {
        ctx.addPath(compiled.strokedPath)
        ctx.setFillColor(NSColor.black.cgColor)
        ctx.fillPath()
      } else {
        if let filledPath = compiled.filledPath {
          ctx.addPath(filledPath)
          ctx.setFillColor(NSColor.black.cgColor)
          ctx.fillPath()
        }
        ctx.addPath(compiled.strokedPath)
        ctx.setStrokeColor(NSColor.black.cgColor)
        ctx.setLineWidth(Self.defaultStrokeWidth)
        ctx.setLineCap(.round)
        ctx.setLineJoin(.round)
        ctx.strokePath()
      }

      ctx.restoreGState()
      return true
    }
    image.isTemplate = true

    lock.lock()
    imageCache[key] = image
    lock.unlock()
    return image
  }

  private func compiledIconLocked(for icon: ForgeLucideIcon) -> CompiledIcon {
    if let existing = compiledCache[icon] {
      return existing
    }
    let stroked = CGMutablePath()
    let filled = CGMutablePath()
    var hasFilled = false

    for element in icon.elements {
      switch element {
      case .path(let d):
        ForgeSVGPathParser.append(d: d, to: stroked)
      case .circle(let cx, let cy, let r, let isFilled):
        let rect = CGRect(x: cx - r, y: cy - r, width: r * 2, height: r * 2)
        if isFilled {
          filled.addEllipse(in: rect)
          hasFilled = true
        } else {
          stroked.addEllipse(in: rect)
        }
      case .rect(let x, let y, let width, let height, let rx, let ry):
        let rect = CGRect(x: x, y: y, width: width, height: height)
        if rx > 0 || ry > 0 {
          stroked.addRoundedRect(
            in: rect, cornerWidth: min(rx, width / 2), cornerHeight: min(ry, height / 2))
        } else {
          stroked.addRect(rect)
        }
      case .line(let x1, let y1, let x2, let y2):
        stroked.move(to: CGPoint(x: x1, y: y1))
        stroked.addLine(to: CGPoint(x: x2, y: y2))
      case .polyline(let points):
        if let first = points.first {
          stroked.move(to: CGPoint(x: first.0, y: first.1))
          for pt in points.dropFirst() {
            stroked.addLine(to: CGPoint(x: pt.0, y: pt.1))
          }
        }
      case .polygon(let points):
        if let first = points.first {
          stroked.move(to: CGPoint(x: first.0, y: first.1))
          for pt in points.dropFirst() {
            stroked.addLine(to: CGPoint(x: pt.0, y: pt.1))
          }
          stroked.closeSubpath()
        }
      }
    }

    let result = CompiledIcon(
      strokedPath: stroked.copy() ?? stroked,
      filledPath: hasFilled ? (filled.copy() ?? filled) : nil
    )
    compiledCache[icon] = result
    return result
  }
}
