import Foundation

enum ForgeExpertise: String, CaseIterable, Identifiable, Sendable {
  case product, design, architecture

  var id: String { rawValue }

  var title: String {
    switch self {
    case .product: return "产品"
    case .design: return "设计"
    case .architecture: return "架构"
    }
  }

  enum Preference: String, Codable, CaseIterable, Hashable, Sendable {
    case automatic, preferred, manual

    var title: String {
      switch self {
      case .automatic: return "自动"
      case .preferred: return "优先"
      case .manual: return "仅手动"
      }
    }
  }

  var guidance: String {
    switch self {
    case .product:
      return "产品：新增、删除功能、改变路径或反复返工时，从用户任务和完整业务链路核对真实消费者、收益与操作成本。比较保持现状、删除、复用；用关键路径和失败场景验证。"
    case .design:
      return "设计：交互或布局变化先核对已接受基线，从用户任务推导信息、状态、交互，再到页面族、布局和组件。局部修复只查受影响范围；对照真实截图、交互和共享页面，标明未验证项。"
    case .architecture:
      return "架构：公共抽象、持久化、权限、并发或反复故障影响边界时，追踪权威来源、消费者与失败路径。优先删除或复用，反证新增层的必要性，验证兼容性、隔离及回归。"
    }
  }
}

extension ForgeBotProfile {
  func restoringDefaultName() -> Self {
    guard isDefault, name == "默认助手" else { return self }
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
      parts.append("共享方法：仅手动")
    } else {
      parts.append("共享方法：\(activeMethods.joined(separator: " · "))")
    }
    if hasCustomInstructions {
      parts.append("专属提示词")
    }
    parts.append(boundWorkspaceCount > 0 ? "限定 \(boundWorkspaceCount) 个空间" : "跟随当前项目")
    parts.append("权限归控制层")
    return parts.joined(separator: " · ")
  }

  // A missing thread owner must never inherit the currently selected bot's instructions.
  static func instructions(for botId: String?, in bots: [Self]) -> String? {
    guard let bot = bots.first(where: { $0.id == (botId ?? defaultId) }) else { return nil }
    let methods = ForgeExpertise.allCases.compactMap { method -> String? in
      let preference = bot.effectiveExpertisePreference(for: method)
      switch preference {
      case .automatic: return method.guidance
      case .preferred: return "优先考虑" + method.guidance
      case .manual: return nil
      }
    }
    guard !methods.isEmpty else { return bot.systemInstructions }
    let scope = """
      以下方法按需选用，尊重本轮范围和仅分析要求，不授予额外权限。明确小修直接处理并验证。按实际影响和新证据调整分析深度，重大取舍简述依据，区分事实、推断和未知。
      """
    return ([scope] + methods + [bot.systemInstructions].compactMap { $0 }).joined(separator: "\n")
  }
}
