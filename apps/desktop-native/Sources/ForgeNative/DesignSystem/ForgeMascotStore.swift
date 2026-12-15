import AppKit
import Combine
import SwiftUI

/// Selectable animated mascot themes for Bot hero, Spotlight, Dock App Icon, and Menu Bar Icon.
/// All surfaces share the exact same geometry and signature color identity per style.
enum ForgeBotMascotStyle: String, CaseIterable, Identifiable, Sendable {
  case classicBot = "classic_bot"
  case auraOrb = "aura_orb"
  case pulseWave = "pulse_wave"
  case prismStar = "prism_star"
  case jellyBuddy = "jelly_buddy"

  var id: String { rawValue }

  var title: String {
    switch self {
    case .classicBot: return "经典机器人"
    case .auraOrb: return "极光光球"
    case .pulseWave: return "声波光环"
    case .prismStar: return "棱镜星核"
    case .jellyBuddy: return "灵动团子"
    }
  }

  /// Canonical signature accent pair (primary, secondary) shared by SwiftUI animation and Dock icon.
  var signatureColors: (primary: ForgeColorSpec, secondary: ForgeColorSpec) {
    switch self {
    case .classicBot:
      return (ForgeColorSpec(hex: 0x3B82F6), ForgeColorSpec(hex: 0x60A5FA))
    case .auraOrb:
      return (ForgeColorSpec(hex: 0x3B82F6), ForgeColorSpec(hex: 0x6366F1))
    case .pulseWave:
      return (ForgeColorSpec(hex: 0x0EA5E9), ForgeColorSpec(hex: 0x38BDF8))
    case .prismStar:
      return (ForgeColorSpec(hex: 0x7C3AED), ForgeColorSpec(hex: 0x38BDF8))
    case .jellyBuddy:
      return (ForgeColorSpec(hex: 0xF59E0B), ForgeColorSpec(hex: 0xFB923C))
    }
  }
}

@MainActor
final class ForgeMascotStore: ObservableObject {
  static let shared = ForgeMascotStore()
  private static let storageKey = "forge.bot.mascotStyle"

  @Published var style: ForgeBotMascotStyle {
    didSet {
      UserDefaults.standard.set(style.rawValue, forKey: Self.storageKey)
      applyDockIcon()
    }
  }

  init() {
    let raw =
      UserDefaults.standard.string(forKey: Self.storageKey)
      ?? ForgeBotMascotStyle.classicBot.rawValue
    self.style = ForgeBotMascotStyle(rawValue: raw) ?? .classicBot
  }

  func applyDockIcon(for theme: ForgeTheme? = nil) {
    guard let app = NSApp else { return }
    let activeTheme = theme ?? ForgeTheme.current(for: app.effectiveAppearance)
    app.applicationIconImage = ForgeMascotIconRenderer.renderDockIcon(
      style: style,
      isDark: activeTheme.isDark
    )
  }
}
