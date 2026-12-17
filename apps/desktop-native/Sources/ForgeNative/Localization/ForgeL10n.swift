import Foundation
import SwiftUI

/// User-selectable display language for Forge Desktop.
enum ForgeAppLanguage: String, CaseIterable, Identifiable, Sendable {
  case system
  case zhHans = "zh-Hans"
  case en

  var id: String { rawValue }

  var title: String {
    switch self {
    case .system: return L10n.t("language.system")
    case .zhHans: return "简体中文"
    case .en: return "English"
    }
  }

  /// Resolves `.system` against `Locale.preferredLanguages` into `"zh-Hans"` or `"en"`.
  var resolvedBundleCode: String {
    switch self {
    case .zhHans:
      return "zh-Hans"
    case .en:
      return "en"
    case .system:
      let preferred = Locale.preferredLanguages.first?.lowercased() ?? "zh-hans"
      return preferred.hasPrefix("zh") ? "zh-Hans" : "en"
    }
  }

  var locale: Locale {
    Locale(identifier: resolvedBundleCode)
  }
}

/// Persistent observable language preference store supporting live in-app switching without restart.
@MainActor
final class ForgeLanguageStore: ObservableObject {
  static let shared = ForgeLanguageStore()
  private static let storageKey = "forge.app.language"

  @Published var language: ForgeAppLanguage {
    didSet {
      UserDefaults.standard.set(language.rawValue, forKey: Self.storageKey)
      L10n.setActiveLanguage(language)
    }
  }

  var resolvedLocale: Locale { language.locale }
  var resolvedLocaleId: String { language.resolvedBundleCode }

  init() {
    let raw =
      UserDefaults.standard.string(forKey: Self.storageKey) ?? ForgeAppLanguage.system.rawValue
    let resolved = ForgeAppLanguage(rawValue: raw) ?? .system
    self.language = resolved
    L10n.setActiveLanguage(resolved)
  }
}

private struct ForgeLocaleIdKey: EnvironmentKey {
  static let defaultValue: String = L10n.activeBundleCode
}

extension EnvironmentValues {
  /// Propagates live language changes across SwiftUI views without resetting `@State`.
  var forgeLocaleId: String {
    get { self[ForgeLocaleIdKey.self] }
    set { self[ForgeLocaleIdKey.self] = newValue }
  }
}

/// Thread-safe localization lookup backed by `zh-Hans.lproj` / `en.lproj` resource bundles.
/// Resolves resources cleanly both inside packaged `Forge.app/Contents/Resources` and `swift test`.
enum L10n {
  private static let lock = NSLock()
  private static var _activeLanguage: ForgeAppLanguage = {
    let raw =
      UserDefaults.standard.string(forKey: "forge.app.language") ?? ForgeAppLanguage.system.rawValue
    return ForgeAppLanguage(rawValue: raw) ?? .system
  }()
  private static var cachedBundles: [String: Bundle] = [:]

  static var currentLanguage: ForgeAppLanguage {
    lock.lock()
    defer { lock.unlock() }
    return _activeLanguage
  }

  static var activeBundleCode: String {
    currentLanguage.resolvedBundleCode
  }

  static func setActiveLanguage(_ language: ForgeAppLanguage) {
    lock.lock()
    _activeLanguage = language
    lock.unlock()
  }

  /// Looks up a localized string for `key` in the current active language.
  static func t(_ key: String) -> String {
    t(key, language: currentLanguage)
  }

  /// Looks up a localized format string for `key` and interpolates `args`.
  static func t(_ key: String, _ args: CVarArg...) -> String {
    let format = t(key, language: currentLanguage)
    return String(format: format, locale: currentLanguage.locale, arguments: args)
  }

  /// Looks up a localized string for `key` in an explicit language (useful for tests).
  static func t(_ key: String, language: ForgeAppLanguage) -> String {
    let code = language.resolvedBundleCode
    if let bundle = localizedBundle(for: code) {
      let value = bundle.localizedString(forKey: key, value: nil, table: "Localizable")
      if value != key { return value }
    }
    if code != "zh-Hans", let fallback = localizedBundle(for: "zh-Hans") {
      let value = fallback.localizedString(forKey: key, value: nil, table: "Localizable")
      if value != key { return value }
    }
    return key
  }

  /// Looks up a localized format string for `key` in an explicit language and interpolates `args`.
  static func t(_ key: String, language: ForgeAppLanguage, _ args: CVarArg...) -> String {
    let format = t(key, language: language)
    return String(format: format, locale: language.locale, arguments: args)
  }

  private static func localizedBundle(for code: String) -> Bundle? {
    lock.lock()
    if let existing = cachedBundles[code] {
      lock.unlock()
      return existing
    }
    lock.unlock()

    guard let base = resolveBaseResourceBundle() else { return nil }
    let lprojPath =
      base.path(forResource: code, ofType: "lproj")
      ?? base.path(forResource: code.lowercased(), ofType: "lproj")
    let resolved = lprojPath.flatMap(Bundle.init(path:)) ?? base

    lock.lock()
    cachedBundles[code] = resolved
    lock.unlock()
    return resolved
  }

  private static func resolveBaseResourceBundle() -> Bundle? {
    // 1. Packaged Forge.app/Contents/Resources/ForgeNative_ForgeNative.bundle
    if let resourceURL = Bundle.main.resourceURL {
      let embedded = resourceURL.appendingPathComponent("ForgeNative_ForgeNative.bundle")
      if let bundle = Bundle(url: embedded) {
        return bundle
      }
      // 2. Direct .lproj folders inside Forge.app/Contents/Resources/
      if FileManager.default.fileExists(
        atPath: resourceURL.appendingPathComponent("zh-Hans.lproj/Localizable.strings").path
      ) {
        return Bundle.main
      }
    }

    // 3. Any already-loaded bundle matching SwiftPM's resource bundle name
    for bundle in Bundle.allBundles + Bundle.allFrameworks {
      if bundle.bundleURL.lastPathComponent == "ForgeNative_ForgeNative.bundle" {
        return bundle
      }
      if let nested = bundle.url(
        forResource: "ForgeNative_ForgeNative", withExtension: "bundle"
      ), let nestedBundle = Bundle(url: nested) {
        return nestedBundle
      }
    }

    // 4. SwiftPM Bundle.module (active during `swift test` and `.build` runs)
    return Bundle.module
  }
}
