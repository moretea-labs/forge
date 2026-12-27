import AppKit
import Foundation
import SwiftUI

/// Optical icon-to-text sizing and alignment contract (HorizontalRhythm:
/// icon ~1.04x label size, fixed optical icon box, rounded Lucide 24x24 stroke geometry).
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

extension ForgeLucideIcon {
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
    case "arrow.clockwise", "arrow.triangle.2.circlepath": return .rotateCw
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
    case "arrow.turn.left.up", "arrowshape.turn.up.left": return .cornerUpLeft
    case "arrow.turn.down.right": return .cornerDownRight
    case "clock", "clock.arrow.circlepath": return .clock
    case "slider.horizontal.3": return .slidersHorizontal
    case "cpu": return .cpu
    case "key", "key.fill", "key.horizontal", "key.horizontal.fill", "person.badge.key.fill": return .key
    case "lock": return .lock
    case "lock.open", "lock.open.fill": return .lockOpen
    case "checkmark.shield", "lock.shield", "shield.lefthalf.filled": return .shieldCheck
    case "externaldrive": return .hardDrive
    case "stethoscope": return .heartPulse
    case "mic", "mic.fill": return .mic
    case "play", "play.fill": return .play
    case "stop.fill", "square": return .square
    case "doc.text", "doc.plaintext", "doc.richtext": return .fileText
    case "chevron.left.forwardslash.chevron.right": return .code2
    case "photo", "photo.on.rectangle": return .image
    case "globe": return .globe
    case "info.circle": return .info
    case "bubble.left", "bubble.left.and.bubble.right": return .bubble
    case "eye": return .eye
    case "eye.slash": return .eyeOff
    case "square.and.arrow.up": return .share
    case "checklist": return .listChecks
    default: return nil
    }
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

/// Renders a SwiftUI `Label` backed by a cached Lucide template `NSImage` so macOS
/// `Menu` / `contextMenu` items stay on the unified rounded icon grammar.
struct ForgeLabel: View {
  let title: String
  let icon: ForgeLucideIcon
  let size: CGFloat

  init(_ title: String, icon: ForgeLucideIcon, size: CGFloat = ForgeRhythm.compactIconSize) {
    self.title = title
    self.icon = icon
    self.size = size
  }

  var body: some View {
    Label {
      Text(title)
    } icon: {
      Image(
        nsImage: ForgeLucideIconCache.shared.templateImage(
          for: icon,
          pointSize: ForgeLucideIcon.opticalSize(for: icon, base: size),
          filled: false
        )
      )
      .renderingMode(.template)
    }
  }
}
