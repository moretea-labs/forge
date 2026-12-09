import AppKit
import Combine
import SwiftUI

/// User-selectable appearance preference for Forge Desktop.
enum ForgeAppearanceMode: String, CaseIterable, Identifiable, Sendable {
  case system
  case light
  case dark

  var id: String { rawValue }

  var title: String {
    switch self {
    case .system: return "跟随系统"
    case .light: return "亮色"
    case .dark: return "暗色"
    }
  }

  var colorScheme: ColorScheme? {
    switch self {
    case .system: return nil
    case .light: return .light
    case .dark: return .dark
    }
  }

  var nsAppearance: NSAppearance? {
    switch self {
    case .system: return nil
    case .light: return NSAppearance(named: .aqua)
    case .dark: return NSAppearance(named: .darkAqua)
    }
  }
}

@MainActor
final class ForgeAppearanceStore: ObservableObject {
  static let shared = ForgeAppearanceStore()
  private static let storageKey = "forge.appearance.mode"

  @Published var mode: ForgeAppearanceMode {
    didSet {
      UserDefaults.standard.set(mode.rawValue, forKey: Self.storageKey)
    }
  }

  init() {
    let raw = UserDefaults.standard.string(forKey: Self.storageKey) ?? ForgeAppearanceMode.system.rawValue
    self.mode = ForgeAppearanceMode(rawValue: raw) ?? .system
  }

  func theme(for systemColorScheme: ColorScheme) -> ForgeTheme {
    switch mode {
    case .system:
      return systemColorScheme == .dark ? .precisionGraphite : .precisionPorcelain
    case .light:
      return .precisionPorcelain
    case .dark:
      return .precisionGraphite
    }
  }
}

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
/// Supports symmetric Light ("Precision Porcelain") and Dark ("Precision Graphite")
/// Canvas-on-Glass themes with strictly flat surfaces and 1px hairline hierarchy.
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
    let controlSecondary: ForgeColorSpec
    let controlHover: ForgeColorSpec
  }

  struct Strokes: Equatable, Sendable {
    let hairline: ForgeColorSpec
    let topHighlight: ForgeColorSpec
    let focusRing: ForgeColorSpec

    /// Alias for card/panel borders so callers stay aligned with the semantic hairline token.
    var cardBorder: ForgeColorSpec { hairline }
  }

  struct Ink: Equatable, Sendable {
    let primary: ForgeColorSpec
    let secondary: ForgeColorSpec
    let tertiary: ForgeColorSpec
    let onAccent: ForgeColorSpec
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
  let isDark: Bool
  let surfaces: Surfaces
  let strokes: Strokes
  let ink: Ink
  let semantic: Semantic
  let radii: Radii
  let metrics: Metrics

  static func current(for appearance: NSAppearance? = NSApp?.effectiveAppearance) -> ForgeTheme {
    let isDark = appearance?.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
    return isDark ? .precisionGraphite : .precisionPorcelain
  }

  /// Dark Theme: Canvas-on-Glass (Frosted Dark Glass Sidebar + Linear Deep Graphite Canvas).
  static let precisionGraphite = ForgeTheme(
    id: "precision-graphite",
    name: "Precision Graphite",
    isDark: true,
    surfaces: Surfaces(
      windowBackdrop: ForgeColorSpec(hex: 0x0D0F12, alpha: 0.24),
      sidebarGlassTint: ForgeColorSpec(hex: 0x0D0F12, alpha: 0.16),
      sidebarSelection: ForgeColorSpec(hex: 0x5E6AD2, alpha: 0.20),
      sidebarHover: ForgeColorSpec(hex: 0xFFFFFF, alpha: 0.055),
      canvasOpaque: ForgeColorSpec(hex: 0x14171C, alpha: 1.0),
      canvasRecessed: ForgeColorSpec(hex: 0x101318, alpha: 1.0),
      card: ForgeColorSpec(hex: 0x1B1F27, alpha: 1.0),
      cardElevated: ForgeColorSpec(hex: 0x222731, alpha: 1.0),
      input: ForgeColorSpec(hex: 0x101318, alpha: 1.0),
      userBubble: ForgeColorSpec(hex: 0x222731, alpha: 0.92),
      controlSecondary: ForgeColorSpec(hex: 0xFFFFFF, alpha: 0.06),
      controlHover: ForgeColorSpec(hex: 0xFFFFFF, alpha: 0.10)
    ),
    strokes: Strokes(
      hairline: ForgeColorSpec(hex: 0xFFFFFF, alpha: 0.08),
      topHighlight: ForgeColorSpec(hex: 0xFFFFFF, alpha: 0.11),
      focusRing: ForgeColorSpec(hex: 0x5E6AD2, alpha: 0.68)
    ),
    ink: Ink(
      primary: ForgeColorSpec(hex: 0xF3F5F8, alpha: 1.0),
      secondary: ForgeColorSpec(hex: 0x9BA3B0, alpha: 1.0),
      tertiary: ForgeColorSpec(hex: 0x6B7280, alpha: 1.0),
      onAccent: ForgeColorSpec(hex: 0xFFFFFF, alpha: 1.0)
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

  /// Light Theme: Canvas-on-Glass (Frosted Porcelain Glass Sidebar + Soft Matte Porcelain Canvas).
  /// Calibrated so the content canvas stays calm and glare-free relative to the frosted tool rails.
  static let precisionPorcelain = ForgeTheme(
    id: "precision-porcelain",
    name: "Precision Porcelain",
    isDark: false,
    surfaces: Surfaces(
      windowBackdrop: ForgeColorSpec(hex: 0xEAECEF, alpha: 0.30),
      sidebarGlassTint: ForgeColorSpec(hex: 0xF4F5F7, alpha: 0.22),
      sidebarSelection: ForgeColorSpec(hex: 0x4F46E5, alpha: 0.085),
      sidebarHover: ForgeColorSpec(hex: 0x0F172A, alpha: 0.05),
      canvasOpaque: ForgeColorSpec(hex: 0xEFEFF3, alpha: 1.0),
      canvasRecessed: ForgeColorSpec(hex: 0xE5E7EC, alpha: 1.0),
      card: ForgeColorSpec(hex: 0xF7F8FA, alpha: 1.0),
      cardElevated: ForgeColorSpec(hex: 0xEAECEF, alpha: 1.0),
      input: ForgeColorSpec(hex: 0xF7F8FA, alpha: 1.0),
      userBubble: ForgeColorSpec(hex: 0xE4E8F7, alpha: 1.0),
      controlSecondary: ForgeColorSpec(hex: 0x0F172A, alpha: 0.05),
      controlHover: ForgeColorSpec(hex: 0x0F172A, alpha: 0.09)
    ),
    strokes: Strokes(
      hairline: ForgeColorSpec(hex: 0x0F172A, alpha: 0.095),
      topHighlight: ForgeColorSpec(hex: 0xFFFFFF, alpha: 0.65),
      focusRing: ForgeColorSpec(hex: 0x4F46E5, alpha: 0.55)
    ),
    ink: Ink(
      primary: ForgeColorSpec(hex: 0x0F172A, alpha: 1.0),
      secondary: ForgeColorSpec(hex: 0x475569, alpha: 1.0),
      tertiary: ForgeColorSpec(hex: 0x94A3B8, alpha: 1.0),
      onAccent: ForgeColorSpec(hex: 0xFFFFFF, alpha: 1.0)
    ),
    semantic: Semantic(
      accent: ForgeColorSpec(hex: 0x4F46E5, alpha: 1.0),
      accentSoft: ForgeColorSpec(hex: 0x4F46E5, alpha: 0.11),
      running: ForgeColorSpec(hex: 0x0D9488, alpha: 1.0),
      decision: ForgeColorSpec(hex: 0xD97706, alpha: 1.0),
      delivered: ForgeColorSpec(hex: 0x059669, alpha: 1.0),
      failed: ForgeColorSpec(hex: 0xDC2626, alpha: 1.0),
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
