import Foundation

/// Translates structured `FORGE_NATIVE_KNOWLEDGE_*` bridge error codes into localized
/// user-facing notices without leaking raw internal codes into the primary message.
///
/// Reuses existing `bridge.error.*` localization keys so this helper can be wired into
/// `ForgeBridgeErrorLocalizer` without editing shared string catalogs.
public enum ForgeNativeKnowledgeErrorLocalizer {
  private static let prefix = "FORGE_NATIVE_KNOWLEDGE_"

  public static func localize(
    _ raw: String,
    language: ForgeAppLanguage = L10n.currentLanguage
  ) -> String? {
    localizeWithDiagnostics(raw, language: language)?.message
  }

  public static func localizeWithDiagnostics(
    _ raw: String,
    language: ForgeAppLanguage = L10n.currentLanguage
  ) -> ForgeBridgeErrorLocalizer.LocalizedNotice? {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard trimmed.hasPrefix(prefix) else { return nil }

    let parts = trimmed.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false)
    let code = String(parts[0]).trimmingCharacters(in: .whitespacesAndNewlines)
    let suffix = String(code.dropFirst(prefix.count))

    let exactKey = "bridge.error.native_knowledge_\(suffix.lowercased())"
    if let template = L10n.tIfExists(exactKey, language: language) {
      return ForgeBridgeErrorLocalizer.LocalizedNotice(message: template, diagnosticDetail: trimmed)
    }

    let fallbackKey = categoryKey(forSuffix: suffix)
    if let template = L10n.tIfExists(fallbackKey, language: language) {
      return ForgeBridgeErrorLocalizer.LocalizedNotice(message: template, diagnosticDetail: trimmed)
    }
    return nil
  }

  public static func presentableNotice(
    _ raw: String,
    language: ForgeAppLanguage = L10n.currentLanguage
  ) -> ForgeBridgeErrorLocalizer.LocalizedNotice {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if let localized = localizeWithDiagnostics(trimmed, language: language) {
      return localized
    }
    if let range = trimmed.range(
      of: "FORGE_NATIVE_KNOWLEDGE_[A-Z0-9_]+(?::[^\\s）)]*)?",
      options: .regularExpression)
    {
      let rawCode = String(trimmed[range])
      if let localized = localizeWithDiagnostics(rawCode, language: language) {
        return ForgeBridgeErrorLocalizer.LocalizedNotice(
          message: localized.message,
          diagnosticDetail: trimmed
        )
      }
    }
    return ForgeBridgeErrorLocalizer.LocalizedNotice(message: trimmed, diagnosticDetail: nil)
  }

  private static func categoryKey(forSuffix suffix: String) -> String {
    switch suffix {
    case "WRITE_REQUIRES_FULL_ACCESS":
      return "bridge.error.category.workflowPolicies"
    case "INPUT_INVALID", "FEEDBACK_INPUT_INVALID":
      return "bridge.error.category.agent"
    case "WRITE_UNCONFIRMED", "FEEDBACK_UNCONFIRMED":
      return "bridge.error.generic"
    default:
      return "bridge.error.generic"
    }
  }
}
