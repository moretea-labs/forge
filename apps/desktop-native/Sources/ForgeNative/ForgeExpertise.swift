import Foundation

enum ForgeExpertise: String, CaseIterable, Identifiable, Sendable {
  case product, design, architecture

  var id: String { rawValue }

  var title: String {
    switch self {
    case .product: return L10n.t("expertise.domain.product")
    case .design: return L10n.t("expertise.domain.design")
    case .architecture: return L10n.t("expertise.domain.architecture")
    }
  }

  enum Preference: String, Codable, CaseIterable, Hashable, Sendable {
    case automatic, preferred, manual

    var title: String {
      switch self {
      case .automatic: return L10n.t("expertise.mode.auto")
      case .preferred: return L10n.t("expertise.priority.preferred")
      case .manual: return L10n.t("expertise.mode.manualOnly")
      }
    }
  }

  var guidance: String {
    switch self {
    case .product:
      return L10n.t("expertise.guide.product")
    case .design:
      return L10n.t("expertise.guide.design")
    case .architecture:
      return L10n.t("expertise.guide.architecture")
    }
  }
}

extension ForgeBotProfile {
  func restoringDefaultName() -> Self {
    guard
      isDefault,
      name == "Forge"
        || name == L10n.t("expertise.assistant.default")
        || name == L10n.t("expertise.assistant.default", language: .zhHans)
    else { return self }
    var copy = self
    copy.name = Self.defaultName
    return copy
  }

  func effectiveExpertisePreference(for method: ForgeExpertise) -> ForgeExpertise.Preference {
    expertise?[method.rawValue] ?? (isDefault ? .automatic : .manual)
  }

  static func normalizedExpertise(
    _ preferences: [String: ForgeExpertise.Preference],
    isDefault: Bool
  ) -> [String: ForgeExpertise.Preference]? {
    let baseline: ForgeExpertise.Preference = isDefault ? .automatic : .manual
    var overrides: [String: ForgeExpertise.Preference] = [:]
    for method in ForgeExpertise.allCases {
      let pref = preferences[method.rawValue] ?? baseline
      if pref != baseline {
        overrides[method.rawValue] = pref
      }
    }
    return overrides.isEmpty ? nil : overrides
  }

  static func effectiveExpertiseSummary(
    preferences: [String: ForgeExpertise.Preference],
    isDefault: Bool,
    hasCustomInstructions: Bool,
    boundWorkspaceCount: Int
  ) -> String {
    let baseline: ForgeExpertise.Preference = isDefault ? .automatic : .manual
    let activeMethods = ForgeExpertise.allCases.compactMap { method -> String? in
      let pref = preferences[method.rawValue] ?? baseline
      switch pref {
      case .automatic: return "\(method.title)(\(pref.title))"
      case .preferred: return "\(method.title)(\(pref.title))"
      case .manual: return nil
      }
    }
    var parts: [String] = []
    if activeMethods.isEmpty {
      parts.append(L10n.t("expertise.sharedMethods.manualOnly"))
    } else {
      parts.append(L10n.t("expertise.sharedMethods.value", "\(activeMethods.joined(separator: " · "))"))
    }
    if hasCustomInstructions {
      parts.append(L10n.t("expertise.customPrompt"))
    }
    parts.append(boundWorkspaceCount > 0 ? L10n.t("expertise.scope.limitedSpaces", "\(boundWorkspaceCount)") : L10n.t("expertise.scope.followCurrentProject"))
    parts.append(L10n.t("expertise.permission.controlLayer"))
    return parts.joined(separator: " · ")
  }

  // A missing thread owner must never inherit the currently selected bot's instructions.
  static func instructions(for botId: String?, in bots: [Self]) -> String? {
    guard let bot = bots.first(where: { $0.id == (botId ?? defaultId) }) else { return nil }
    let methods = ForgeExpertise.allCases.compactMap { method -> String? in
      let preference = bot.effectiveExpertisePreference(for: method)
      switch preference {
      case .automatic: return method.guidance
      case .preferred: return L10n.t("expertise.priority.prioritize") + method.guidance
      case .manual: return nil
      }
    }
    guard !methods.isEmpty else { return bot.systemInstructions }
    let scope = L10n.t("expertise.scope.guide")
    return ([scope] + methods + [bot.systemInstructions].compactMap { $0 }).joined(separator: "\n")
  }
}
