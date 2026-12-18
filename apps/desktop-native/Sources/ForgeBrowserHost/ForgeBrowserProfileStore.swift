import CryptoKit
import Foundation
import WebKit

/// Deterministic multi-profile WKWebsiteDataStore manager.
/// On macOS 14+, each named profile receives its own persistent isolated storage (cookies, localStorage, IndexedDB).
@MainActor
public final class ForgeBrowserProfileStore {
  public nonisolated static let builtInProfiles: [(id: String, label: String)] = [
    ("default", L10n.t("browser.profile.default")),
    ("developer", L10n.t("browser.profile.development")),
    ("growth", L10n.t("browser.profile.marketing")),
    ("testing", L10n.t("browser.profile.testing")),
  ]

  private var cache: [String: WKWebsiteDataStore] = [:]
  private let ephemeral: Bool

  public init(ephemeral: Bool = false) {
    self.ephemeral = ephemeral
  }

  private nonisolated static let invalidProfileIdCharsRegex = try? NSRegularExpression(
    pattern: "[^a-z0-9_-]"
  )

  public nonisolated static func normalizeProfileId(_ raw: String?) -> String {
    let lowered = (raw ?? "")
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .lowercased()
    let cleaned: String
    if let regex = invalidProfileIdCharsRegex {
      let range = NSRange(lowered.startIndex..<lowered.endIndex, in: lowered)
      cleaned = regex.stringByReplacingMatches(
        in: lowered, options: [], range: range, withTemplate: "-")
    } else {
      cleaned = lowered
    }
    return cleaned.isEmpty ? "default" : String(cleaned.prefix(32))
  }

  public nonisolated static func deterministicUUID(for profileId: String) -> UUID {
    let digest = SHA256.hash(data: Data("forge.browser.profile:\(profileId)".utf8))
    var bytes = Array(digest.prefix(16))
    bytes[6] = (bytes[6] & 0x0F) | 0x50
    bytes[8] = (bytes[8] & 0x3F) | 0x80
    return UUID(
      uuid: (
        bytes[0], bytes[1], bytes[2], bytes[3],
        bytes[4], bytes[5], bytes[6], bytes[7],
        bytes[8], bytes[9], bytes[10], bytes[11],
        bytes[12], bytes[13], bytes[14], bytes[15]
      ))
  }

  public func dataStore(for rawProfile: String?) -> (profileId: String, store: WKWebsiteDataStore) {
    let profileId = Self.normalizeProfileId(rawProfile)
    if let existing = cache[profileId] {
      return (profileId, existing)
    }
    let store: WKWebsiteDataStore
    if ephemeral {
      store = .nonPersistent()
    } else if profileId == "default" {
      store = .default()
    } else if #available(macOS 14.0, *) {
      store = WKWebsiteDataStore(forIdentifier: Self.deterministicUUID(for: profileId))
    } else {
      store = .default()
    }
    cache[profileId] = store
    return (profileId, store)
  }

  public func clearData(for rawProfile: String?) async -> String {
    let (profileId, store) = dataStore(for: rawProfile)
    await store.removeData(
      ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(), modifiedSince: .distantPast)
    return profileId
  }

  nonisolated static func domainMatches(cookieDomain rawCookieDomain: String, filter rawFilter: String) -> Bool {
    let cookieDomain = rawCookieDomain.lowercased()
    let filter = rawFilter.lowercased()
    let bare = cookieDomain.hasPrefix(".") ? String(cookieDomain.dropFirst()) : cookieDomain
    return bare == filter || bare.hasSuffix(".\(filter)") || filter.hasSuffix(".\(bare)")
  }

  public func listCookies(for rawProfile: String?, domain: String? = nil) async -> (
    profileId: String, cookies: [ForgeBrowserCookieRecord]
  ) {
    let (profileId, store) = dataStore(for: rawProfile)
    let all = await store.httpCookieStore.allCookies()
    let domainFilter = domain?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let filtered = all.filter { cookie in
      guard let filter = domainFilter, !filter.isEmpty else { return true }
      return Self.domainMatches(cookieDomain: cookie.domain, filter: filter)
    }
    let records = filtered.map { cookie in
      ForgeBrowserCookieRecord(
        name: cookie.name,
        value: cookie.value,
        domain: cookie.domain,
        path: cookie.path,
        isSecure: cookie.isSecure,
        isHTTPOnly: cookie.isHTTPOnly,
        expiresAt: cookie.expiresDate.map { ForgeBrowserISO8601.string(from: $0) }
      )
    }
    return (profileId, records)
  }

  public func setCookie(
    for rawProfile: String?,
    name: String,
    value: String,
    domain: String,
    path: String = "/",
    isSecure: Bool = false,
    isHTTPOnly: Bool = false,
    expiresAt: Date? = nil
  ) async throws -> (profileId: String, cookie: ForgeBrowserCookieRecord) {
    let (profileId, store) = dataStore(for: rawProfile)
    var props: [HTTPCookiePropertyKey: Any] = [
      .name: name,
      .value: value,
      .domain: domain,
      .path: path.isEmpty ? "/" : path,
    ]
    if isSecure { props[.secure] = "TRUE" }
    if isHTTPOnly { props[HTTPCookiePropertyKey("HttpOnly")] = "TRUE" }
    if let expiresAt { props[.expires] = expiresAt }
    guard let cookie = HTTPCookie(properties: props) else {
      throw ForgeBrowserError.unsupportedAction("Invalid cookie parameters for \(name)@\(domain)")
    }
    await store.httpCookieStore.setCookie(cookie)
    return (
      profileId,
      ForgeBrowserCookieRecord(
        name: cookie.name,
        value: cookie.value,
        domain: cookie.domain,
        path: cookie.path,
        isSecure: cookie.isSecure,
        isHTTPOnly: cookie.isHTTPOnly,
        expiresAt: cookie.expiresDate.map { ForgeBrowserISO8601.string(from: $0) }
      )
    )
  }

  public func deleteCookie(
    for rawProfile: String?,
    name: String,
    domain: String? = nil,
    path: String? = nil
  ) async -> (profileId: String, deleted: Int) {
    let (profileId, store) = dataStore(for: rawProfile)
    let all = await store.httpCookieStore.allCookies()
    let domainFilter = domain?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    var count = 0
    for cookie in all where cookie.name == name {
      if let filter = domainFilter, !filter.isEmpty {
        guard Self.domainMatches(cookieDomain: cookie.domain, filter: filter)
        else { continue }
      }
      if let path, !path.isEmpty, cookie.path != path { continue }
      await store.httpCookieStore.deleteCookie(cookie)
      count += 1
    }
    return (profileId, count)
  }
}

extension ForgeBrowserStore {
  public func activateTab(tabId: String) throws -> ForgeBrowserTabSnapshot {
    guard let session = sessions[tabId] else { throw ForgeBrowserError.tabNotFound(tabId) }
    session.snapshot.background = false
    selectedTabId = tabId
    addressInput = session.snapshot.url
    publishTabUpdate(session.snapshot)
    return session.snapshot
  }

  public func listCookies(profile: String?, domain: String? = nil) async -> (
    profileId: String, cookies: [ForgeBrowserCookieRecord]
  ) {
    await profileStore.listCookies(for: profile ?? activeProfile, domain: domain)
  }

  public func setCookie(
    profile: String?,
    name: String,
    value: String,
    domain: String,
    path: String = "/",
    isSecure: Bool = false,
    isHTTPOnly: Bool = false,
    expiresAt: Date? = nil
  ) async throws -> (profileId: String, cookie: ForgeBrowserCookieRecord) {
    try await profileStore.setCookie(
      for: profile ?? activeProfile,
      name: name,
      value: value,
      domain: domain,
      path: path,
      isSecure: isSecure,
      isHTTPOnly: isHTTPOnly,
      expiresAt: expiresAt
    )
  }

  public func deleteCookie(
    profile: String?, name: String, domain: String? = nil, path: String? = nil
  ) async -> (profileId: String, deleted: Int) {
    await profileStore.deleteCookie(
      for: profile ?? activeProfile, name: name, domain: domain, path: path)
  }

  public func storageGet(tabId: String, kind: String, key: String?) async throws -> Any {
    let normalizedKind = kind == "session" ? "session" : "local"
    let area = normalizedKind == "session" ? "sessionStorage" : "localStorage"
    if let key {
      let keyJSON =
        String(data: try JSONSerialization.data(withJSONObject: [key]), encoding: .utf8) ?? "[]"
      let script =
        "const k = (\(keyJSON))[0]; return { kind: '\(normalizedKind)', key: k, value: window.\(area).getItem(k) };"
      return try await evaluateScript(tabId: tabId, script: script)
    } else {
      let script =
        "const s = window.\(area); const out = {}; for (let i = 0; i < s.length; i++) { const k = s.key(i); if (k !== null) out[k] = s.getItem(k); } return { kind: '\(normalizedKind)', entries: out };"
      return try await evaluateScript(tabId: tabId, script: script)
    }
  }

  public func storageSet(tabId: String, kind: String, key: String, value: String?, remove: Bool)
    async throws -> Any
  {
    let normalizedKind = kind == "session" ? "session" : "local"
    let area = normalizedKind == "session" ? "sessionStorage" : "localStorage"
    let payload: [Any] = [key, value ?? NSNull()]
    let payloadJSON =
      String(data: try JSONSerialization.data(withJSONObject: payload), encoding: .utf8) ?? "[]"
    if remove {
      let script =
        "const [k] = \(payloadJSON); window.\(area).removeItem(k); return { ok: true, kind: '\(normalizedKind)', key: k, removed: true };"
      return try await evaluateScript(tabId: tabId, script: script)
    } else {
      let script =
        "const [k, v] = \(payloadJSON); window.\(area).setItem(k, String(v ?? '')); return { ok: true, kind: '\(normalizedKind)', key: k };"
      return try await evaluateScript(tabId: tabId, script: script)
    }
  }
}
