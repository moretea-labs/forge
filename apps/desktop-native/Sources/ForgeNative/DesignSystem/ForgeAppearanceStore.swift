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
    case .system: return L10n.t("appearance.system")
    case .light: return L10n.t("appearance.light")
    case .dark: return L10n.t("appearance.dark")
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

/// User-configurable global primary button color preset.
enum ForgeButtonColorPreset: String, CaseIterable, Identifiable, Sendable {
  case monochrome
  case cobalt
  case emerald
  case violet
  case amber
  case rose
  case custom

  var id: String { rawValue }

  var title: String {
    switch self {
    case .monochrome: return L10n.t("appearance.preset.monochrome")
    case .cobalt: return L10n.t("appearance.preset.cobalt")
    case .emerald: return L10n.t("appearance.preset.emerald")
    case .violet: return L10n.t("appearance.preset.violet")
    case .amber: return L10n.t("appearance.preset.amber")
    case .rose: return L10n.t("appearance.preset.rose")
    case .custom: return L10n.t("appearance.preset.custom")
    }
  }

  func swatchSpec(isDark: Bool, customHex: UInt32) -> ForgeColorSpec {
    switch self {
    case .monochrome:
      return isDark ? ForgeColorSpec(hex: 0xF2F4F8) : ForgeColorSpec(hex: 0x151821)
    case .cobalt:
      return ForgeColorSpec(hex: isDark ? 0x3B82F6 : 0x2563EB)
    case .emerald:
      return ForgeColorSpec(hex: isDark ? 0x10B981 : 0x059669)
    case .violet:
      return ForgeColorSpec(hex: isDark ? 0x8B5CF6 : 0x7C3AED)
    case .amber:
      return ForgeColorSpec(hex: isDark ? 0xF59E0B : 0xD97706)
    case .rose:
      return ForgeColorSpec(hex: isDark ? 0xF43F5E : 0xE11D48)
    case .custom:
      return ForgeColorSpec(hex: customHex)
    }
  }
}

@MainActor
final class ForgeAppearanceStore: ObservableObject {
  static let shared = ForgeAppearanceStore()
  private static let storageKey = "forge.appearance.mode"
  private static let buttonColorPresetKey = "forge.appearance.buttonColorPreset"
  private static let customButtonHexKey = "forge.appearance.customButtonColorHex"

  @Published var mode: ForgeAppearanceMode {
    didSet {
      UserDefaults.standard.set(mode.rawValue, forKey: Self.storageKey)
    }
  }

  @Published var buttonColorPreset: ForgeButtonColorPreset {
    didSet {
      UserDefaults.standard.set(buttonColorPreset.rawValue, forKey: Self.buttonColorPresetKey)
    }
  }

  @Published var customButtonColorHex: UInt32 {
    didSet {
      UserDefaults.standard.set(Int(customButtonColorHex), forKey: Self.customButtonHexKey)
    }
  }

  var customSwiftUIColor: Color {
    get { ForgeColorSpec(hex: customButtonColorHex).color }
    set {
      if let ns = NSColor(newValue).usingColorSpace(.sRGB) {
        let r = UInt32(max(0, min(255, Int(round(ns.redComponent * 255.0)))))
        let g = UInt32(max(0, min(255, Int(round(ns.greenComponent * 255.0)))))
        let b = UInt32(max(0, min(255, Int(round(ns.blueComponent * 255.0)))))
        customButtonColorHex = (r << 16) | (g << 8) | b
        if buttonColorPreset != .custom {
          buttonColorPreset = .custom
        }
      }
    }
  }

  init() {
    let raw =
      UserDefaults.standard.string(forKey: Self.storageKey) ?? ForgeAppearanceMode.system.rawValue
    self.mode = ForgeAppearanceMode(rawValue: raw) ?? .system
    let presetRaw =
      UserDefaults.standard.string(forKey: Self.buttonColorPresetKey)
      ?? ForgeButtonColorPreset.monochrome.rawValue
    self.buttonColorPreset = ForgeButtonColorPreset(rawValue: presetRaw) ?? .monochrome
    let savedHex = UserDefaults.standard.object(forKey: Self.customButtonHexKey) as? Int
    self.customButtonColorHex =
      savedHex.map { UInt32(bitPattern: Int32(truncatingIfNeeded: $0)) & 0xFFFFFF } ?? 0x2563EB
  }

  func theme(for systemColorScheme: ColorScheme) -> ForgeTheme {
    let base: ForgeTheme
    switch mode {
    case .system:
      base = systemColorScheme == .dark ? .precisionGraphite : .precisionPorcelain
    case .light:
      base = .precisionPorcelain
    case .dark:
      base = .precisionGraphite
    }
    return base.withPrimaryButtonColor(preset: buttonColorPreset, customHex: customButtonColorHex)
  }
}
