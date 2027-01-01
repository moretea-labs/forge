import Foundation
import os

enum DetaillessRoutingSelectionMode: String, CaseIterable, Identifiable, Codable, Equatable,
  Sendable
{
  case auto
  case preference
  case strictPin = "strict_pin"

  var id: String { rawValue }

  var label: String {
    switch self {
    case .auto: return L10n.t("routing.policy.autoSmart")
    case .preference: return L10n.t("routing.policy.globalPreferenceFallbackAllowed")
    case .strictPin: return L10n.t("routing.policy.strictLock")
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
    case .balanced: return L10n.t("routing.policy.balanced")
    case .quality: return L10n.t("routing.policy.qualityFirst")
    case .speed: return L10n.t("routing.policy.speedFirst")
    case .cost: return L10n.t("routing.policy.costFirst")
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
  static var precedenceOrder: [String] {
    [
      L10n.t("routing.policy.hardConstraint"),
      L10n.t("routing.policy.oneTimeOverride"),
      L10n.t("routing.policy.taskPreference"),
      L10n.t("routing.policy.projectPreference"),
      L10n.t("routing.policy.workType"),
      L10n.t("routing.policy.globalPreference"),
      L10n.t("expertise.mode.auto"),
    ]
  }

  /// Resolve effective model choice for a Bot delegation turn without ever forcing
  /// the user to pick a project or model up front.
  func resolveEffectiveSelection(
    oneOffOverrideModelId: String? = nil,
    availableModelIds: [String]
  ) -> (modelId: String?, precedence: String, fellBack: Bool) {
    let trimmedOverride = oneOffOverrideModelId?.trimmingCharacters(in: .whitespacesAndNewlines)
    if let override = trimmedOverride, !override.isEmpty {
      if availableModelIds.isEmpty || availableModelIds.contains(override) {
        return (override, L10n.t("routing.policy.oneTimeOverride"), false)
      }
    }

    if selectionMode == .auto {
      return (availableModelIds.first, L10n.t("expertise.mode.auto"), false)
    }

    if let preferred = preferredModelId?.trimmingCharacters(in: .whitespacesAndNewlines),
      !preferred.isEmpty
    {
      if availableModelIds.isEmpty || availableModelIds.contains(preferred) {
        return (preferred, selectionMode == .strictPin ? L10n.t("routing.policy.globalStrictLock") : L10n.t("routing.policy.globalPreference"), false)
      }
      if selectionMode == .strictPin {
        return (nil, L10n.t("routing.policy.strictLockUnsatisfiable"), false)
      }
      if let fallback = fallbackModelId?.trimmingCharacters(in: .whitespacesAndNewlines),
        !fallback.isEmpty,
        availableModelIds.contains(fallback)
      {
        return (fallback, L10n.t("routing.policy.globalPreferenceFallback"), true)
      }
      return (availableModelIds.first, L10n.t("routing.policy.autoFallback"), true)
    }

    return (availableModelIds.first, L10n.t("expertise.mode.auto"), false)
  }

  /// Prune dangling preferred/fallback model pins that belonged exclusively to deleted profiles.
  @discardableResult
  mutating func reconcileAfterDeletingModels(
    _ removedModelIds: Set<String>,
    remainingAvailableModelIds: Set<String>
  ) -> Bool {
    let exclusivelyRemoved = removedModelIds.subtracting(remainingAvailableModelIds)
    guard !exclusivelyRemoved.isEmpty else { return false }
    var changed = false
    if let preferred = preferredModelId?.trimmingCharacters(in: .whitespacesAndNewlines),
      !preferred.isEmpty,
      exclusivelyRemoved.contains(preferred)
    {
      preferredModelId = nil
      if selectionMode == .strictPin {
        selectionMode = .auto
      }
      changed = true
    }
    if let fallback = fallbackModelId?.trimmingCharacters(in: .whitespacesAndNewlines),
      !fallback.isEmpty,
      exclusivelyRemoved.contains(fallback)
    {
      fallbackModelId = nil
      changed = true
    }
    return changed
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
  private nonisolated static let logger = Logger(
    subsystem: "com.forge.desktop", category: "DetaillessRoutingPolicyStore")

  static let shared = DetaillessRoutingPolicyStore()
  nonisolated static let storageKey = "forge.detailless.routing.policy.v1"
  private let defaults: UserDefaults
  private var loadFailed = false

  @Published private(set) var lastPersistenceError: String?
  @Published var policy: DetaillessRoutingPolicy {
    didSet { persist() }
  }

  func reconcileDeletedModels(
    _ removedModelIds: Set<String>,
    remainingAvailableModelIds: Set<String>
  ) {
    var next = policy
    if next.reconcileAfterDeletingModels(
      removedModelIds,
      remainingAvailableModelIds: remainingAvailableModelIds
    ) {
      policy = next
    }
  }

  static func loadPolicy(
    from defaults: UserDefaults,
    key: String = storageKey
  ) throws -> DetaillessRoutingPolicy? {
    guard let data = defaults.data(forKey: key) else {
      return nil
    }
    return try JSONDecoder().decode(DetaillessRoutingPolicy.self, from: data)
  }

  static func savePolicy(
    _ policy: DetaillessRoutingPolicy,
    to defaults: UserDefaults,
    key: String = storageKey
  ) throws {
    let data = try JSONEncoder().encode(policy)
    defaults.set(data, forKey: key)
  }

  init(defaults: UserDefaults = .standard) {
    self.defaults = defaults
    do {
      if let decoded = try Self.loadPolicy(from: defaults, key: Self.storageKey) {
        self.policy = decoded
      } else {
        self.policy = DetaillessRoutingPolicy()
      }
      self.loadFailed = false
      self.lastPersistenceError = nil
    } catch {
      let message = error.localizedDescription
      self.policy = DetaillessRoutingPolicy()
      self.loadFailed = true
      self.lastPersistenceError = message
      Self.logger.error(
        "DetaillessRoutingPolicyStore load failed for key \(Self.storageKey, privacy: .public): \(message, privacy: .public)"
      )
    }
  }

  private func persist() {
    if loadFailed {
      let message =
        "Skipped routing policy save to avoid overwriting unreadable data for key \(Self.storageKey)."
      lastPersistenceError = message
      Self.logger.error("\(message, privacy: .public)")
      return
    }
    do {
      try Self.savePolicy(policy, to: defaults, key: Self.storageKey)
      lastPersistenceError = nil
    } catch {
      let message = error.localizedDescription
      lastPersistenceError = message
      Self.logger.error(
        "DetaillessRoutingPolicyStore save failed for key \(Self.storageKey, privacy: .public): \(message, privacy: .public)"
      )
    }
  }
}
