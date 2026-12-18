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
  case pixelCat = "pixel_cat"
  case mechOwl = "mech_owl"
  case orbitAtom = "orbit_atom"
  case cloudSprite = "cloud_sprite"
  case flameCore = "flame_core"

  var id: String { rawValue }

  var title: String {
    switch self {
    case .classicBot: return L10n.t("designSystem.mascot.classicBot")
    case .auraOrb: return L10n.t("designSystem.mascot.auroraOrb")
    case .pulseWave: return L10n.t("designSystem.mascot.sonicHalo")
    case .prismStar: return L10n.t("designSystem.mascot.prismCore")
    case .jellyBuddy: return L10n.t("designSystem.mascot.livelyMochi")
    case .pixelCat: return L10n.t("designSystem.mascot.pixelCat")
    case .mechOwl: return L10n.t("designSystem.mascot.wiseOwl")
    case .orbitAtom: return L10n.t("designSystem.mascot.orbitalAtom")
    case .cloudSprite: return L10n.t("designSystem.mascot.cloudSprite")
    case .flameCore: return L10n.t("designSystem.mascot.emberSpirit")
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
    case .pixelCat:
      return (ForgeColorSpec(hex: 0xEC4899), ForgeColorSpec(hex: 0xFB7185))
    case .mechOwl:
      return (ForgeColorSpec(hex: 0x10B981), ForgeColorSpec(hex: 0x14B8A6))
    case .orbitAtom:
      return (ForgeColorSpec(hex: 0x06B6D4), ForgeColorSpec(hex: 0x34D399))
    case .cloudSprite:
      return (ForgeColorSpec(hex: 0x818CF8), ForgeColorSpec(hex: 0x93C5FD))
    case .flameCore:
      return (ForgeColorSpec(hex: 0xF97316), ForgeColorSpec(hex: 0xEF4444))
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
