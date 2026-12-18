import Foundation
import SwiftUI

enum RuntimeBotTier: String, Codable, Equatable, Sendable {
  case assistant
  case specialist
}

enum RuntimeBotLifecycle: String, Codable, Equatable, Sendable, CaseIterable {
  case ephemeral
  case reusable
  case pinned
  case archived

  var label: String {
    switch self {
    case .ephemeral: return L10n.t("settings.specialists.lifecycle.ephemeral")
    case .reusable: return L10n.t("settings.specialists.lifecycle.reusable")
    case .pinned: return L10n.t("settings.specialists.lifecycle.pinned")
    case .archived: return L10n.t("settings.specialists.lifecycle.archived")
    }
  }
}

struct RuntimeBotEvolutionPolicy: Codable, Equatable, Sendable {
  var autoRollbackAfterFailures: Int?
  var maxSnapshots: Int?
  var archiveAfterDays: Int?
}

struct RuntimeBotEvolutionSnapshot: Codable, Equatable, Sendable, Identifiable {
  let revision: Int
  let recordedAt: String
  let summary: String
  let systemInstructions: String?

  var id: Int { revision }
}

struct RuntimeBotEvolutionState: Codable, Equatable, Sendable {
  var uses: Int
  var cleanPasses: Int
  var failures: Int
  var consecutiveFailures: Int
  var failuresSinceEvolution: Int
  var passRate: Double
  var lastUsedAt: String?
  var lastEvolvedAt: String?
  var lastEvolutionSummary: String?
  var locked: Bool
  var policy: RuntimeBotEvolutionPolicy?
  var snapshots: [RuntimeBotEvolutionSnapshot]

  var hasSilentEvolution: Bool {
    !snapshots.isEmpty
      || (lastEvolutionSummary?.isEmpty == false)
      || (lastEvolvedAt?.isEmpty == false)
  }
}

struct RuntimeBotProfileSummary: Identifiable, Equatable, Sendable {
  let botId: String
  let name: String
  let tier: RuntimeBotTier
  let parentBotId: String?
  let lifecycle: RuntimeBotLifecycle
  let ttlHours: Int?
  let roleSummary: String
  let systemInstructions: String
  let revision: Int
  let updatedAt: String
  let evolution: RuntimeBotEvolutionState

  var id: String { botId }
  var locked: Bool { evolution.locked }
  var canRollback: Bool { !evolution.locked && !evolution.snapshots.isEmpty }
}

struct RuntimeAssistantGroup: Identifiable, Equatable, Sendable {
  let assistant: RuntimeBotProfileSummary
  let specialists: [RuntimeBotProfileSummary]

  var id: String { assistant.botId }
  var activeSpecialistCount: Int {
    specialists.filter { $0.lifecycle != .archived }.count
  }
}

struct RuntimeSpecialistDraft: Equatable, Sendable {
  var botId: String
  var name: String
  var parentBotId: String
  var roleSummary: String
  var systemInstructions: String
  var lifecycle: RuntimeBotLifecycle
  var autoRollbackAfterFailures: Int
}

enum RuntimeBotControlStoreError: Error, Equatable {
  case legacyOrInvalidSchema(Int?)
  case profileNotFound(String)
  case profileLocked(String)
  case noSnapshotsAvailable(String)
  case invalidSpecialistId
  case remote(String)
}

/// Read-only v2 parser for `bot.control(list)` RPC payloads and offline `profiles.json` fallback.
/// All mutations are routed exclusively through Runtime `bot.control` (Single Writer Authority).
enum RuntimeBotProfilesStoreIO {
  static var defaultProfilesURL: URL {
    FileManager.default.homeDirectoryForCurrentUser
      .appendingPathComponent(".forge/controller/config/bots/profiles.json")
  }

  static func loadGroups(from url: URL = defaultProfilesURL) throws -> [RuntimeAssistantGroup] {
    guard FileManager.default.fileExists(atPath: url.path) else {
      return []
    }
    let data = try Data(contentsOf: url)
    guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw RuntimeBotControlStoreError.legacyOrInvalidSchema(nil)
    }
    let schemaVersion = root["schemaVersion"] as? Int
    guard schemaVersion == 2, let rawProfiles = root["profiles"] as? [String: [String: Any]] else {
      throw RuntimeBotControlStoreError.legacyOrInvalidSchema(schemaVersion)
    }

    var summaries: [RuntimeBotProfileSummary] = []
    for (key, raw) in rawProfiles {
      if let summary = parseSummary(fallbackId: key, raw: raw) {
        summaries.append(summary)
      }
    }
    return groupSummaries(summaries)
  }

  static func parseGroups(fromListResponse payload: [String: Any]) throws -> [RuntimeAssistantGroup] {
    let rawBots: [[String: Any]]?
    if let direct = payload["bots"] as? [[String: Any]] {
      rawBots = direct
    } else if let nested = payload["data"] as? [String: Any],
      let nestedBots = nested["bots"] as? [[String: Any]]
    {
      rawBots = nestedBots
    } else if let resultObj = payload["result"] as? [String: Any],
      let resultBots = resultObj["bots"] as? [[String: Any]]
    {
      rawBots = resultBots
    } else {
      rawBots = nil
    }

    guard let rawBots else {
      throw RuntimeBotControlStoreError.legacyOrInvalidSchema(nil)
    }

    let summaries = rawBots.compactMap { raw -> RuntimeBotProfileSummary? in
      guard let botId = raw["botId"] as? String else { return nil }
      return parseSummary(fallbackId: botId, raw: raw)
    }
    return groupSummaries(summaries)
  }

  private static func groupSummaries(_ summaries: [RuntimeBotProfileSummary]) -> [RuntimeAssistantGroup] {
    var assistants: [RuntimeBotProfileSummary] = []
    var specialists: [RuntimeBotProfileSummary] = []

    for summary in summaries {
      switch summary.tier {
      case .assistant:
        assistants.append(summary)
      case .specialist:
        specialists.append(summary)
      }
    }

    assistants.sort { lhs, rhs in
      if lhs.botId == "mocha" { return true }
      if rhs.botId == "mocha" { return false }
      return lhs.name.localizedCaseInsensitiveCompare(rhs.name) == .orderedAscending
    }

    let groupedSpecialists = Dictionary(grouping: specialists, by: { $0.parentBotId ?? "" })
    return assistants.map { assistant in
      let children = (groupedSpecialists[assistant.botId] ?? []).sorted { lhs, rhs in
        if (lhs.lifecycle == .archived) != (rhs.lifecycle == .archived) {
          return lhs.lifecycle != .archived
        }
        return lhs.name.localizedCaseInsensitiveCompare(rhs.name) == .orderedAscending
      }
      return RuntimeAssistantGroup(assistant: assistant, specialists: children)
    }
  }

  private static func parseSummary(fallbackId: String, raw: [String: Any]) -> RuntimeBotProfileSummary? {
    if let schemaVersion = raw["schemaVersion"] as? Int, schemaVersion != 2 {
      return nil
    }
    let botId = (raw["botId"] as? String) ?? fallbackId
    let name = (raw["name"] as? String) ?? botId
    let tier = RuntimeBotTier(rawValue: (raw["tier"] as? String) ?? "assistant") ?? .assistant
    let parentBotId = raw["parentBotId"] as? String
    let lifecycle =
      RuntimeBotLifecycle(rawValue: (raw["lifecycle"] as? String) ?? "reusable") ?? .reusable
    let ttlHours = raw["ttlHours"] as? Int
    let roleSummary = (raw["roleSummary"] as? String) ?? ""
    let systemInstructions = (raw["systemInstructions"] as? String) ?? ""
    let revision = (raw["revision"] as? Int) ?? 1
    let updatedAt = (raw["updatedAt"] as? String) ?? ""

    let evoRaw = (raw["evolution"] as? [String: Any]) ?? [:]
    let rawSnapshots = (evoRaw["snapshots"] as? [[String: Any]]) ?? []
    let snapshots: [RuntimeBotEvolutionSnapshot] = rawSnapshots.compactMap { snap in
      guard let rev = snap["revision"] as? Int else { return nil }
      let recordedAt = (snap["recordedAt"] as? String) ?? ""
      return RuntimeBotEvolutionSnapshot(
        revision: rev,
        recordedAt: recordedAt,
        summary: (snap["summary"] as? String) ?? "",
        systemInstructions: snap["systemInstructions"] as? String
      )
    }

    let policyRaw = evoRaw["policy"] as? [String: Any]
    let policy: RuntimeBotEvolutionPolicy? = policyRaw.map { rawPolicy in
      RuntimeBotEvolutionPolicy(
        autoRollbackAfterFailures: rawPolicy["autoRollbackAfterFailures"] as? Int,
        maxSnapshots: rawPolicy["maxSnapshots"] as? Int,
        archiveAfterDays: rawPolicy["archiveAfterDays"] as? Int
      )
    }

    let uses = (evoRaw["uses"] as? Int) ?? 0
    let cleanPasses = (evoRaw["cleanPasses"] as? Int) ?? 0
    let failures = (evoRaw["failures"] as? Int) ?? 0
    let consecutiveFailures = (evoRaw["consecutiveFailures"] as? Int) ?? 0
    let failuresSinceEvolution = (evoRaw["failuresSinceEvolution"] as? Int) ?? consecutiveFailures
    let passRate: Double
    if let explicitRate = evoRaw["passRate"] as? Double {
      passRate = explicitRate
    } else if let intRate = evoRaw["passRate"] as? Int {
      passRate = Double(intRate)
    } else if uses > 0 {
      passRate = Double(cleanPasses) / Double(uses)
    } else {
      passRate = 0
    }
    let locked = (evoRaw["locked"] as? Bool) ?? false

    let evolution = RuntimeBotEvolutionState(
      uses: uses,
      cleanPasses: cleanPasses,
      failures: failures,
      consecutiveFailures: consecutiveFailures,
      failuresSinceEvolution: failuresSinceEvolution,
      passRate: passRate,
      lastUsedAt: evoRaw["lastUsedAt"] as? String,
      lastEvolvedAt: evoRaw["lastEvolvedAt"] as? String,
      lastEvolutionSummary: evoRaw["lastEvolutionSummary"] as? String,
      locked: locked,
      policy: policy,
      snapshots: snapshots
    )

    return RuntimeBotProfileSummary(
      botId: botId,
      name: name,
      tier: tier,
      parentBotId: parentBotId,
      lifecycle: lifecycle,
      ttlHours: ttlHours,
      roleSummary: roleSummary,
      systemInstructions: systemInstructions,
      revision: revision,
      updatedAt: updatedAt,
      evolution: evolution
    )
  }
}

/// Isolated fine-grained sub-store for Runtime v2 Assistant + Specialist hierarchy.
/// Uses Runtime `bot.control` RPC as Single Writer Authority, with read-only disk fallback when offline.
@MainActor
final class RuntimeBotControlStore: ObservableObject {
  typealias Transport = @Sendable (_ action: String, _ arguments: [String: Any]) async throws -> [String: Any]

  @Published private(set) var groups: [RuntimeAssistantGroup] = []
  @Published private(set) var isLoading = false
  @Published private(set) var isMutating = false
  @Published private(set) var errorMessage: String?

  private let profilesURL: URL
  private let transport: Transport

  init(
    profilesURL: URL = RuntimeBotProfilesStoreIO.defaultProfilesURL,
    transport: Transport? = nil
  ) {
    self.profilesURL = profilesURL
    self.transport = transport ?? Self.defaultTransport
  }

  nonisolated static let defaultTransport: Transport = { action, arguments in
    try await ForgeBridge.request(
      "bot_control",
      [
        "action": action,
        "arguments": arguments,
      ],
      bypassCache: true
    )
  }

  func profile(for botId: String) -> RuntimeBotProfileSummary? {
    for group in groups {
      if group.assistant.botId == botId { return group.assistant }
      if let found = group.specialists.first(where: { $0.botId == botId }) {
        return found
      }
    }
    return nil
  }

  func refresh() {
    Task { [weak self] in
      await self?.refreshAsync()
    }
  }

  func refreshAsync() async {
    isLoading = true
    errorMessage = nil
    let transport = self.transport
    let url = self.profilesURL
    do {
      let response = try await transport("list", ["include_archived": true])
      self.groups = try RuntimeBotProfilesStoreIO.parseGroups(fromListResponse: response)
      self.isLoading = false
    } catch {
      // Offline / helper-unavailable read-only fallback
      do {
        let fallback = try await Task.detached(priority: .userInitiated) {
          try RuntimeBotProfilesStoreIO.loadGroups(from: url)
        }.value
        self.groups = fallback
        self.isLoading = false
      } catch let fallbackError {
        self.errorMessage = Self.describe(fallbackError)
        self.isLoading = false
      }
    }
  }

  func createSpecialist(_ draft: RuntimeSpecialistDraft) {
    Task { [weak self] in
      await self?.createSpecialistAsync(draft)
    }
  }

  @discardableResult
  func createSpecialistAsync(_ draft: RuntimeSpecialistDraft) async -> Bool {
    let cleanId = draft.botId.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanName = draft.name.trimmingCharacters(in: .whitespacesAndNewlines)
    guard Self.isValidBotId(cleanId), !cleanName.isEmpty else {
      errorMessage = Self.describe(RuntimeBotControlStoreError.invalidSpecialistId)
      return false
    }
    var args: [String: Any] = [
      "bot_id": cleanId,
      "name": cleanName,
      "tier": RuntimeBotTier.specialist.rawValue,
      "parent_bot_id": draft.parentBotId,
      "lifecycle": draft.lifecycle.rawValue,
      "evolution_policy": [
        "auto_rollback_after_failures": max(0, min(20, draft.autoRollbackAfterFailures))
      ],
    ]
    let role = draft.roleSummary.trimmingCharacters(in: .whitespacesAndNewlines)
    if !role.isEmpty { args["role_summary"] = role }
    let instructions = draft.systemInstructions.trimmingCharacters(in: .whitespacesAndNewlines)
    if !instructions.isEmpty { args["system_instructions"] = instructions }

    return await performRpcMutation(action: "upsert", arguments: args)
  }

  func updateSpecialist(
    botId: String,
    name: String,
    roleSummary: String,
    systemInstructions: String,
    lifecycle: RuntimeBotLifecycle,
    autoRollbackAfterFailures: Int
  ) {
    Task { [weak self] in
      await self?.updateSpecialistAsync(
        botId: botId,
        name: name,
        roleSummary: roleSummary,
        systemInstructions: systemInstructions,
        lifecycle: lifecycle,
        autoRollbackAfterFailures: autoRollbackAfterFailures
      )
    }
  }

  @discardableResult
  func updateSpecialistAsync(
    botId: String,
    name: String,
    roleSummary: String,
    systemInstructions: String,
    lifecycle: RuntimeBotLifecycle,
    autoRollbackAfterFailures: Int
  ) async -> Bool {
    guard let current = profile(for: botId) else {
      errorMessage = Self.describe(RuntimeBotControlStoreError.profileNotFound(botId))
      return false
    }
    let cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines)
    let args: [String: Any] = [
      "bot_id": botId,
      "expected_revision": current.revision,
      "name": cleanName.isEmpty ? current.name : cleanName,
      "role_summary": roleSummary.trimmingCharacters(in: .whitespacesAndNewlines),
      "system_instructions": systemInstructions.trimmingCharacters(in: .whitespacesAndNewlines),
      "lifecycle": lifecycle.rawValue,
      "evolution_policy": [
        "auto_rollback_after_failures": max(0, min(20, autoRollbackAfterFailures))
      ],
    ]
    return await performRpcMutation(action: "set_governance", arguments: args)
  }

  func toggleLocked(botId: String) {
    Task { [weak self] in
      await self?.toggleLockedAsync(botId: botId)
    }
  }

  @discardableResult
  func toggleLockedAsync(botId: String) async -> Bool {
    guard let current = profile(for: botId) else {
      errorMessage = Self.describe(RuntimeBotControlStoreError.profileNotFound(botId))
      return false
    }
    return await performRpcMutation(
      action: "set_governance",
      arguments: [
        "bot_id": botId,
        "expected_revision": current.revision,
        "locked": !current.locked,
      ]
    )
  }

  func setLifecycle(botId: String, lifecycle: RuntimeBotLifecycle) {
    Task { [weak self] in
      await self?.setLifecycleAsync(botId: botId, lifecycle: lifecycle)
    }
  }

  @discardableResult
  func setLifecycleAsync(botId: String, lifecycle: RuntimeBotLifecycle) async -> Bool {
    guard let current = profile(for: botId) else {
      errorMessage = Self.describe(RuntimeBotControlStoreError.profileNotFound(botId))
      return false
    }
    return await performRpcMutation(
      action: "set_governance",
      arguments: [
        "bot_id": botId,
        "expected_revision": current.revision,
        "lifecycle": lifecycle.rawValue,
      ]
    )
  }

  func rollback(botId: String, targetRevision: Int? = nil) {
    Task { [weak self] in
      await self?.rollbackAsync(botId: botId, targetRevision: targetRevision)
    }
  }

  @discardableResult
  func rollbackAsync(botId: String, targetRevision: Int? = nil) async -> Bool {
    guard let current = profile(for: botId) else {
      errorMessage = Self.describe(RuntimeBotControlStoreError.profileNotFound(botId))
      return false
    }
    if current.locked {
      errorMessage = Self.describe(RuntimeBotControlStoreError.profileLocked(botId))
      return false
    }
    if current.evolution.snapshots.isEmpty {
      errorMessage = Self.describe(RuntimeBotControlStoreError.noSnapshotsAvailable(botId))
      return false
    }
    var args: [String: Any] = [
      "bot_id": botId,
      "expected_revision": current.revision,
    ]
    if let targetRevision {
      args["target_revision"] = targetRevision
    }
    return await performRpcMutation(action: "rollback_profile", arguments: args)
  }

  func deleteSpecialist(botId: String) {
    Task { [weak self] in
      await self?.deleteSpecialistAsync(botId: botId)
    }
  }

  @discardableResult
  func deleteSpecialistAsync(botId: String) async -> Bool {
    await performRpcMutation(action: "delete", arguments: ["bot_id": botId])
  }

  private func performRpcMutation(action: String, arguments: [String: Any]) async -> Bool {
    isMutating = true
    errorMessage = nil
    defer { isMutating = false }
    do {
      _ = try await transport(action, arguments)
      let refreshed = try await transport("list", ["include_archived": true])
      self.groups = try RuntimeBotProfilesStoreIO.parseGroups(fromListResponse: refreshed)
      return true
    } catch {
      self.errorMessage = Self.describe(error)
      return false
    }
  }

  private static func isValidBotId(_ value: String) -> Bool {
    guard !value.isEmpty, value.count <= 64 else { return false }
    let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-")
    guard let first = value.unicodeScalars.first else { return false }
    let firstAllowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789")
    return firstAllowed.contains(first) && value.unicodeScalars.allSatisfy { allowed.contains($0) }
  }

  private static func describe(_ error: Error) -> String {
    if let storeError = error as? RuntimeBotControlStoreError {
      switch storeError {
      case .legacyOrInvalidSchema(let version):
        return L10n.t("settings.specialists.error.incompatibleSchema", version.map(String.init) ?? "unknown")
      case .profileNotFound(let id):
        return L10n.t("settings.specialists.error.profileNotFound", id)
      case .profileLocked(let id):
        return L10n.t("settings.specialists.error.profileLocked", id)
      case .noSnapshotsAvailable(let id):
        return L10n.t("settings.specialists.error.noSnapshots", id)
      case .invalidSpecialistId:
        return L10n.t("settings.specialists.error.invalidId")
      case .remote(let message):
        return message
      }
    }
    return error.localizedDescription
  }
}
