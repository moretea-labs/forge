import Foundation

struct ProjectAutopilotPolicy: Codable, Equatable, Sendable {
  var enabled: Bool = false
  var defaultModel: String? = nil
  var maxTurns: Int = 12
  var maxToolCalls: Int = 32
  var maxTotalTokens: Int = 50_000
  /// "all" | "high" | "urgent"
  var minPriority: String = "all"

  var clamped: ProjectAutopilotPolicy {
    var copy = self
    let trimmedModel = copy.defaultModel?.trimmingCharacters(in: .whitespacesAndNewlines)
    copy.defaultModel = (trimmedModel?.isEmpty == false) ? trimmedModel : nil
    copy.maxTurns = min(120, max(1, copy.maxTurns))
    copy.maxToolCalls = min(320, max(1, copy.maxToolCalls))
    copy.maxTotalTokens = min(2_000_000, max(1_000, copy.maxTotalTokens))
    if !["all", "high", "urgent"].contains(copy.minPriority) {
      copy.minPriority = "all"
    }
    return copy
  }

  func matchesPriority(_ rawPriority: String?) -> Bool {
    let normalized = (rawPriority ?? "normal").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    switch minPriority {
    case "urgent":
      return normalized == "urgent"
    case "high":
      return normalized == "high" || normalized == "urgent"
    default:
      return true
    }
  }

  func toPolicyOverride() -> NativeWorkspace.AutopilotPolicyOverride {
    let c = clamped
    return NativeWorkspace.AutopilotPolicyOverride(
      model: c.defaultModel,
      maxTotalTokens: c.maxTotalTokens,
      maxTurns: c.maxTurns,
      maxToolCalls: c.maxToolCalls,
      checkpointPlanIds: []
    )
  }
}

@MainActor
final class ProjectAutopilotPolicyStore: ObservableObject {
  static let shared = ProjectAutopilotPolicyStore()

  private let defaultsKey = "forge.desktop.projectAutopilotPolicies.v1"
  @Published private(set) var policiesByProjectId: [String: ProjectAutopilotPolicy] = [:]

  init(userDefaults: UserDefaults = .standard) {
    if let data = userDefaults.data(forKey: defaultsKey),
      let decoded = try? JSONDecoder().decode([String: ProjectAutopilotPolicy].self, from: data)
    {
      self.policiesByProjectId = decoded
    }
  }

  func policy(for projectKey: String?) -> ProjectAutopilotPolicy? {
    guard let key = projectKey?.trimmingCharacters(in: .whitespacesAndNewlines), !key.isEmpty else {
      return nil
    }
    return policiesByProjectId[key]
  }

  func effectiveOverride(for projectKey: String?) -> NativeWorkspace.AutopilotPolicyOverride? {
    guard let policy = policy(for: projectKey), policy.enabled else { return nil }
    return policy.toPolicyOverride()
  }

  func save(_ policy: ProjectAutopilotPolicy, for projectKey: String, userDefaults: UserDefaults = .standard) {
    let key = projectKey.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !key.isEmpty else { return }
    policiesByProjectId[key] = policy.clamped
    if let data = try? JSONEncoder().encode(policiesByProjectId) {
      userDefaults.set(data, forKey: defaultsKey)
    }
  }

  func remove(for projectKey: String, userDefaults: UserDefaults = .standard) {
    let key = projectKey.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !key.isEmpty else { return }
    policiesByProjectId.removeValue(forKey: key)
    if let data = try? JSONEncoder().encode(policiesByProjectId) {
      userDefaults.set(data, forKey: defaultsKey)
    }
  }
}
