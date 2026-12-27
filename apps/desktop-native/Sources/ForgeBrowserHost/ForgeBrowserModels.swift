import Foundation

/// Thread-safe shared ISO-8601 formatter for `ForgeBrowserHost`.
public enum ForgeBrowserISO8601 {
  private static let lock = NSLock()
  private static let formatter = ISO8601DateFormatter()

  public static func nowString() -> String {
    lock.withLock { formatter.string(from: Date()) }
  }

  public static func string(from date: Date) -> String {
    lock.withLock { formatter.string(from: date) }
  }

  public static func date(from string: String) -> Date? {
    lock.withLock { formatter.date(from: string) }
  }
}

public enum ForgeBrowserControlState: String, Codable, Equatable, Sendable {
  case idle
  case agentRunning = "agent_running"
  case awaitingHandoff = "awaiting_handoff"
}

/// Strictly non-secret metadata for a matching credential authorization grant.
/// Never stores passwords, tokens, cookies, or opaque credentialRef values.
public struct ForgeBrowserAuthHintGrant: Codable, Equatable, Sendable {
  public let provider: String
  public let accountBound: Bool
  public let account: String?
  public let expiresAt: String

  public init(
    provider: String,
    accountBound: Bool,
    account: String? = nil,
    expiresAt: String
  ) {
    self.provider = provider
    self.accountBound = accountBound
    self.account = account
    self.expiresAt = expiresAt
  }

  public static func from(dictionary dict: [String: Any]) -> ForgeBrowserAuthHintGrant? {
    guard let provider = dict["provider"] as? String, !provider.isEmpty,
      let expiresAt = dict["expiresAt"] as? String, !expiresAt.isEmpty
    else {
      return nil
    }
    let accountBound = dict["accountBound"] as? Bool ?? false
    let account = (dict["account"] as? String).flatMap { trimmed in
      let s = trimmed.trimmingCharacters(in: .whitespacesAndNewlines)
      return s.isEmpty ? nil : s
    }
    return ForgeBrowserAuthHintGrant(
      provider: provider,
      accountBound: accountBound,
      account: account,
      expiresAt: expiresAt
    )
  }
}

/// Strictly non-secret auth discovery hints projected from `browser-auth-discovery.ts`.
public struct ForgeBrowserAuthHints: Codable, Equatable, Sendable {
  public let detectedAuthPage: Bool
  public let origin: String
  public let browserProvider: String
  public let localVaultAttached: Bool
  public let localVaultUnlocked: Bool
  public let matchingGrants: [ForgeBrowserAuthHintGrant]
  public let recommendedAction: String
  public let requiresHumanSubmitConfirmation: Bool
  public let handoffRecommended: Bool
  public let guidance: String

  public init(
    detectedAuthPage: Bool,
    origin: String,
    browserProvider: String,
    localVaultAttached: Bool,
    localVaultUnlocked: Bool,
    matchingGrants: [ForgeBrowserAuthHintGrant] = [],
    recommendedAction: String,
    requiresHumanSubmitConfirmation: Bool,
    handoffRecommended: Bool,
    guidance: String
  ) {
    self.detectedAuthPage = detectedAuthPage
    self.origin = origin
    self.browserProvider = browserProvider
    self.localVaultAttached = localVaultAttached
    self.localVaultUnlocked = localVaultUnlocked
    self.matchingGrants = matchingGrants
    self.recommendedAction = recommendedAction
    self.requiresHumanSubmitConfirmation = requiresHumanSubmitConfirmation
    self.handoffRecommended = handoffRecommended
    self.guidance = guidance
  }

  public var originHost: String {
    URL(string: origin)?.host ?? origin
  }

  public static func originString(for urlString: String) -> String? {
    guard let url = URL(string: urlString),
      let scheme = url.scheme?.lowercased(),
      scheme == "http" || scheme == "https",
      let host = url.host?.lowercased(),
      !host.isEmpty
    else {
      return nil
    }
    if let port = url.port {
      let isDefaultPort = (scheme == "https" && port == 443) || (scheme == "http" && port == 80)
      if !isDefaultPort {
        return "\(scheme)://\(host):\(port)"
      }
    }
    return "\(scheme)://\(host)"
  }

  public static func from(dictionary dict: [String: Any]) -> ForgeBrowserAuthHints? {
    guard let rawOrigin = dict["origin"] as? String,
      let normalizedOrigin = originString(for: rawOrigin),
      normalizedOrigin.hasPrefix("https://"),
      let browserProvider = dict["browserProvider"] as? String,
      !browserProvider.isEmpty,
      let recommendedAction = dict["recommendedAction"] as? String,
      !recommendedAction.isEmpty
    else {
      return nil
    }
    let detectedAuthPage = dict["detectedAuthPage"] as? Bool ?? false
    let vaultDict = dict["localVault"] as? [String: Any]
    let localVaultAttached =
      dict["localVaultAttached"] as? Bool ?? vaultDict?["nativeOwnerAttached"] as? Bool ?? false
    let localVaultUnlocked =
      dict["localVaultUnlocked"] as? Bool ?? vaultDict?["unlocked"] as? Bool ?? false
    let rawGrants = dict["matchingGrants"] as? [[String: Any]] ?? []
    let grants = rawGrants.compactMap { ForgeBrowserAuthHintGrant.from(dictionary: $0) }
    let requiresHumanSubmitConfirmation = dict["requiresHumanSubmitConfirmation"] as? Bool ?? false
    let handoffRecommended = dict["handoffRecommended"] as? Bool ?? false
    let guidance = dict["guidance"] as? String ?? ""
    return ForgeBrowserAuthHints(
      detectedAuthPage: detectedAuthPage,
      origin: normalizedOrigin,
      browserProvider: browserProvider,
      localVaultAttached: localVaultAttached,
      localVaultUnlocked: localVaultUnlocked,
      matchingGrants: grants,
      recommendedAction: recommendedAction,
      requiresHumanSubmitConfirmation: requiresHumanSubmitConfirmation,
      handoffRecommended: handoffRecommended,
      guidance: guidance
    )
  }
}

public struct ForgeBrowserActionHighlight: Codable, Equatable, Sendable {
  public let x: Double
  public let y: Double
  public let width: Double
  public let height: Double
  public let action: String
  public let intentLabel: String
  public let timestamp: String

  public init(
    x: Double,
    y: Double,
    width: Double,
    height: Double,
    action: String,
    intentLabel: String,
    timestamp: String = ForgeBrowserISO8601.nowString()
  ) {
    let clampedX = min(max(x, 0), 1)
    let clampedY = min(max(y, 0), 1)
    self.x = clampedX
    self.y = clampedY
    self.width = min(max(width, 0), 1 - clampedX)
    self.height = min(max(height, 0), 1 - clampedY)
    self.action = action
    self.intentLabel = intentLabel
    self.timestamp = timestamp
  }

  public var isValidRect: Bool {
    width > 0.001 && height > 0.001
  }

  public static func from(
    rectDictionary dict: [String: Any]?,
    action: String,
    intentLabel: String,
    timestamp: String = ForgeBrowserISO8601.nowString()
  ) -> ForgeBrowserActionHighlight? {
    guard let dict,
      let x = (dict["x"] as? NSNumber)?.doubleValue,
      let y = (dict["y"] as? NSNumber)?.doubleValue,
      let width = (dict["width"] as? NSNumber)?.doubleValue,
      let height = (dict["height"] as? NSNumber)?.doubleValue
    else {
      return nil
    }
    let highlight = ForgeBrowserActionHighlight(
      x: x,
      y: y,
      width: width,
      height: height,
      action: action,
      intentLabel: intentLabel,
      timestamp: timestamp
    )
    return highlight.isValidRect ? highlight : nil
  }
}

public struct ForgeBrowserTabSnapshot: Identifiable, Codable, Equatable, Sendable {
  public let id: String
  public let profile: String
  public var url: String
  public var title: String
  public var isLoading: Bool
  public var canGoBack: Bool
  public var canGoForward: Bool
  public var background: Bool
  public var controlState: ForgeBrowserControlState
  public var handoffReason: String?
  public var lastActionSummary: String?
  public var lastActionHighlight: ForgeBrowserActionHighlight?
  public var authHints: ForgeBrowserAuthHints?
  public var createdAt: String
  public var updatedAt: String

  public init(
    id: String,
    profile: String = "default",
    url: String,
    title: String = "",
    isLoading: Bool = false,
    canGoBack: Bool = false,
    canGoForward: Bool = false,
    background: Bool = false,
    controlState: ForgeBrowserControlState = .idle,
    handoffReason: String? = nil,
    lastActionSummary: String? = nil,
    lastActionHighlight: ForgeBrowserActionHighlight? = nil,
    authHints: ForgeBrowserAuthHints? = nil,
    createdAt: String,
    updatedAt: String
  ) {
    self.id = id
    self.profile = profile
    self.url = url
    self.title = title
    self.isLoading = isLoading
    self.canGoBack = canGoBack
    self.canGoForward = canGoForward
    self.background = background
    self.controlState = controlState
    self.handoffReason = handoffReason
    self.lastActionSummary = lastActionSummary
    self.lastActionHighlight = lastActionHighlight
    self.authHints = authHints
    self.createdAt = createdAt
    self.updatedAt = updatedAt
  }
}

public struct ForgeBrowserDiagnosticEntry: Codable, Equatable, Sendable {
  public let kind: String
  public let message: String
  public let url: String?
  public let status: Int?
  public let timestamp: String

  public init(
    kind: String,
    message: String,
    url: String? = nil,
    status: Int? = nil,
    timestamp: String
  ) {
    self.kind = kind
    self.message = message
    self.url = url
    self.status = status
    self.timestamp = timestamp
  }
}

public struct ForgeBrowserHostManifest: Codable, Equatable, Sendable {
  public let protocolVersion: Int
  public let pid: Int32
  public let endpoint: String
  public let healthEndpoint: String
  public let token: String
  public let startedAt: String
  public let capabilities: [String]

  public init(
    protocolVersion: Int = 1,
    pid: Int32,
    endpoint: String,
    healthEndpoint: String,
    token: String,
    startedAt: String,
    capabilities: [String]
  ) {
    self.protocolVersion = protocolVersion
    self.pid = pid
    self.endpoint = endpoint
    self.healthEndpoint = healthEndpoint
    self.token = token
    self.startedAt = startedAt
    self.capabilities = capabilities
  }
}

public enum ForgeBrowserURLPolicy {
  private static let allowedSchemes: Set<String> = ["http", "https"]

  public static func normalizeAndValidate(_ raw: String) -> URL? {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    if trimmed == "about:blank" {
      return URL(string: "about:blank")
    }
    if trimmed.contains("://") {
      guard let url = URL(string: trimmed),
        let scheme = url.scheme?.lowercased(),
        allowedSchemes.contains(scheme),
        let host = url.host,
        !host.isEmpty
      else {
        return nil
      }
      return url
    }
    if trimmed.contains(":") {
      // Reject non-http(s) schemes such as file:, javascript:, data:, tel:, etc.
      let prefix =
        trimmed.split(separator: ":", maxSplits: 1).first.map(String.init)?.lowercased() ?? ""
      if !prefix.isEmpty && !prefix.contains(".") && prefix != "localhost" {
        return nil
      }
    }
    let lower = trimmed.lowercased()
    let isLocalHost =
      lower == "localhost" || lower.hasPrefix("localhost:") || lower.hasPrefix("localhost/")
      || lower == "127.0.0.1" || lower.hasPrefix("127.0.0.1:") || lower.hasPrefix("127.0.0.1/")
    let candidate = isLocalHost ? "http://\(trimmed)" : "https://\(trimmed)"
    guard let url = URL(string: candidate),
      let scheme = url.scheme?.lowercased(),
      allowedSchemes.contains(scheme),
      let host = url.host,
      !host.isEmpty
    else {
      return nil
    }
    return url
  }

  /// Resolves user address-bar input into a direct HTTP(S) URL when it looks like a
  /// domain/URL, or falls back to a web search URL for natural-language queries while
  /// continuing to block unsafe schemes (`file:`, `javascript:`, `data:`, etc.).
  public static func resolveOmniboxInput(_ raw: String) -> URL? {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }

    let lower = trimmed.lowercased()
    if !trimmed.contains(" ") {
      if lower.contains("://") {
        return normalizeAndValidate(trimmed)
      }
      if lower.contains(":") {
        let prefix = lower.split(separator: ":", maxSplits: 1).first.map(String.init) ?? ""
        if !prefix.isEmpty && !prefix.contains(".") && prefix != "localhost" {
          return nil
        }
        return normalizeAndValidate(trimmed)
      }
      if lower == "localhost" || lower.hasPrefix("localhost/") || lower.contains(".") {
        if let direct = normalizeAndValidate(trimmed) {
          return direct
        }
      }
    }

    var components = URLComponents(string: "https://www.google.com/search")
    components?.queryItems = [URLQueryItem(name: "q", value: trimmed)]
    return components?.url
  }
}

public struct ForgeBrowserActionLogEntry: Identifiable, Codable, Equatable, Sendable {
  public let id: String
  public let action: String
  public let target: String
  public let ok: Bool
  public let timestamp: String

  public init(
    id: String = UUID().uuidString, action: String, target: String, ok: Bool = true,
    timestamp: String
  ) {
    self.id = id
    self.action = action
    self.target = target
    self.ok = ok
    self.timestamp = timestamp
  }
}

public struct ForgeBrowserCookieRecord: Codable, Equatable, Sendable {
  public let name: String
  public let value: String
  public let domain: String
  public let path: String
  public let isSecure: Bool
  public let isHTTPOnly: Bool
  public let expiresAt: String?

  public init(
    name: String,
    value: String,
    domain: String,
    path: String = "/",
    isSecure: Bool = false,
    isHTTPOnly: Bool = false,
    expiresAt: String? = nil
  ) {
    self.name = name
    self.value = value
    self.domain = domain
    self.path = path
    self.isSecure = isSecure
    self.isHTTPOnly = isHTTPOnly
    self.expiresAt = expiresAt
  }
}

public struct ForgeBrowserDialogRecord: Identifiable, Codable, Equatable, Sendable {
  public let id: String
  public let kind: String
  public let message: String
  public let defaultText: String?
  public let accepted: Bool
  public let responseText: String?
  public let timestamp: String

  public init(
    id: String = UUID().uuidString,
    kind: String,
    message: String,
    defaultText: String? = nil,
    accepted: Bool,
    responseText: String? = nil,
    timestamp: String = ForgeBrowserISO8601.nowString()
  ) {
    self.id = id
    self.kind = kind
    self.message = message
    self.defaultText = defaultText
    self.accepted = accepted
    self.responseText = responseText
    self.timestamp = timestamp
  }
}

public struct ForgeBrowserClosedTabRecord: Identifiable, Codable, Equatable, Sendable {
  public let id: String
  public let url: String
  public let title: String
  public let profile: String
  public let closedAt: String

  public init(
    id: String = UUID().uuidString,
    url: String,
    title: String,
    profile: String,
    closedAt: String = ForgeBrowserISO8601.nowString()
  ) {
    self.id = id
    self.url = url
    self.title = title
    self.profile = profile
    self.closedAt = closedAt
  }
}
