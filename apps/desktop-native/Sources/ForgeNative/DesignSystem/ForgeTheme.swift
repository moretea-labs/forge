import AppKit
import SwiftUI

/// Immutable, unit-testable RGBA color specification used by `ForgeTheme`.
/// Keeping raw channel values explicit lets tests verify contrast/opacity invariants
/// without depending on AppKit dynamic catalog resolution.
struct ForgeColorSpec: Equatable, Sendable {
  let red: Double
  let green: Double
  let blue: Double
  let alpha: Double

  init(hex: UInt32, alpha: Double = 1.0) {
    self.red = Double((hex >> 16) & 0xFF) / 255.0
    self.green = Double((hex >> 8) & 0xFF) / 255.0
    self.blue = Double(hex & 0xFF) / 255.0
    self.alpha = alpha
  }

  init(red: Double, green: Double, blue: Double, alpha: Double = 1.0) {
    self.red = red
    self.green = green
    self.blue = blue
    self.alpha = alpha
  }

  /// Approximate relative luminance (0 = black, 1 = white) for contrast checks.
  var relativeLuminance: Double {
    0.2126 * red + 0.7152 * green + 0.0722 * blue
  }

  var color: Color {
    Color(.sRGB, red: red, green: green, blue: blue, opacity: alpha)
  }

  var nsColor: NSColor {
    NSColor(srgbRed: red, green: green, blue: blue, alpha: alpha)
  }
}

/// Canonical semantic design token contract for Forge Desktop.
///
/// Scheme 1 ("Precision Graphite · Canvas-on-Glass") pairs a translucent dark frosted
/// macOS sidebar with an opaque deep graphite floating main workspace (`#14171C`),
/// 1px specular top highlights, and Linear-grade indigo/teal semantic status tokens.
/// Future themes (e.g. Light Canvas-on-Glass or Warm Editorial) only need to provide
/// another `ForgeTheme` instance via `@Environment(\.forgeTheme)`.
struct ForgeTheme: Equatable, Sendable {
  struct Surfaces: Equatable, Sendable {
    let windowBackdrop: ForgeColorSpec
    let sidebarGlassTint: ForgeColorSpec
    let sidebarSelection: ForgeColorSpec
    let sidebarHover: ForgeColorSpec
    let canvasOpaque: ForgeColorSpec
    let canvasRecessed: ForgeColorSpec
    let card: ForgeColorSpec
    let cardElevated: ForgeColorSpec
    let input: ForgeColorSpec
    let userBubble: ForgeColorSpec
  }

  struct Strokes: Equatable, Sendable {
    let hairline: ForgeColorSpec
    let topHighlight: ForgeColorSpec
    let focusRing: ForgeColorSpec
  }

  struct Ink: Equatable, Sendable {
    let primary: ForgeColorSpec
    let secondary: ForgeColorSpec
    let tertiary: ForgeColorSpec
  }

  struct Semantic: Equatable, Sendable {
    let accent: ForgeColorSpec
    let accentSoft: ForgeColorSpec
    let running: ForgeColorSpec
    let decision: ForgeColorSpec
    let delivered: ForgeColorSpec
    let failed: ForgeColorSpec
    let idle: ForgeColorSpec
  }

  struct Radii: Equatable, Sendable {
    let shell: CGFloat
    let card: CGFloat
    let control: CGFloat
    let badge: CGFloat
  }

  struct Metrics: Equatable, Sendable {
    let canvasPadding: CGFloat
    let cardPadding: CGFloat
    let sectionGap: CGFloat
    let rowGap: CGFloat
    let headerHeight: CGFloat
  }

  let id: String
  let name: String
  let surfaces: Surfaces
  let strokes: Strokes
  let ink: Ink
  let semantic: Semantic
  let radii: Radii
  let metrics: Metrics

  /// Scheme 1: Canvas-on-Glass (Frosted Dark Glass Sidebar + Linear Deep Graphite Canvas).
  static let precisionGraphite = ForgeTheme(
    id: "precision-graphite",
    name: "Precision Graphite",
    surfaces: Surfaces(
      windowBackdrop: ForgeColorSpec(hex: 0x0D0F12, alpha: 0.24),
      sidebarGlassTint: ForgeColorSpec(hex: 0x0D0F12, alpha: 0.16),
      sidebarSelection: ForgeColorSpec(hex: 0x5E6AD2, alpha: 0.18),
      sidebarHover: ForgeColorSpec(hex: 0xFFFFFF, alpha: 0.055),
      canvasOpaque: ForgeColorSpec(hex: 0x14171C, alpha: 1.0),
      canvasRecessed: ForgeColorSpec(hex: 0x101318, alpha: 1.0),
      card: ForgeColorSpec(hex: 0x1B1F27, alpha: 1.0),
      cardElevated: ForgeColorSpec(hex: 0x222731, alpha: 1.0),
      input: ForgeColorSpec(hex: 0x101318, alpha: 1.0),
      userBubble: ForgeColorSpec(hex: 0x222731, alpha: 0.92)
    ),
    strokes: Strokes(
      hairline: ForgeColorSpec(hex: 0xFFFFFF, alpha: 0.075),
      topHighlight: ForgeColorSpec(hex: 0xFFFFFF, alpha: 0.11),
      focusRing: ForgeColorSpec(hex: 0x5E6AD2, alpha: 0.68)
    ),
    ink: Ink(
      primary: ForgeColorSpec(hex: 0xF3F5F8, alpha: 1.0),
      secondary: ForgeColorSpec(hex: 0x9BA3B0, alpha: 1.0),
      tertiary: ForgeColorSpec(hex: 0x6B7280, alpha: 1.0)
    ),
    semantic: Semantic(
      accent: ForgeColorSpec(hex: 0x5E6AD2, alpha: 1.0),
      accentSoft: ForgeColorSpec(hex: 0x5E6AD2, alpha: 0.16),
      running: ForgeColorSpec(hex: 0x2DD4BF, alpha: 1.0),
      decision: ForgeColorSpec(hex: 0xF59E0B, alpha: 1.0),
      delivered: ForgeColorSpec(hex: 0x34D399, alpha: 1.0),
      failed: ForgeColorSpec(hex: 0xF87171, alpha: 1.0),
      idle: ForgeColorSpec(hex: 0x64748B, alpha: 1.0)
    ),
    radii: Radii(
      shell: 16,
      card: 12,
      control: 8,
      badge: 999
    ),
    metrics: Metrics(
      canvasPadding: 20,
      cardPadding: 16,
      sectionGap: 14,
      rowGap: 8,
      headerHeight: 40
    )
  )
}

private struct ForgeThemeEnvironmentKey: EnvironmentKey {
  static let defaultValue: ForgeTheme = .precisionGraphite
}

extension EnvironmentValues {
  var forgeTheme: ForgeTheme {
    get { self[ForgeThemeEnvironmentKey.self] }
    set { self[ForgeThemeEnvironmentKey.self] = newValue }
  }
}
