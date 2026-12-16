import Foundation

enum ForgeExpertise: String, CaseIterable, Sendable {
  case product, design, architecture

  enum Preference: String, Codable, Sendable {
    case automatic, preferred, manual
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

  // A missing thread owner must never inherit the currently selected bot's instructions.
  static func instructions(for botId: String?, in bots: [Self]) -> String? {
    guard let bot = bots.first(where: { $0.id == (botId ?? defaultId) }) else { return nil }
    let methods = ForgeExpertise.allCases.compactMap { method -> String? in
      let preference = bot.expertise?[method.rawValue] ?? (bot.isDefault ? .automatic : .manual)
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
