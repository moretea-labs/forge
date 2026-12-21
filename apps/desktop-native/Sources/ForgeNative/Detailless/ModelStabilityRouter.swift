import Foundation

struct ProviderHealthState: Equatable, Sendable {
  var consecutiveFailures: Int = 0
  var cooldownUntil: Date? = nil
  var lastError: String? = nil
  var lastSuccessAt: Date? = nil
}

struct ResolvedExecutionRoute: Equatable, Sendable {
  let primaryProvider: String
  let primaryModel: String?
  let fallbackProvider: String?
  let fallbackModel: String?
  let routeNote: String?
}

/// Tracks per-provider transient failures, cooldown windows, and resolves
/// primary + automatic failover routes using `DetaillessRoutingPolicy`.
@MainActor
final class ModelStabilityRouter: ObservableObject {
  static let shared = ModelStabilityRouter()

  @Published private(set) var healthByProvider: [String: ProviderHealthState] = [:]

  func cooldownRemainingSeconds(for providerId: String, now: Date = Date()) -> Int? {
    guard let until = healthByProvider[providerId]?.cooldownUntil, until > now else {
      return nil
    }
    return max(1, Int(ceil(until.timeIntervalSince(now))))
  }

  func isInCooldown(_ providerId: String, now: Date = Date()) -> Bool {
    cooldownRemainingSeconds(for: providerId, now: now) != nil
  }

  func recordSuccess(providerId: String, now: Date = Date()) {
    var state = healthByProvider[providerId] ?? ProviderHealthState()
    state.consecutiveFailures = 0
    state.cooldownUntil = nil
    state.lastError = nil
    state.lastSuccessAt = now
    healthByProvider[providerId] = state
  }

  func recordFailure(providerId: String, errorMessage: String, now: Date = Date()) {
    var state = healthByProvider[providerId] ?? ProviderHealthState()
    state.consecutiveFailures += 1
    state.lastError = errorMessage
    if Self.isRecoverableError(errorMessage) {
      let backoff = min(120.0, 15.0 * pow(2.0, Double(max(0, state.consecutiveFailures - 1))))
      state.cooldownUntil = now.addingTimeInterval(backoff)
    }
    healthByProvider[providerId] = state
  }

  func clearCooldown(providerId: String) {
    guard var state = healthByProvider[providerId] else { return }
    state.consecutiveFailures = 0
    state.cooldownUntil = nil
    healthByProvider[providerId] = state
  }

  nonisolated static func isBillingOrAuthError(_ message: String) -> Bool {
    let lower = message.lowercased()
    return lower.contains("401") || lower.contains("402") || lower.contains("403")
      || lower.contains("unauthorized") || lower.contains("invalid api key")
      || lower.contains("api_key_missing") || lower.contains("payment required")
      || lower.contains("insufficient balance") || lower.contains("insufficient_quota")
      || lower.contains("quota exceeded")
  }

  nonisolated static func isRecoverableError(_ message: String) -> Bool {
    let lower = message.lowercased()
    if lower.contains("cancelled") || lower.contains("canceled") {
      return false
    }
    if isBillingOrAuthError(message) {
      return false
    }
    let recoverableTokens = [
      "429", "rate limit", "too many requests", "timeout", "timed out",
      "502", "503", "504", "500", "overloaded", "bad gateway",
      "service unavailable", "connection reset", "network", "temporarily unavailable",
      "econnreset", "etimedout", "stream",
    ]
    return recoverableTokens.contains(where: { lower.contains($0) })
  }

  func resolveExecutionRoute(
    selectedProvider: String,
    threadModel: String?,
    profiles: [ApiProviderProfileDetail],
    codexSignedIn: Bool,
    policy: DetaillessRoutingPolicy,
    hasExplicitOneOffOverride: Bool = false,
    now: Date = Date()
  ) -> ResolvedExecutionRoute {
    // Build ordered candidate pool of ready providers.
    var candidates: [(providerId: String, model: String?)] = []
    for profile in profiles where profile.endpointReady {
      let m = profile.model.trimmingCharacters(in: .whitespacesAndNewlines)
      candidates.append((profile.providerId, m.isEmpty ? nil : m))
    }
    if codexSignedIn {
      candidates.append(("codex_chatgpt", nil))
    }

    let availableModelIds = candidates.compactMap { $0.model }
    let policyResolution = policy.resolveEffectiveSelection(
      oneOffOverrideModelId: threadModel,
      availableModelIds: availableModelIds
    )

    // Determine primary candidate: honor explicit one-off override or policy preferred model.
    var primaryProvider = selectedProvider
    var primaryModel = threadModel?.trimmingCharacters(in: .whitespacesAndNewlines)
    if primaryModel?.isEmpty == true { primaryModel = nil }

    if hasExplicitOneOffOverride, let explicitModel = primaryModel {
      if let matched = candidates.first(where: {
        $0.providerId == selectedProvider && $0.model == explicitModel
      }) ?? candidates.first(where: { $0.model == explicitModel }) {
        primaryProvider = matched.providerId
        primaryModel = matched.model
      }
    } else if let policyModel = policyResolution.modelId,
      let matched = candidates.first(where: { $0.model == policyModel }),
      policy.selectionMode != .auto
    {
      primaryProvider = matched.providerId
      primaryModel = matched.model
    } else if primaryModel == nil {
      primaryModel = candidates.first(where: { $0.providerId == primaryProvider })?.model
    }

    // Build fallback candidate (different providerId or different model, preferring healthy ones).
    let healthyAlternates = candidates.filter {
      $0.providerId != primaryProvider && !isInCooldown($0.providerId, now: now)
    }
    let fallbackCandidate: (providerId: String, model: String?)? = {
      if policy.selectionMode == .strictPin { return nil }
      if let fbModel = policy.fallbackModelId?.trimmingCharacters(in: .whitespacesAndNewlines),
        !fbModel.isEmpty,
        let matched = healthyAlternates.first(where: { $0.model == fbModel })
      {
        return matched
      }
      return healthyAlternates.first
    }()

    // If primary is currently in cooldown and we are not strictly pinned, proactively route to healthy fallback.
    if policy.selectionMode != .strictPin,
      isInCooldown(primaryProvider, now: now),
      let healthy = fallbackCandidate
    {
      return ResolvedExecutionRoute(
        primaryProvider: healthy.providerId,
        primaryModel: healthy.model,
        fallbackProvider: primaryProvider,
        fallbackModel: primaryModel,
        routeNote: L10n.t("routing.stability.primaryCooldownSwitched", "\(healthy.model ?? healthy.providerId)")
      )
    }

    return ResolvedExecutionRoute(
      primaryProvider: primaryProvider,
      primaryModel: primaryModel,
      fallbackProvider: fallbackCandidate?.providerId,
      fallbackModel: fallbackCandidate?.model,
      routeNote: nil
    )
  }
}
