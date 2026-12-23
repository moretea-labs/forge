import Foundation
import SwiftUI

/// User-selectable display language for Forge Desktop.
public enum ForgeAppLanguage: String, CaseIterable, Identifiable, Sendable {
  case system
  case zhHans = "zh-Hans"
  case en

  public var id: String { rawValue }

  public var title: String {
    switch self {
    case .system: return L10n.t("language.system")
    case .zhHans: return "简体中文"
    case .en: return "English"
    }
  }

  /// Resolves `.system` against `Locale.preferredLanguages` into `"zh-Hans"` or `"en"`.
  public var resolvedBundleCode: String {
    switch self {
    case .zhHans:
      return "zh-Hans"
    case .en:
      return "en"
    case .system:
      let preferred = Locale.preferredLanguages.first?.lowercased() ?? "en"
      return preferred.hasPrefix("zh") ? "zh-Hans" : "en"
    }
  }

  public var locale: Locale {
    Locale(identifier: resolvedBundleCode)
  }
}

/// Persistent observable language preference store supporting live in-app switching without restart.
@MainActor
public final class ForgeLanguageStore: ObservableObject {
  public static let shared = ForgeLanguageStore()
  private static let storageKey = "forge.app.language"

  @Published public var language: ForgeAppLanguage {
    didSet {
      UserDefaults.standard.set(language.rawValue, forKey: Self.storageKey)
      L10n.setActiveLanguage(language)
    }
  }

  public var resolvedLocale: Locale { language.locale }
  public var resolvedLocaleId: String { language.resolvedBundleCode }

  public init() {
    let resolved = L10n.defaultInitialLanguage()
    self.language = resolved
    L10n.setActiveLanguage(resolved)
  }
}

private struct ForgeLocaleIdKey: EnvironmentKey {
  static let defaultValue: String = L10n.activeBundleCode
}

extension EnvironmentValues {
  /// Propagates live language changes across SwiftUI views without resetting `@State`.
  public var forgeLocaleId: String {
    get { self[ForgeLocaleIdKey.self] }
    set { self[ForgeLocaleIdKey.self] = newValue }
  }
}

/// Thread-safe localization lookup backed by `zh-Hans.lproj` / `en.lproj` resource bundles.
/// Resolves resources cleanly both inside packaged `Forge.app/Contents/Resources` and `swift test`.
public enum L10n {
  private static let bundleName = "ForgeLocalization_ForgeLocalization.bundle"
  private static let lock = NSLock()
  static func defaultInitialLanguage() -> ForgeAppLanguage {
    if let env = ProcessInfo.processInfo.environment["FORGE_APP_LANGUAGE"],
      let override = ForgeAppLanguage(rawValue: env)
    {
      return override
    }
    if ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil
      || ProcessInfo.processInfo.environment["XCTestBundlePath"] != nil
      || NSClassFromString("XCTestCase") != nil
    {
      return .zhHans
    }
    let raw =
      UserDefaults.standard.string(forKey: "forge.app.language") ?? ForgeAppLanguage.system.rawValue
    return ForgeAppLanguage(rawValue: raw) ?? .system
  }

  private static var _activeLanguage: ForgeAppLanguage = defaultInitialLanguage()
  private static var cachedBundles: [String: Bundle] = [:]

  public static var currentLanguage: ForgeAppLanguage {
    lock.lock()
    defer { lock.unlock() }
    return _activeLanguage
  }

  public static var activeBundleCode: String {
    currentLanguage.resolvedBundleCode
  }

  public static func setActiveLanguage(_ language: ForgeAppLanguage) {
    lock.lock()
    _activeLanguage = language
    lock.unlock()
  }

  /// Looks up a localized string for `key` in the current active language.
  public static func t(_ key: String) -> String {
    t(key, language: currentLanguage)
  }

  /// Looks up a localized format string for `key` and interpolates `args`.
  public static func t(_ key: String, _ args: CVarArg...) -> String {
    let format = t(key, language: currentLanguage)
    return String(format: format, locale: currentLanguage.locale, arguments: args)
  }

  /// Looks up a localized string for `key` in an explicit language (useful for tests).
  /// Falls back to English (`en`) when a key is missing in the requested locale.
  public static func t(_ key: String, language: ForgeAppLanguage) -> String {
    tIfExists(key, language: language) ?? key
  }

  /// Looks up a localized string for `key` and returns `nil` when no matching entry exists
  /// in either the requested language or the English (`en`) fallback bundle.
  public static func tIfExists(_ key: String, language: ForgeAppLanguage = currentLanguage)
    -> String?
  {
    let code = language.resolvedBundleCode
    if let bundle = localizedBundle(for: code) {
      let value = bundle.localizedString(forKey: key, value: nil, table: "Localizable")
      if value != key { return value }
    }
    if code != "en", let fallback = localizedBundle(for: "en") {
      let value = fallback.localizedString(forKey: key, value: nil, table: "Localizable")
      if value != key { return value }
    }
    return nil
  }

  /// Looks up a localized format string for `key` in an explicit language and interpolates `args`.
  public static func t(_ key: String, language: ForgeAppLanguage, _ args: CVarArg...) -> String {
    let format = t(key, language: language)
    return String(format: format, locale: language.locale, arguments: args)
  }

  public static func releaseText(_ key: String) -> String {
    localizedBundle(for: activeBundleCode)?.localizedString(
      forKey: key, value: nil, table: "ReleaseSprint") ?? key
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
    // 1. Packaged Forge.app/Contents/Resources/ForgeLocalization_ForgeLocalization.bundle
    if let resourceURL = Bundle.main.resourceURL {
      let embedded = resourceURL.appendingPathComponent(bundleName)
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
      if bundle.bundleURL.lastPathComponent == bundleName {
        return bundle
      }
      if let nested = bundle.url(
        forResource: "ForgeLocalization_ForgeLocalization", withExtension: "bundle"
      ), let nestedBundle = Bundle(url: nested) {
        return nestedBundle
      }
    }

    // 4. SwiftPM Bundle.module (active during `swift test` and `.build` runs)
    return Bundle.module
  }
}
