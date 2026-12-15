import AppKit
import Foundation
import SwiftUI

/// Optical icon-to-text sizing and alignment contract calibrated on Leafspan's HorizontalRhythm
/// (icon ~1.04x label size, fixed optical icon box, rounded Lucide 24x24 stroke geometry).
enum ForgeRhythm {
  static let navIconSize: CGFloat = 13.5
  static let navIconBox: CGFloat = 16.0
  static let navTextSize: CGFloat = 13.0
  static let navIconTextGap: CGFloat = 8.0
  static let navRowHeight: CGFloat = 30.0

  static let toolbarIconSize: CGFloat = 14.5
  static let toolbarTarget: CGFloat = 28.0

  static let compactIconSize: CGFloat = 12.5
  static let compactTextSize: CGFloat = 12.0
  static let chevronSize: CGFloat = 10.0

  static let gridBadgeBox: CGFloat = 36.0
  static let gridBadgeIconSize: CGFloat = 16.0
}

/// Curated Lucide Icons 24x24 rounded-stroke vector icon set (ISC License, lucide.dev).
/// Rendered via CoreGraphics into cached Retina NSImage templates (`isTemplate = true`) with
/// `.round` caps and joins so icons sit softly and cohesively beside SF Pro / PingFang SC text.
enum ForgeLucideIcon: String, CaseIterable, Hashable, Sendable {
  case sparkles
  case activity
  case network
  case inbox
  case folder
  case bookOpen
  case cube
  case barChart
  case settings
  case panelLeft
  case panelLeftOpen
  case panelLeftClose
  case panelRight
  case search
  case squarePen
  case plus
  case ellipsis
  case rotateCw
  case chevronLeft
  case chevronRight
  case chevronDown
  case chevronUp
  case zap
  case x
  case trash2
  case pencil
  case check
  case copy
  case arrowUp
  case arrowRight
  case arrowUpRight
  case externalLink
  case clock
  case slidersHorizontal
  case cpu
  case lock
  case shieldCheck
  case hardDrive
  case heartPulse
  case mic
  case play
  case fileText
  case code2
  case image
  case globe
  case info
  case bubble
  case eye
  case eyeOff
  case square
  case alertTriangle
  case checkCircle
  case circle
  case layoutGrid
  case layers
  case cornerUpLeft
  case cornerDownRight
  case lightbulb
  case key

  static func fromSystemName(_ symbol: String) -> ForgeLucideIcon? {
    switch symbol {
    case "sparkles", "sparkle", "wand.and.stars": return .sparkles
    case "waveform.path.ecg": return .activity
    case "point.3.connected.trianglepath.dotted": return .network
    case "tray", "tray.full": return .inbox
    case "folder", "folder.fill": return .folder
    case "books.vertical", "book", "book.closed.fill": return .bookOpen
    case "puzzlepiece.extension", "puzzlepiece.extension.fill": return .cube
    case "square.stack.3d.up": return .layers
    case "square.grid.2x2", "square.grid.2x2.fill": return .layoutGrid
    case "chart.bar", "chart.bar.fill": return .barChart
    case "gearshape", "gear": return .settings
    case "sidebar.left": return .panelLeft
    case "sidebar.right": return .panelRight
    case "magnifyingglass": return .search
    case "square.and.pencil": return .squarePen
    case "plus": return .plus
    case "ellipsis", "ellipsis.circle": return .ellipsis
    case "arrow.clockwise": return .rotateCw
    case "chevron.left": return .chevronLeft
    case "chevron.right": return .chevronRight
    case "chevron.down": return .chevronDown
    case "chevron.up": return .chevronUp
    case "bolt", "bolt.fill", "bolt.horizontal": return .zap
    case "checkmark.circle", "checkmark.circle.fill": return .checkCircle
    case "circle": return .circle
    case "exclamationmark.triangle", "exclamationmark.triangle.fill": return .alertTriangle
    case "lightbulb", "lightbulb.fill": return .lightbulb
    case "xmark", "xmark.circle.fill": return .x
    case "trash": return .trash2
    case "pencil": return .pencil
    case "checkmark": return .check
    case "doc.on.doc": return .copy
    case "arrow.up": return .arrowUp
    case "arrow.right": return .arrowRight
    case "arrow.up.right": return .arrowUpRight
    case "arrow.up.forward.square", "arrow.up.right.square", "arrow.up.forward.app":
      return .externalLink
    case "arrow.turn.left.up": return .cornerUpLeft
    case "arrow.turn.down.right": return .cornerDownRight
    case "clock", "clock.arrow.circlepath": return .clock
    case "slider.horizontal.3": return .slidersHorizontal
    case "cpu": return .cpu
    case "key": return .key
    case "lock": return .lock
    case "checkmark.shield": return .shieldCheck
    case "externaldrive": return .hardDrive
    case "stethoscope": return .heartPulse
    case "mic", "mic.fill": return .mic
    case "play", "play.fill": return .play
    case "stop.fill", "square": return .square
    case "doc.text", "doc.plaintext": return .fileText
    case "chevron.left.forwardslash.chevron.right": return .code2
    case "photo", "photo.on.rectangle": return .image
    case "globe": return .globe
    case "info.circle": return .info
    case "bubble.left", "bubble.left.and.bubble.right": return .bubble
    case "eye": return .eye
    case "eye.slash": return .eyeOff
    default: return nil
    }
  }

  enum Element: Sendable {
    case path(String)
    case circle(cx: CGFloat, cy: CGFloat, r: CGFloat, filled: Bool)
    case rect(x: CGFloat, y: CGFloat, width: CGFloat, height: CGFloat, rx: CGFloat, ry: CGFloat)
    case line(x1: CGFloat, y1: CGFloat, x2: CGFloat, y2: CGFloat)
    case polyline([(CGFloat, CGFloat)])
    case polygon([(CGFloat, CGFloat)])
  }

  var supportsFillVariant: Bool {
    self == .square
  }

  var opticalSizeDelta: CGFloat {
    switch self {
    case .chevronLeft, .chevronRight, .chevronDown, .chevronUp:
      return -1.0
    case .x, .plus, .zap, .alertTriangle, .cornerUpLeft, .cornerDownRight:
      return -0.5
    case .code2, .ellipsis, .slidersHorizontal:
      return 0.5
    default:
      return 0.0
    }
  }

  var opticalVerticalOffset: CGFloat {
    switch self {
    case .alertTriangle:
      return -0.5
    default:
      return 0.0
    }
  }

  static func opticalSize(for icon: ForgeLucideIcon, base: CGFloat) -> CGFloat {
    let delta: CGFloat
    if base <= 11.0
      && (icon == .chevronLeft || icon == .chevronRight || icon == .chevronDown
        || icon == .chevronUp)
    {
      delta = 0.0
    } else {
      delta = icon.opticalSizeDelta
    }
    return max(9.0, ((base + delta) * 2.0).rounded() / 2.0)
  }

  /// 24x24 SVG stroke primitives (ISC lucide-react v0.468.0).
  var elements: [Element] {
    switch self {
    case .sparkles:
      return [
        .path(
          "M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 0.963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 0.964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"
        ),
        .path("M20 3v4"),
        .path("M22 5h-4"),
        .path("M4 17v2"),
        .path("M5 18H3"),
      ]
    case .activity:
      return [
        .path(
          "M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2"
        )
      ]
    case .network:
      return [
        .rect(x: 16, y: 16, width: 6, height: 6, rx: 1, ry: 1),
        .rect(x: 2, y: 16, width: 6, height: 6, rx: 1, ry: 1),
        .rect(x: 9, y: 2, width: 6, height: 6, rx: 1, ry: 1),
        .path("M5 16v-3a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v3"),
        .path("M12 12V8"),
      ]
    case .inbox:
      return [
        .polyline([(22, 12), (16, 12), (14, 15), (10, 15), (8, 12), (2, 12)]),
        .path(
          "M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"
        ),
      ]
    case .folder:
      return [
        .path(
          "M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"
        )
      ]
    case .bookOpen:
      return [
        .path("M12 7v14"),
        .path(
          "M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z"
        ),
      ]
    case .cube:
      return [
        .path(
          "M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"
        ),
        .path("m3.3 7 8.7 5 8.7-5"),
        .path("M12 22V12"),
      ]
    case .barChart:
      return [
        .path("M3 3v16a2 2 0 0 0 2 2h16"),
        .path("M18 17V9"),
        .path("M13 17V5"),
        .path("M8 17v-3"),
      ]
    case .settings:
      return [
        .path(
          "M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 0.73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 0.73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"
        ),
        .circle(cx: 12, cy: 12, r: 3, filled: false),
      ]
    case .panelLeft:
      return [
        .rect(x: 2.75, y: 3.5, width: 18.5, height: 17, rx: 4.5, ry: 4.5),
        .path("M9.25 3.5v17"),
      ]
    case .panelLeftOpen:
      // Collapsed state -> click to expand: narrow rail + outward chevron
      return [
        .rect(x: 2.75, y: 3.5, width: 18.5, height: 17, rx: 4.5, ry: 4.5),
        .path("M7.25 3.5v17"),
        .path("m12 9 3 3-3 3"),
      ]
    case .panelLeftClose:
      // Expanded state -> click to collapse: wider active rail + inner bar + inward chevron
      return [
        .rect(x: 2.75, y: 3.5, width: 18.5, height: 17, rx: 4.5, ry: 4.5),
        .path("M9.75 3.5v17"),
        .path("M6.25 8v8"),
        .path("m16.5 9-3 3 3 3"),
      ]
    case .panelRight:
      return [
        .rect(x: 2.75, y: 3.5, width: 18.5, height: 17, rx: 4.5, ry: 4.5),
        .path("M14.75 3.5v17"),
      ]
    case .search:
      return [
        .circle(cx: 11, cy: 11, r: 8, filled: false),
        .path("m21 21-4.3-4.3"),
      ]
    case .squarePen:
      return [
        .path("M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"),
        .path(
          "M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 0.506-.852z"
        ),
      ]
    case .plus:
      return [
        .path("M5 12h14"),
        .path("M12 5v14"),
      ]
    case .ellipsis:
      return [
        .circle(cx: 12, cy: 12, r: 1, filled: false),
        .circle(cx: 19, cy: 12, r: 1, filled: false),
        .circle(cx: 5, cy: 12, r: 1, filled: false),
      ]
    case .rotateCw:
      return [
        .path("M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"),
        .path("M21 3v5h-5"),
      ]
    case .chevronLeft:
      return [
        .path("m15 18-6-6 6-6")
      ]
    case .chevronRight:
      return [
        .path("m9 18 6-6-6-6")
      ]
    case .chevronDown:
      return [
        .path("m6 9 6 6 6-6")
      ]
    case .chevronUp:
      return [
        .path("m18 15-6-6-6 6")
      ]
    case .zap:
      return [
        .path(
          "M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 0.86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 0.78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z"
        )
      ]
    case .x:
      return [
        .path("M18 6 6 18"),
        .path("m6 6 12 12"),
      ]
    case .trash2:
      return [
        .path("M3 6h18"),
        .path("M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"),
        .path("M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"),
        .line(x1: 10, y1: 11, x2: 10, y2: 17),
        .line(x1: 14, y1: 11, x2: 14, y2: 17),
      ]
    case .pencil:
      return [
        .path(
          "M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 0.623.622l4.353-1.32a2 2 0 0 0 0.83-.497z"
        ),
        .path("m15 5 4 4"),
      ]
    case .check:
      return [
        .path("M20 6 9 17l-5-5")
      ]
    case .copy:
      return [
        .rect(x: 8, y: 8, width: 14, height: 14, rx: 2, ry: 2),
        .path("M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 0.9 2 2"),
      ]
    case .arrowUp:
      return [
        .path("m5 12 7-7 7 7"),
        .path("M12 19V5"),
      ]
    case .arrowRight:
      return [
        .path("M5 12h14"),
        .path("m12 5 7 7-7 7"),
      ]
    case .arrowUpRight:
      return [
        .path("M7 7h10v10"),
        .path("M7 17 17 7"),
      ]
    case .externalLink:
      return [
        .path("M15 3h6v6"),
        .path("M10 14 21 3"),
        .path("M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"),
      ]
    case .clock:
      return [
        .circle(cx: 12, cy: 12, r: 10, filled: false),
        .polyline([(12, 6), (12, 12), (16, 14)]),
      ]
    case .slidersHorizontal:
      return [
        .line(x1: 21, y1: 4, x2: 14, y2: 4),
        .line(x1: 10, y1: 4, x2: 3, y2: 4),
        .line(x1: 21, y1: 12, x2: 12, y2: 12),
        .line(x1: 8, y1: 12, x2: 3, y2: 12),
        .line(x1: 21, y1: 20, x2: 16, y2: 20),
        .line(x1: 12, y1: 20, x2: 3, y2: 20),
        .line(x1: 14, y1: 2, x2: 14, y2: 6),
        .line(x1: 8, y1: 10, x2: 8, y2: 14),
        .line(x1: 16, y1: 18, x2: 16, y2: 22),
      ]
    case .cpu:
      return [
        .rect(x: 4, y: 4, width: 16, height: 16, rx: 2, ry: 2),
        .rect(x: 9, y: 9, width: 6, height: 6, rx: 1, ry: 1),
        .path("M15 2v2"),
        .path("M15 20v2"),
        .path("M2 15h2"),
        .path("M2 9h2"),
        .path("M20 15h2"),
        .path("M20 9h2"),
        .path("M9 2v2"),
        .path("M9 20v2"),
      ]
    case .lock:
      return [
        .rect(x: 3, y: 11, width: 18, height: 11, rx: 2, ry: 2),
        .path("M7 11V7a5 5 0 0 1 10 0v4"),
      ]
    case .shieldCheck:
      return [
        .path(
          "M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"
        ),
        .path("m9 12 2 2 4-4"),
      ]
    case .hardDrive:
      return [
        .line(x1: 22, y1: 12, x2: 2, y2: 12),
        .path(
          "M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"
        ),
        .line(x1: 6, y1: 16, x2: 6.01, y2: 16),
        .line(x1: 10, y1: 16, x2: 10.01, y2: 16),
      ]
    case .heartPulse:
      return [
        .path(
          "M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 0.5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"
        ),
        .path("M3.22 12H9.5l.5-1 2 4.5 2-7 1.5 3.5h5.27"),
      ]
    case .mic:
      return [
        .path("M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"),
        .path("M19 10v2a7 7 0 0 1-14 0v-2"),
        .line(x1: 12, y1: 19, x2: 12, y2: 22),
      ]
    case .play:
      return [
        .polygon([(6, 3), (20, 12), (6, 21), (6, 3)])
      ]
    case .fileText:
      return [
        .path("M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"),
        .path("M14 2v4a2 2 0 0 0 2 2h4"),
        .path("M10 9H8"),
        .path("M16 13H8"),
        .path("M16 17H8"),
      ]
    case .code2:
      return [
        .path("m18 16 4-4-4-4"),
        .path("m6 8-4 4 4 4"),
        .path("m14.5 4-5 16"),
      ]
    case .image:
      return [
        .rect(x: 3, y: 3, width: 18, height: 18, rx: 2, ry: 2),
        .circle(cx: 9, cy: 9, r: 2, filled: false),
        .path("m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"),
      ]
    case .globe:
      return [
        .circle(cx: 12, cy: 12, r: 10, filled: false),
        .path("M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"),
        .path("M2 12h20"),
      ]
    case .info:
      return [
        .circle(cx: 12, cy: 12, r: 10, filled: false),
        .path("M12 16v-4"),
        .path("M12 8h.01"),
      ]
    case .bubble:
      return [
        .path("M7.9 20A9 9 0 1 0 4 16.1L2 22Z")
      ]
    case .eye:
      return [
        .path(
          "M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 0.696 10.75 10.75 0 0 1-19.876 0"
        ),
        .circle(cx: 12, cy: 12, r: 3, filled: false),
      ]
    case .eyeOff:
      return [
        .path(
          "M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 0.696 10.747 10.747 0 0 1-1.444 2.49"
        ),
        .path("M14.084 14.158a3 3 0 0 1-4.242-4.242"),
        .path(
          "M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143"
        ),
        .path("m2 2 20 20"),
      ]
    case .square:
      return [
        .rect(x: 3, y: 3, width: 18, height: 18, rx: 2, ry: 2)
      ]
    case .alertTriangle:
      return [
        .path("m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"),
        .path("M12 9v4"),
        .path("M12 17h.01"),
      ]
    case .checkCircle:
      return [
        .circle(cx: 12, cy: 12, r: 10, filled: false),
        .path("m9 12 2 2 4-4"),
      ]
    case .circle:
      return [
        .circle(cx: 12, cy: 12, r: 10, filled: false)
      ]
    case .layoutGrid:
      return [
        .rect(x: 3, y: 3, width: 7, height: 7, rx: 1, ry: 1),
        .rect(x: 14, y: 3, width: 7, height: 7, rx: 1, ry: 1),
        .rect(x: 14, y: 14, width: 7, height: 7, rx: 1, ry: 1),
        .rect(x: 3, y: 14, width: 7, height: 7, rx: 1, ry: 1),
      ]
    case .layers:
      return [
        .path(
          "M12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83z"
        ),
        .path("M2 12a1 1 0 0 0 0.58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 12"),
        .path("M2 17a1 1 0 0 0 0.58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 17"),
      ]
    case .cornerUpLeft:
      return [
        .polyline([(9, 14), (4, 9), (9, 4)]),
        .path("M20 20v-7a4 4 0 0 0-4-4H4"),
      ]
    case .cornerDownRight:
      return [
        .polyline([(15, 10), (20, 15), (15, 20)]),
        .path("M4 4v7a4 4 0 0 0 4 4h12"),
      ]
    case .lightbulb:
      return [
        .path(
          "M15 14c.2-1 0.7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 0.2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5"
        ),
        .path("M9 18h6"),
        .path("M10 22h4"),
      ]
    case .key:
      return [
        .path(
          "M2.586 17.414A2 2 0 0 0 2 18.828V21a1 1 0 0 0 1 1h3a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h1a1 1 0 0 0 1-1v-1a1 1 0 0 1 1-1h.172a2 2 0 0 0 1.414-.586l.814-.814a6.5 6.5 0 1 0-4-4z"
        ),
        .circle(cx: 16.5, cy: 7.5, r: 0.5, filled: true),
      ]
    }
  }
}

/// Renders a crisp Retina-cached Lucide rounded vector icon as a SwiftUI template image
/// with calibrated optical sizing and vertical alignment.
struct ForgeIcon: View {
  let icon: ForgeLucideIcon?
  let fallbackSystemName: String?
  let size: CGFloat
  let filled: Bool

  init(_ icon: ForgeLucideIcon, size: CGFloat = ForgeRhythm.navIconSize, filled: Bool = false) {
    self.icon = icon
    self.fallbackSystemName = nil
    self.size = size
    self.filled = filled
  }

  init(systemName: String, size: CGFloat = ForgeRhythm.navIconSize, filled: Bool = false) {
    self.icon = ForgeLucideIcon.fromSystemName(systemName)
    self.fallbackSystemName = systemName
    self.size = size
    self.filled = filled || systemName == "stop.fill"
  }

  var body: some View {
    if let icon {
      let optical = ForgeLucideIcon.opticalSize(for: icon, base: size)
      Image(
        nsImage: ForgeLucideIconCache.shared.templateImage(
          for: icon,
          pointSize: optical,
          filled: filled && icon.supportsFillVariant
        )
      )
      .renderingMode(.template)
      .interpolation(.high)
      .frame(width: size, height: size, alignment: .center)
      .offset(y: icon.opticalVerticalOffset)
    } else if let fallbackSystemName {
      Image(systemName: fallbackSystemName)
        .font(.system(size: max(9.5, size - 1.0), weight: .regular))
        .frame(width: size, height: size, alignment: .center)
    }
  }
}
