import AppKit
import Combine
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
/// Supports symmetric Light ("Precision Porcelain") and Dark ("Precision Graphite")
/// Canvas-on-Glass themes with flat open-canvas lists and calibrated tactile floating layers.
struct ForgeTheme: Equatable, Sendable {
  struct Surfaces: Equatable, Sendable {
    let windowBackdrop: ForgeColorSpec
    let sidebarGlassTint: ForgeColorSpec
    let sidebarSelection: ForgeColorSpec
    let sidebarHover: ForgeColorSpec
    let canvasOpaque: ForgeColorSpec
    let warmCanvas: ForgeColorSpec
    let canvasRecessed: ForgeColorSpec
    let card: ForgeColorSpec
    let cardElevated: ForgeColorSpec
    let glassOverlay: ForgeColorSpec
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

    /// Alias for top-edge inner highlight on floating capsules, popovers, and cards.
    var innerHighlight: ForgeColorSpec { topHighlight }
  }

  struct ShadowLayer: Equatable, Sendable {
    let color: ForgeColorSpec
    let radius: CGFloat
    let y: CGFloat
  }

  struct Elevation: Equatable, Sendable {
    let ambient: ShadowLayer
    let key: ShadowLayer
    let focusGlow: ForgeColorSpec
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
    let primaryButtonBackground: ForgeColorSpec
    let primaryButtonForeground: ForgeColorSpec

    init(
      accent: ForgeColorSpec,
      accentSoft: ForgeColorSpec,
      running: ForgeColorSpec,
      decision: ForgeColorSpec,
      delivered: ForgeColorSpec,
      failed: ForgeColorSpec,
      idle: ForgeColorSpec,
      primaryButtonBackground: ForgeColorSpec? = nil,
      primaryButtonForeground: ForgeColorSpec? = nil
    ) {
      self.accent = accent
      self.accentSoft = accentSoft
      self.running = running
      self.decision = decision
      self.delivered = delivered
      self.failed = failed
      self.idle = idle
      self.primaryButtonBackground = primaryButtonBackground ?? ForgeColorSpec(hex: 0x151821)
      self.primaryButtonForeground = primaryButtonForeground ?? ForgeColorSpec(hex: 0xFAF9F6)
    }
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

  /// Unified micro-interaction spring across hover states, Bot <-> Agent mode switching, and card folding.
  static let interactiveSpring: Animation = .spring(response: 0.28, dampingFraction: 0.86)

  let id: String
  let name: String
  let isDark: Bool
  let surfaces: Surfaces
  let strokes: Strokes
  let elevatedShadow: Elevation
  let ink: Ink
  let semantic: Semantic
  let radii: Radii
  let metrics: Metrics

  /// Delicate, appearance-aware scrollbar thumb tint (short, thin, light/translucent).
  var scrollThumb: ForgeColorSpec {
    isDark
      ? ForgeColorSpec(hex: 0xF8FAFC, alpha: 0.16)
      : ForgeColorSpec(hex: 0x0F172A, alpha: 0.14)
  }

  var scrollThumbHover: ForgeColorSpec {
    isDark
      ? ForgeColorSpec(hex: 0xF8FAFC, alpha: 0.30)
      : ForgeColorSpec(hex: 0x0F172A, alpha: 0.26)
  }

  func withPrimaryButtonColor(preset: ForgeButtonColorPreset, customHex: UInt32) -> ForgeTheme {
    guard preset != .monochrome else { return self }
    let bg = preset.swatchSpec(isDark: isDark, customHex: customHex)
    let fg =
      bg.relativeLuminance > 0.56
      ? ForgeColorSpec(hex: 0x151821, alpha: 1.0)
      : ForgeColorSpec(hex: 0xFFFFFF, alpha: 1.0)
    return ForgeTheme(
      id: id,
      name: name,
      isDark: isDark,
      surfaces: surfaces,
      strokes: strokes,
      elevatedShadow: elevatedShadow,
      ink: ink,
      semantic: Semantic(
        accent: semantic.accent,
        accentSoft: semantic.accentSoft,
        running: semantic.running,
        decision: semantic.decision,
        delivered: semantic.delivered,
        failed: semantic.failed,
        idle: semantic.idle,
        primaryButtonBackground: bg,
        primaryButtonForeground: fg
      ),
      radii: radii,
      metrics: metrics
    )
  }

  static func current(for appearance: NSAppearance? = NSApp?.effectiveAppearance) -> ForgeTheme {
    let isDark = appearance?.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
    return isDark ? .precisionGraphite : .precisionPorcelain
  }

  /// Dark Theme: Canvas-on-Glass (Frosted Dark Glass Sidebar + Deep Charcoal Graphite Canvas).
  static let precisionGraphite = ForgeTheme(
    id: "precision-graphite",
    name: "Precision Graphite",
    isDark: true,
    surfaces: Surfaces(
      windowBackdrop: ForgeColorSpec(hex: 0x121317, alpha: 0.30),
      sidebarGlassTint: ForgeColorSpec(hex: 0x14161B, alpha: 0.24),
      sidebarSelection: ForgeColorSpec(hex: 0xFFFFFF, alpha: 0.085),
      sidebarHover: ForgeColorSpec(hex: 0xFFFFFF, alpha: 0.045),
      canvasOpaque: ForgeColorSpec(hex: 0x15171C, alpha: 1.0),
      warmCanvas: ForgeColorSpec(hex: 0x16171C, alpha: 1.0),
      canvasRecessed: ForgeColorSpec(hex: 0x101216, alpha: 1.0),
      card: ForgeColorSpec(hex: 0x1C1E25, alpha: 1.0),
      cardElevated: ForgeColorSpec(hex: 0x232630, alpha: 1.0),
      glassOverlay: ForgeColorSpec(hex: 0x1C1F27, alpha: 0.78),
      input: ForgeColorSpec(hex: 0x1E2028, alpha: 1.0),
      userBubble: ForgeColorSpec(hex: 0x242E40, alpha: 1.0),
      controlSecondary: ForgeColorSpec(hex: 0xFFFFFF, alpha: 0.07),
      controlHover: ForgeColorSpec(hex: 0xFFFFFF, alpha: 0.12)
    ),
    strokes: Strokes(
      hairline: ForgeColorSpec(hex: 0xFFFFFF, alpha: 0.085),
      topHighlight: ForgeColorSpec(hex: 0xFFFFFF, alpha: 0.115),
      focusRing: ForgeColorSpec(hex: 0x60A5FA, alpha: 0.52)
    ),
    elevatedShadow: Elevation(
      ambient: ShadowLayer(color: ForgeColorSpec(hex: 0x000000, alpha: 0.34), radius: 18, y: 6),
      key: ShadowLayer(color: ForgeColorSpec(hex: 0x000000, alpha: 0.18), radius: 4, y: 1.5),
      focusGlow: ForgeColorSpec(hex: 0x60A5FA, alpha: 0.16)
    ),
    ink: Ink(
      primary: ForgeColorSpec(hex: 0xF2F4F8, alpha: 1.0),
      secondary: ForgeColorSpec(hex: 0x9CA3B2, alpha: 1.0),
      tertiary: ForgeColorSpec(hex: 0x6E7687, alpha: 1.0),
      onAccent: ForgeColorSpec(hex: 0xFFFFFF, alpha: 1.0)
    ),
    semantic: Semantic(
      accent: ForgeColorSpec(hex: 0x60A5FA, alpha: 1.0),
      accentSoft: ForgeColorSpec(hex: 0x60A5FA, alpha: 0.14),
      running: ForgeColorSpec(hex: 0x38BDF8, alpha: 1.0),
      decision: ForgeColorSpec(hex: 0xFBBF24, alpha: 1.0),
      delivered: ForgeColorSpec(hex: 0x34D399, alpha: 1.0),
      failed: ForgeColorSpec(hex: 0xFB7185, alpha: 1.0),
      idle: ForgeColorSpec(hex: 0x94A3B8, alpha: 1.0),
      primaryButtonBackground: ForgeColorSpec(hex: 0xF2F4F8, alpha: 1.0),
      primaryButtonForeground: ForgeColorSpec(hex: 0x15171C, alpha: 1.0)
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

  /// Light Theme: Canvas-on-Glass (Frosted Porcelain Glass Sidebar + Warm Matte Porcelain Canvas).
  /// Calibrated for pure surface-step hierarchy with ultra-quiet hairlines and zero muddy borders.
  static let precisionPorcelain = ForgeTheme(
    id: "precision-porcelain",
    name: "Precision Porcelain",
    isDark: false,
    surfaces: Surfaces(
      windowBackdrop: ForgeColorSpec(hex: 0xF7F5F1, alpha: 0.38),
      sidebarGlassTint: ForgeColorSpec(hex: 0xF9F7F4, alpha: 0.34),
      sidebarSelection: ForgeColorSpec(hex: 0x18181B, alpha: 0.06),
      sidebarHover: ForgeColorSpec(hex: 0x18181B, alpha: 0.032),
      canvasOpaque: ForgeColorSpec(hex: 0xFAF9F6, alpha: 1.0),
      warmCanvas: ForgeColorSpec(hex: 0xFBF9F6, alpha: 1.0),
      canvasRecessed: ForgeColorSpec(hex: 0xF2EFEA, alpha: 1.0),
      card: ForgeColorSpec(hex: 0xFFFFFF, alpha: 1.0),
      cardElevated: ForgeColorSpec(hex: 0xFFFFFF, alpha: 1.0),
      glassOverlay: ForgeColorSpec(hex: 0xFCFBF9, alpha: 0.80),
      input: ForgeColorSpec(hex: 0xFFFFFF, alpha: 1.0),
      userBubble: ForgeColorSpec(hex: 0xEEF2FA, alpha: 1.0),
      controlSecondary: ForgeColorSpec(hex: 0x18181B, alpha: 0.048),
      controlHover: ForgeColorSpec(hex: 0x18181B, alpha: 0.082)
    ),
    strokes: Strokes(
      hairline: ForgeColorSpec(hex: 0x18181B, alpha: 0.072),
      topHighlight: ForgeColorSpec(hex: 0xFFFFFF, alpha: 0.94),
      focusRing: ForgeColorSpec(hex: 0x2563EB, alpha: 0.38)
    ),
    elevatedShadow: Elevation(
      ambient: ShadowLayer(color: ForgeColorSpec(hex: 0x18181B, alpha: 0.055), radius: 16, y: 5),
      key: ShadowLayer(color: ForgeColorSpec(hex: 0x18181B, alpha: 0.030), radius: 3, y: 1),
      focusGlow: ForgeColorSpec(hex: 0x2563EB, alpha: 0.10)
    ),
    ink: Ink(
      primary: ForgeColorSpec(hex: 0x151821, alpha: 1.0),
      secondary: ForgeColorSpec(hex: 0x5A6272, alpha: 1.0),
      tertiary: ForgeColorSpec(hex: 0x8C94A4, alpha: 1.0),
      onAccent: ForgeColorSpec(hex: 0xFFFFFF, alpha: 1.0)
    ),
    semantic: Semantic(
      accent: ForgeColorSpec(hex: 0x2563EB, alpha: 1.0),
      accentSoft: ForgeColorSpec(hex: 0x2563EB, alpha: 0.09),
      running: ForgeColorSpec(hex: 0x0284C7, alpha: 1.0),
      decision: ForgeColorSpec(hex: 0xD97706, alpha: 1.0),
      delivered: ForgeColorSpec(hex: 0x059669, alpha: 1.0),
      failed: ForgeColorSpec(hex: 0xE11D48, alpha: 1.0),
      idle: ForgeColorSpec(hex: 0x64748B, alpha: 1.0),
      primaryButtonBackground: ForgeColorSpec(hex: 0x151821, alpha: 1.0),
      primaryButtonForeground: ForgeColorSpec(hex: 0xFAF9F6, alpha: 1.0)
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

/// AppKit behind-window vibrancy host for translucent sidebar and window backdrop.
struct ForgeVisualEffectView: NSViewRepresentable {
  var material: NSVisualEffectView.Material = .sidebar
  var blendingMode: NSVisualEffectView.BlendingMode = .behindWindow

  func makeNSView(context: Context) -> NSVisualEffectView {
    let view = NSVisualEffectView()
    view.material = material
    view.blendingMode = blendingMode
    view.state = .followsWindowActiveState
    view.isEmphasized = true
    return view
  }

  func updateNSView(_ nsView: NSVisualEffectView, context: Context) {
    nsView.material = material
    nsView.blendingMode = blendingMode
  }
}

/// Configures the hosting NSWindow for transparent behind-window vibrancy and dual-theme appearance.
struct ForgeWindowConfigurator: NSViewRepresentable {
  var appearanceMode: ForgeAppearanceMode = .system

  func makeNSView(context: Context) -> NSView {
    let view = NSView(frame: .zero)
    DispatchQueue.main.async {
      apply(to: view.window)
    }
    return view
  }

  func updateNSView(_ nsView: NSView, context: Context) {
    DispatchQueue.main.async {
      apply(to: nsView.window)
    }
  }

  private func apply(to window: NSWindow?) {
    guard let window else { return }
    window.appearance = appearanceMode.nsAppearance
    window.isOpaque = false
    window.backgroundColor = .clear
    window.titlebarAppearsTransparent = true
    window.titleVisibility = .hidden
  }
}

struct ForgeHoverFillModifier: ViewModifier {
  var cornerRadius: CGFloat = 7
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var hovering = false

  func body(content: Content) -> some View {
    content
      .background(
        hovering ? theme.surfaces.controlSecondary.color : .clear,
        in: RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
      )
      .onHover { hovering = $0 }
      .animation(reduceMotion ? nil : ForgeTheme.interactiveSpring, value: hovering)
  }
}

extension View {
  func forgeHoverFill(cornerRadius: CGFloat = 7) -> some View {
    modifier(ForgeHoverFillModifier(cornerRadius: cornerRadius))
  }

  @ViewBuilder
  func forgeTransparentWindowContainer() -> some View {
    if #available(macOS 15.0, *) {
      self.containerBackground(.clear, for: .window)
    } else {
      self
    }
  }

  func forgeWindowMaterial(theme: ForgeTheme) -> some View {
    background {
      ZStack {
        Rectangle()
          .fill(Material.ultraThin)
          .ignoresSafeArea()
        theme.surfaces.windowBackdrop.color.ignoresSafeArea()
      }
      .allowsHitTesting(false)
    }
  }

  func forgeSidebarGlass(theme: ForgeTheme) -> some View {
    background {
      ZStack {
        Rectangle()
          .fill(Material.thin)
          .ignoresSafeArea()
        theme.surfaces.sidebarGlassTint.color.ignoresSafeArea()
      }
      .allowsHitTesting(false)
    }
  }
}

/// Calibrated Craft/Amie-grade surface elevation for floating composers, popovers, and inline decision cards.
/// Applies a crisp hairline border, subtle top-edge inner highlight, soft dual-layer ambient shadow,
/// and an optional focus halo.
struct ForgeElevatedSurfaceModifier: ViewModifier {
  let cornerRadius: CGFloat
  var surfaceColor: Color?
  var isFocused: Bool = false
  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  func body(content: Content) -> some View {
    let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
    let fill = surfaceColor ?? theme.surfaces.cardElevated.color
    let elevation = theme.elevatedShadow
    content
      .background(fill, in: shape)
      .overlay(
        shape
          .strokeBorder(
            isFocused ? theme.strokes.focusRing.color : theme.strokes.hairline.color,
            lineWidth: isFocused ? 1.0 : 0.5
          )
      )
      .overlay(alignment: .top) {
        shape
          .strokeBorder(
            LinearGradient(
              colors: [
                theme.strokes.innerHighlight.color,
                .clear,
              ],
              startPoint: .top,
              endPoint: .center
            ),
            lineWidth: 0.75
          )
          .allowsHitTesting(false)
      }
      .shadow(
        color: isFocused ? elevation.focusGlow.color : .clear,
        radius: isFocused ? 14 : 0,
        x: 0,
        y: 0
      )
      .shadow(
        color: elevation.ambient.color.color,
        radius: elevation.ambient.radius,
        x: 0,
        y: elevation.ambient.y
      )
      .shadow(
        color: elevation.key.color.color,
        radius: elevation.key.radius,
        x: 0,
        y: elevation.key.y
      )
      .animation(reduceMotion ? nil : ForgeTheme.interactiveSpring, value: isFocused)
  }
}

/// Native macOS `NSVisualEffectView` glass elevation exclusively for floating overlays
/// (popovers, Command Palette, Spotlight). Never applied to ordinary list rows.
struct ForgeGlassOverlayModifier: ViewModifier {
  let cornerRadius: CGFloat
  var material: NSVisualEffectView.Material = .popover
  var blendingMode: NSVisualEffectView.BlendingMode = .withinWindow
  var isFocused: Bool = false
  @Environment(\.forgeTheme) private var theme

  func body(content: Content) -> some View {
    let shape = RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
    let elevation = theme.elevatedShadow
    content
      .background {
        ZStack {
          shape.fill(Material.regular)
          theme.surfaces.glassOverlay.color
        }
        .clipShape(shape)
        .allowsHitTesting(false)
      }
      .overlay(
        shape
          .strokeBorder(
            isFocused ? theme.strokes.focusRing.color : theme.strokes.hairline.color,
            lineWidth: isFocused ? 1.0 : 0.5
          )
      )
      .overlay(alignment: .top) {
        shape
          .strokeBorder(
            LinearGradient(
              colors: [
                theme.strokes.innerHighlight.color,
                .clear,
              ],
              startPoint: .top,
              endPoint: .center
            ),
            lineWidth: 0.75
          )
          .allowsHitTesting(false)
      }
      .shadow(
        color: elevation.ambient.color.color,
        radius: elevation.ambient.radius,
        x: 0,
        y: elevation.ambient.y
      )
      .shadow(
        color: elevation.key.color.color,
        radius: elevation.key.radius,
        x: 0,
        y: elevation.key.y
      )
  }
}

extension View {
  func forgeElevatedSurface(
    cornerRadius: CGFloat = 16,
    surfaceColor: Color? = nil,
    isFocused: Bool = false
  ) -> some View {
    modifier(
      ForgeElevatedSurfaceModifier(
        cornerRadius: cornerRadius,
        surfaceColor: surfaceColor,
        isFocused: isFocused
      )
    )
  }

  func forgeGlassOverlay(
    cornerRadius: CGFloat = 14,
    material: NSVisualEffectView.Material = .popover,
    blendingMode: NSVisualEffectView.BlendingMode = .withinWindow,
    isFocused: Bool = false
  ) -> some View {
    modifier(
      ForgeGlassOverlayModifier(
        cornerRadius: cornerRadius,
        material: material,
        blendingMode: blendingMode,
        isFocused: isFocused
      )
    )
  }
}
