import AppKit
import SwiftUI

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
      .contentShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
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
