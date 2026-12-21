import Foundation

/// Translates structured `FORGE_DESKTOP_*` bridge error codes into localized user-facing copy.
/// Resolution order:
/// 1. Exact string-table lookup: `bridge.error.<lowercase_code_without_prefix>`
/// 2. Parameterized HTTP status patterns (`API_HTTP_<status>`, `API_MODELS_HTTP_<status>`)
/// 3. High-frequency module prefix fallback keeping the exact code for diagnostics.
public enum ForgeBridgeErrorLocalizer {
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
    ("AGENT_", "bridge.error.category.agent"),
  ]

  public static func localize(
    _ raw: String,
    language: ForgeAppLanguage = L10n.currentLanguage
  ) -> String? {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard trimmed.hasPrefix("FORGE_DESKTOP_") else { return nil }

    let parts = trimmed.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false)
    let code = String(parts[0]).trimmingCharacters(in: .whitespacesAndNewlines)
    let detail = parts.count > 1 ? String(parts[1]).trimmingCharacters(in: .whitespacesAndNewlines) : ""
    let suffix = String(code.dropFirst("FORGE_DESKTOP_".count))

    // 1. Exact key lookup
    let exactKey = "bridge.error.\(suffix.lowercased())"
    if let template = L10n.tIfExists(exactKey, language: language) {
      return detail.isEmpty ? template : "\(template) (\(detail))"
    }

    // 2. HTTP status code patterns
    if suffix.hasPrefix("API_MODELS_HTTP_") {
      let status = String(suffix.dropFirst("API_MODELS_HTTP_".count))
      if status.allSatisfy(\.isNumber), !status.isEmpty {
        let template = L10n.t("bridge.error.apiModelsHttpStatus", language: language)
        return String(format: template, status)
      }
    }
    if suffix.hasPrefix("API_HTTP_") {
      let status = String(suffix.dropFirst("API_HTTP_".count))
      if status.allSatisfy(\.isNumber), !status.isEmpty {
        let template = L10n.t("bridge.error.apiHttpStatus", language: language)
        return String(format: template, status)
      }
    }

    // 3. Category prefix fallback preserving technical code
    for entry in prefixKeyMap where suffix.hasPrefix(entry.prefix) {
      if let template = L10n.tIfExists(entry.key, language: language) {
        return String(format: template, code)
      }
    }

    return nil
  }
}
