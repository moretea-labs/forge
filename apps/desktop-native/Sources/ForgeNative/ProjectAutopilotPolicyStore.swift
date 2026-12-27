import Foundation
import os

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

  private nonisolated static let logger = Logger(
    subsystem: "com.forge.desktop", category: "ProjectAutopilotPolicyStore")

  nonisolated static let defaultStorageKey = "forge.desktop.projectAutopilotPolicies.v1"
  private let defaultsKey = defaultStorageKey
  @Published private(set) var policiesByProjectId: [String: ProjectAutopilotPolicy] = [:]
  @Published private(set) var lastPersistenceError: String?
  private var loadFailed = false

  static func loadPolicies(
    from userDefaults: UserDefaults,
    key: String = defaultStorageKey
  ) throws -> [String: ProjectAutopilotPolicy]? {
    guard let data = userDefaults.data(forKey: key) else {
      return nil
    }
    return try JSONDecoder().decode([String: ProjectAutopilotPolicy].self, from: data)
  }

  static func savePolicies(
    _ policies: [String: ProjectAutopilotPolicy],
    to userDefaults: UserDefaults,
    key: String = defaultStorageKey
  ) throws {
    let data = try JSONEncoder().encode(policies)
    userDefaults.set(data, forKey: key)
  }

  init(userDefaults: UserDefaults = .standard) {
    do {
      if let decoded = try Self.loadPolicies(from: userDefaults, key: defaultsKey) {
        self.policiesByProjectId = decoded
      }
      self.loadFailed = false
      self.lastPersistenceError = nil
    } catch {
      let message = error.localizedDescription
      self.policiesByProjectId = [:]
      self.loadFailed = true
      self.lastPersistenceError = message
      Self.logger.error(
        "ProjectAutopilotPolicyStore load failed for key \(self.defaultsKey, privacy: .public): \(message, privacy: .public)"
      )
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
    var next = policiesByProjectId
    next[key] = policy.clamped
    if persist(next, to: userDefaults) {
      policiesByProjectId = next
    }
  }

  func remove(for projectKey: String, userDefaults: UserDefaults = .standard) {
    let key = projectKey.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !key.isEmpty else { return }
    var next = policiesByProjectId
    next.removeValue(forKey: key)
    if persist(next, to: userDefaults) {
      policiesByProjectId = next
    }
  }

  private func persist(
    _ policies: [String: ProjectAutopilotPolicy],
    to userDefaults: UserDefaults
  ) -> Bool {
    if loadFailed {
      let message =
        "Skipped autopilot policy save to avoid overwriting unreadable data for key \(defaultsKey)."
      lastPersistenceError = message
      Self.logger.error("\(message, privacy: .public)")
      return false
    }
    do {
      try Self.savePolicies(policies, to: userDefaults, key: defaultsKey)
      lastPersistenceError = nil
      return true
    } catch {
      let message = error.localizedDescription
      lastPersistenceError = message
      Self.logger.error(
        "ProjectAutopilotPolicyStore save failed for key \(self.defaultsKey, privacy: .public): \(message, privacy: .public)"
      )
      return false
    }
  }
}
