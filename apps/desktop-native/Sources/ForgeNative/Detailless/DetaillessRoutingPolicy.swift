import Foundation

enum DetaillessRoutingSelectionMode: String, CaseIterable, Identifiable, Codable, Equatable,
  Sendable
{
  case auto
  case preference
  case strictPin = "strict_pin"

  var id: String { rawValue }

  var label: String {
    switch self {
    case .auto: return "Auto 智能路由"
    case .preference: return "全局偏好（可降级）"
    case .strictPin: return "严格锁定"
    }
  }
}

enum DetaillessAutoOptimizeTarget: String, CaseIterable, Identifiable, Codable, Equatable, Sendable
{
  case balanced
  case quality
  case speed
  case cost

  var id: String { rawValue }

  var label: String {
    switch self {
    case .balanced: return "均衡"
    case .quality: return "质量优先"
    case .speed: return "速度优先"
    case .cost: return "成本优先"
    }
  }
}

/// Canonical #743 client-side model routing policy persisted for Settings & Bot delegation.
struct DetaillessRoutingPolicy: Codable, Equatable, Sendable {
  var selectionMode: DetaillessRoutingSelectionMode = .auto
  var optimizeFor: DetaillessAutoOptimizeTarget = .balanced
  var preferredModelId: String? = nil
  var fallbackModelId: String? = nil

  /// Exact #743 precedence order from highest to lowest.
  static let precedenceOrder: [String] = [
    "硬约束",
    "单次指定",
    "任务偏好",
    "项目偏好",
    "工作类型",
    "全局偏好",
    "Auto",
  ]

  /// Resolve effective model choice for a Bot delegation turn without ever forcing
  /// the user to pick a project or model up front.
  func resolveEffectiveSelection(
    oneOffOverrideModelId: String? = nil,
    availableModelIds: [String]
  ) -> (modelId: String?, precedence: String, fellBack: Bool) {
    let trimmedOverride = oneOffOverrideModelId?.trimmingCharacters(in: .whitespacesAndNewlines)
    if let override = trimmedOverride, !override.isEmpty {
      if availableModelIds.isEmpty || availableModelIds.contains(override) {
        return (override, "单次指定", false)
      }
    }

    if selectionMode == .auto {
      return (availableModelIds.first, "Auto", false)
    }

    if let preferred = preferredModelId?.trimmingCharacters(in: .whitespacesAndNewlines),
      !preferred.isEmpty
    {
      if availableModelIds.isEmpty || availableModelIds.contains(preferred) {
        return (preferred, selectionMode == .strictPin ? "全局严格锁定" : "全局偏好", false)
      }
      if selectionMode == .strictPin {
        return (nil, "严格锁定不可满足", false)
      }
      if let fallback = fallbackModelId?.trimmingCharacters(in: .whitespacesAndNewlines),
        !fallback.isEmpty,
        availableModelIds.contains(fallback)
      {
        return (fallback, "全局偏好（降级）", true)
      }
      return (availableModelIds.first, "Auto（偏好降级）", true)
    }

    return (availableModelIds.first, "Auto", false)
  }
}

/// Zero-friction Bot delegation draft (#649 item 2):
/// Project and model selection are strictly optional; every accepted delegation receives
/// a persistent task reference and survives client/thread closure.
struct DetaillessBotDelegationDraft: Equatable, Sendable {
  let goal: String
  let optionalProjectId: String?
  let optionalOneOffModelId: String?
  let survivesClientDisconnect: Bool = true

  var isReadyToSubmit: Bool {
    !goal.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  var requiresProjectSelection: Bool { false }
  var requiresModelSelection: Bool { false }
}

@MainActor
final class DetaillessRoutingPolicyStore: ObservableObject {
  static let shared = DetaillessRoutingPolicyStore()
  private static let storageKey = "forge.detailless.routing.policy.v1"
  private let defaults: UserDefaults

  @Published var policy: DetaillessRoutingPolicy {
    didSet { persist() }
  }

  init(defaults: UserDefaults = .standard) {
    self.defaults = defaults
    if let data = defaults.data(forKey: Self.storageKey),
      let decoded = try? JSONDecoder().decode(DetaillessRoutingPolicy.self, from: data)
    {
      self.policy = decoded
    } else {
      self.policy = DetaillessRoutingPolicy()
    }
  }

  private func persist() {
    if let data = try? JSONEncoder().encode(policy) {
      defaults.set(data, forKey: Self.storageKey)
    }
  }
}
