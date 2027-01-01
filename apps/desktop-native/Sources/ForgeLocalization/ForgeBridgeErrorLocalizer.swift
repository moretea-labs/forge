import Foundation

/// Translates structured `FORGE_DESKTOP_*` bridge error codes into localized user-facing copy
/// without leaking raw internal codes into the primary message.
/// Resolution order:
/// 1. Exact string-table lookup: `bridge.error.<lowercase_code_without_prefix>`
/// 2. Parameterized HTTP status patterns (`API_HTTP_<status>`, `API_MODELS_HTTP_<status>`)
/// 3. High-frequency module prefix fallback returning clean localized copy
/// 4. Generic bridge error fallback so raw `FORGE_DESKTOP_*` identifiers never leak to users
public enum ForgeBridgeErrorLocalizer {
  public struct LocalizedNotice: Equatable, Sendable {
    public let message: String
    public let diagnosticDetail: String?

    public init(message: String, diagnosticDetail: String? = nil) {
      self.message = message
      self.diagnosticDetail = diagnosticDetail
    }
  }

  private static let prefixKeyMap: [(prefix: String, key: String)] = [
    ("API_MODELS_", "bridge.error.category.apiModels"),
    ("API_ENDPOINT_", "bridge.error.category.apiEndpoint"),
    ("API_STREAM_", "bridge.error.category.apiStream"),
    ("API_PROFILE_", "bridge.error.category.apiProfile"),
    ("API_TOOL_", "bridge.error.category.apiTool"),
    ("LOCAL_VAULT_", "bridge.error.category.localVault"),
    ("BROKERED_CREDENTIAL", "bridge.error.category.credentials"),
    ("CREDENTIAL_", "bridge.error.category.credentials"),
    ("GIT_COMMIT_", "bridge.error.category.gitCommit"),
    ("LOCAL_SETTINGS_", "bridge.error.category.localSettings"),
    ("BOT_TASK_", "bridge.error.category.botTask"),
    ("REQUIREMENT_CREATE_", "bridge.error.category.requirementCreate"),
    ("WORKFLOW_POLICIES_", "bridge.error.category.workflowPolicies"),
    ("SELECTED_SKILL", "bridge.error.category.agent"),
    ("AGENT_", "bridge.error.category.agent"),
  ]

  private static let internalErrorTokens: [String] = [
    "FORGE_DESKTOP_",
    "FORGE_NATIVE_API_",
    "FORGE_NATIVE_BRIDGE_",
    "FORGE_NATIVE_KNOWLEDGE_",
    "FORGE_NATIVE_COMPONENT_",
    "SQLITE_",
    "ECONNREFUSED",
    "ECONNRESET",
    "ETIMEDOUT",
    "ENOTFOUND",
    "EHOSTUNREACH",
    "EADDRINUSE",
    "Error Domain=",
    "NSCocoaErrorDomain",
    "NSPOSIXErrorDomain",
    "NSURLErrorDomain",
    "NSOSStatusErrorDomain",
    "kCFErrorDomain",
    "WKErrorDomain",
  ]

  // Word-bounded match for POSIX/socket codes aligned with DataLoadStatusBanner
  // so short tokens like EIO, EPERM, or EBUSY never false-positive inside ordinary words or identifiers.
  private static let posixSocketTokenPattern =
    #"(?<![A-Za-z0-9_])(?:ENOENT|EACCES|EPERM|ENOSPC|EROFS|ENOTDIR|EISDIR|EBUSY|EMFILE|EIO|EEXIST|ENOTEMPTY|ENFILE|EPIPE|ENETUNREACH|ECONNABORTED|EAGAIN|EWOULDBLOCK|EADDRNOTAVAIL)(?![A-Za-z0-9_])"#

  private static func containsInternalErrorToken(_ text: String) -> Bool {
    if internalErrorTokens.contains(where: { text.contains($0) }) {
      return true
    }
    return text.range(of: posixSocketTokenPattern, options: .regularExpression) != nil
  }

  public static func localize(
    _ raw: String,
    language: ForgeAppLanguage = L10n.currentLanguage
  ) -> String? {
    localizeWithDiagnostics(raw, language: language)?.message
  }

  public static func localizeWithDiagnostics(
    _ raw: String,
    language: ForgeAppLanguage = L10n.currentLanguage
  ) -> LocalizedNotice? {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.hasPrefix("FORGE_NATIVE_API_") {
      return localizeNativeApiCode(trimmed, language: language)
    }
    if let nativeNotice = ForgeNativeBridgeErrorLocalizer.localizeWithDiagnostics(
      trimmed, language: language
    ) {
      return nativeNotice
    }
    if let workflowNotice = localizeWorkflowPackageCode(trimmed, language: language) {
      return workflowNotice
    }
    guard trimmed.hasPrefix("FORGE_DESKTOP_") else { return nil }

    let parts = trimmed.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false)
    let code = String(parts[0]).trimmingCharacters(in: .whitespacesAndNewlines)
    let detail =
      parts.count > 1 ? String(parts[1]).trimmingCharacters(in: .whitespacesAndNewlines) : ""
    let suffix = String(code.dropFirst("FORGE_DESKTOP_".count))

    // 1. Exact key lookup
    let exactKey = "bridge.error.\(suffix.lowercased())"
    if let template = L10n.tIfExists(exactKey, language: language) {
      let includeDetail = !detail.isEmpty && !containsInternalErrorToken(detail)
      let message = includeDetail ? "\(template) (\(detail))" : template
      return LocalizedNotice(message: message, diagnosticDetail: trimmed)
    }

    // 2. HTTP status code patterns
    if suffix.hasPrefix("API_MODELS_HTTP_") {
      let status = String(suffix.dropFirst("API_MODELS_HTTP_".count))
      if status.allSatisfy(\.isNumber), !status.isEmpty {
        let template = L10n.t("bridge.error.apiModelsHttpStatus", language: language)
        return LocalizedNotice(
          message: String(format: template, status),
          diagnosticDetail: trimmed
        )
      }
    }
    if suffix.hasPrefix("API_HTTP_") {
      let status = String(suffix.dropFirst("API_HTTP_".count))
      if status.allSatisfy(\.isNumber), !status.isEmpty {
        let template = L10n.t("bridge.error.apiHttpStatus", language: language)
        return LocalizedNotice(
          message: String(format: template, status),
          diagnosticDetail: trimmed
        )
      }
    }

    // 3. Category prefix fallback without exposing the raw internal code in primary copy
    for entry in prefixKeyMap where suffix.hasPrefix(entry.prefix) {
      if let template = L10n.tIfExists(entry.key, language: language) {
        return LocalizedNotice(message: template, diagnosticDetail: trimmed)
      }
    }

    // 4. Generic fallback so unknown FORGE_DESKTOP_* codes stay inside collapsible diagnostics
    if let generic = L10n.tIfExists("bridge.error.generic", language: language) {
      return LocalizedNotice(message: generic, diagnosticDetail: trimmed)
    }

    return nil
  }

  private static func localizeNativeApiCode(
    _ trimmed: String,
    language: ForgeAppLanguage
  ) -> LocalizedNotice? {
    let parts = trimmed.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false)
    let code = String(parts[0]).trimmingCharacters(in: .whitespacesAndNewlines)
    let suffix = String(code.dropFirst("FORGE_NATIVE_API_".count))

    let exactKey = "bridge.error.native_api_\(suffix.lowercased())"
    if let template = L10n.tIfExists(exactKey, language: language) {
      return LocalizedNotice(message: template, diagnosticDetail: trimmed)
    }

    let fallbackKey: String
    switch suffix {
    case "TIMEOUT", "LINE_TOO_LONG", "READ_FAILED":
      fallbackKey = "bridge.error.category.apiStream"
    case "PROVIDER_INVALID", "EFFECTS_INVALID", "MESSAGES_REQUIRED",
      "REQUEST_INVALID", "REQUEST_TOO_LARGE", "INVALID_ARGUMENTS", "JSON_INVALID":
      fallbackKey = "bridge.error.category.apiProfile"
    default:
      fallbackKey = "bridge.error.generic"
    }

    if let template = L10n.tIfExists(fallbackKey, language: language) {
      return LocalizedNotice(message: template, diagnosticDetail: trimmed)
    }
    return nil
  }

  private static func localizedBridgeNotice(
    _ trimmed: String,
    language: ForgeAppLanguage
  ) -> LocalizedNotice? {
    if let localized = localizeWithDiagnostics(trimmed, language: language) {
      return localized
    }
    if let range = trimmed.range(
      of:
        "(?:WORKFLOW_PACKAGE_[A-Za-z0-9_]+|WORKFLOW_CAPABILITY_PROJECT_INSTALL_REQUIRES_PROJECT_CONTENT_AUTHORITY)(?::[^\\s）)]*)?",
      options: .regularExpression)
    {
      let rawCode = String(trimmed[range])
      if let localized = localizeWorkflowPackageCode(rawCode, language: language) {
        return LocalizedNotice(message: localized.message, diagnosticDetail: trimmed)
      }
    }
    if let range = trimmed.range(
      of:
        "(?:FORGE_DESKTOP_|FORGE_NATIVE_API_|FORGE_NATIVE_BRIDGE_|FORGE_NATIVE_KNOWLEDGE_|FORGE_NATIVE_COMPONENT_)[A-Za-z0-9_]+(?::[^\\s）)]*)?",
      options: .regularExpression)
    {
      let rawCode = String(trimmed[range])
      if let localized = localizeWithDiagnostics(rawCode, language: language) {
        return LocalizedNotice(message: localized.message, diagnosticDetail: trimmed)
      }
    }
    return nil
  }

  private static func localizeWorkflowPackageCode(
    _ trimmed: String,
    language: ForgeAppLanguage
  ) -> LocalizedNotice? {
    let keyMap: [(prefix: String, key: String)] = [
      (
        "WORKFLOW_CAPABILITY_PROJECT_INSTALL_REQUIRES_PROJECT_CONTENT_AUTHORITY",
        "workflow.error.projectInstallRequiresController"
      ),
      ("WORKFLOW_PACKAGE_UNINSTALL_ACTIVE", "workflow.error.uninstallActive"),
      ("WORKFLOW_PACKAGE_UNINSTALL_NONTERMINAL_RUNS", "workflow.error.uninstallNonterminalRuns"),
      ("WORKFLOW_PACKAGE_UNINSTALL_REVISION_CONFLICT", "workflow.error.uninstallRevisionConflict"),
      ("WORKFLOW_PACKAGE_UNINSTALL_NOT_INSTALLED", "workflow.error.uninstallNotInstalled"),
      ("WORKFLOW_PACKAGE_UNINSTALL_NOT_AUTHORIZED", "workflow.error.uninstallNotAuthorized"),
      ("WORKFLOW_PACKAGE_UNINSTALL_PACKAGE_IDENTITY_REQUIRED", "workflow.error.uninstallPackageIdentityRequired"),
      ("WORKFLOW_PACKAGE_UNINSTALL_INSTALLATION_IDENTITY_MISMATCH", "workflow.error.uninstallIdentityMismatch"),
      ("WORKFLOW_PACKAGE_UPDATE_NOT_INSTALLED", "workflow.error.updateNotInstalled"),
    ]
    for entry in keyMap where trimmed.hasPrefix(entry.prefix) {
      if let message = L10n.tIfExists(entry.key, language: language) {
        return LocalizedNotice(message: message, diagnosticDetail: trimmed)
      }
    }
    return nil
  }

  /// Prepares any workspace notice/error string for UI display by separating a friendly message
  /// from optional collapsible diagnostic details (such as raw `FORGE_DESKTOP_*` codes or
  /// internal POSIX/socket/SQLite/Foundation error tokens).
  public static func presentableNotice(
    _ raw: String,
    language: ForgeAppLanguage = L10n.currentLanguage
  ) -> LocalizedNotice {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if let localized = localizedBridgeNotice(trimmed, language: language) {
      return localized
    }
    if containsInternalErrorToken(trimmed),
      let generic = L10n.tIfExists("bridge.error.generic", language: language)
    {
      return LocalizedNotice(message: generic, diagnosticDetail: trimmed)
    }
    return LocalizedNotice(message: trimmed, diagnosticDetail: nil)
  }

  /// Formats any raw error into a user-facing message plus optional diagnostic detail.
  /// Known/unknown `FORGE_DESKTOP_*` codes map to localized copy; other raw errors fall back
  /// to `fallbackKey` while preserving the original text for collapsible diagnostics.
  public static func contextualNotice(
    _ raw: String,
    fallbackKey: String,
    language: ForgeAppLanguage = L10n.currentLanguage
  ) -> LocalizedNotice {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if let localized = localizedBridgeNotice(trimmed, language: language) {
      return localized
    }
    let fallback = L10n.t(fallbackKey, language: language)
    return LocalizedNotice(
      message: fallback,
      diagnosticDetail: trimmed.isEmpty ? nil : trimmed
    )
  }
}
