import Foundation

/// Translates structured `FORGE_NATIVE_BRIDGE_*`, `FORGE_NATIVE_KNOWLEDGE_*`, and
/// `FORGE_NATIVE_COMPONENT_*` bridge error codes into localized user-facing notices
/// without leaking raw internal codes into the primary message.
///
/// Reuses existing `bridge.error.*` localization keys so this helper can be wired into
/// `ForgeBridgeErrorLocalizer` without editing shared string catalogs.
public enum ForgeNativeBridgeErrorLocalizer {
  private static let bridgePrefix = "FORGE_NATIVE_BRIDGE_"
  private static let knowledgePrefix = "FORGE_NATIVE_KNOWLEDGE_"
  private static let componentPrefix = "FORGE_NATIVE_COMPONENT_"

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
    let matchedPrefix: String
    let keyPrefix: String
    if trimmed.hasPrefix(bridgePrefix) {
      matchedPrefix = bridgePrefix
      keyPrefix = "bridge.error.native_bridge_"
    } else if trimmed.hasPrefix(knowledgePrefix) {
      return ForgeNativeKnowledgeErrorLocalizer.localizeWithDiagnostics(trimmed, language: language)
    } else if trimmed.hasPrefix(componentPrefix) {
      matchedPrefix = componentPrefix
      keyPrefix = "bridge.error.native_component_"
    } else {
      return nil
    }

    let parts = trimmed.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false)
    let code = String(parts[0]).trimmingCharacters(in: .whitespacesAndNewlines)
    let suffix = String(code.dropFirst(matchedPrefix.count))

    let exactKey = "\(keyPrefix)\(suffix.lowercased())"
    if let template = L10n.tIfExists(exactKey, language: language) {
      return ForgeBridgeErrorLocalizer.LocalizedNotice(message: template, diagnosticDetail: trimmed)
    }

    let fallbackKey = categoryKey(forPrefix: matchedPrefix, suffix: suffix)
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
      of: "(?:FORGE_NATIVE_BRIDGE_|FORGE_NATIVE_KNOWLEDGE_|FORGE_NATIVE_COMPONENT_)[A-Za-z0-9_]+(?::[^\\s）)]*)?",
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

  private static func categoryKey(forPrefix prefix: String, suffix: String) -> String {
    if prefix == componentPrefix {
      switch suffix {
      case "BLOCK_INDEX_INVALID":
        return "bridge.error.category.localSettings"
      default:
        return "bridge.error.generic"
      }
    }
    switch suffix {
    case "BOT_CONTROL_ACTION_UNSUPPORTED", "BOT_CONTROL_ARGUMENTS_INVALID":
      return "bridge.error.category.botTask"
    case "ACCEPTANCE_CRITERIA_INVALID",
      "DEPENDENCIES_INVALID",
      "EVIDENCE_REFS_INVALID",
      "EXPECTED_REQUIREMENT_REVISION_INVALID",
      "EXPECTED_REVISION_REQUIRED",
      "REMAINING_WORK_INVALID":
      return "bridge.error.category.requirementCreate"
    case "CHECKOUT_POLICY_INVALID",
      "CLEANUP_CONFIRMATION_REQUIRED",
      "CLEANUP_MAX_CANDIDATES_INVALID",
      "CLEANUP_MIN_AGE_INVALID",
      "PROJECT_ROOT_INVALID":
      return "bridge.error.category.workflowPolicies"
    case "PLUGIN_AUTHORIZATION_CURSOR_INVALID",
      "PLUGIN_AUTHORIZATION_PAGE_INVALID",
      "PLUGIN_AUTHORIZATION_RESPONSE_INVALID",
      "PLUGIN_AUTHORIZATION_RESULT_INVALID",
      "PLUGIN_AUTHORIZATION_RESULT_TOO_LARGE":
      return "bridge.error.category.agent"
    case "EXT_BACKUP_UNSUPPORTED",
      "EXT_MUTATION_UNSUPPORTED",
      "GLOBAL_BACKUP_UNSUPPORTED",
      "OPERATION_UNSUPPORTED":
      return "bridge.error.category.localSettings"
    default:
      return "bridge.error.generic"
    }
  }
}
