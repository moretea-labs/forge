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

struct RuntimeBotEvolutionSnapshot: Codable, Equatable, Sendable, Identifiable {
  let revision: Int
  let capturedAt: String
  let summary: String
  let systemInstructions: String?

  var id: Int { revision }
}

struct RuntimeBotEvolutionState: Codable, Equatable, Sendable {
  var version: Int
  var consecutiveSuccesses: Int
  var consecutiveFailures: Int
  var totalRuns: Int
  var lastRunAt: String?
  var lastEvolutionAt: String?
  var lastEvolutionSummary: String?
  var snapshots: [RuntimeBotEvolutionSnapshot]

  var hasSilentEvolution: Bool {
    version > 1 || !snapshots.isEmpty || (lastEvolutionSummary?.isEmpty == false)
  }
}

struct RuntimeBotProfileSummary: Identifiable, Equatable, Sendable {
  let botId: String
  let name: String
  let tier: RuntimeBotTier
  let parentBotId: String?
  let lifecycle: RuntimeBotLifecycle
  let ttlHours: Int?
  let locked: Bool
  let roleSummary: String
  let revision: Int
  let updatedAt: String
  let evolution: RuntimeBotEvolutionState

  var id: String { botId }
  var canRollback: Bool { !locked && !evolution.snapshots.isEmpty }
}

struct RuntimeAssistantGroup: Identifiable, Equatable, Sendable {
  let assistant: RuntimeBotProfileSummary
  let specialists: [RuntimeBotProfileSummary]

  var id: String { assistant.botId }
  var activeSpecialistCount: Int {
    specialists.filter { $0.lifecycle != .archived }.count
  }
}

enum RuntimeBotControlStoreError: Error, Equatable {
  case legacyOrInvalidSchema(Int?)
  case profileNotFound(String)
  case profileLocked(String)
  case noSnapshotsAvailable(String)
}

/// Pure file-backed v2 reader/mutator for `~/.forge/controller/config/bots/profiles.json`.
/// Preserves unknown fields (including `cadencePolicy`, `writePolicy`, and `exitGate`) untouched.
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

    var assistants: [RuntimeBotProfileSummary] = []
    var specialists: [RuntimeBotProfileSummary] = []

    for (key, raw) in rawProfiles {
      guard let summary = parseSummary(fallbackId: key, raw: raw) else { continue }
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

  static func toggleLocked(
    botId: String,
    url: URL = defaultProfilesURL,
    now: Date = Date()
  ) throws -> [RuntimeAssistantGroup] {
    try mutateProfile(botId: botId, url: url, now: now) { profile in
      let current = (profile["locked"] as? Bool) ?? false
      profile["locked"] = !current
    }
  }

  static func setLifecycle(
    botId: String,
    lifecycle: RuntimeBotLifecycle,
    url: URL = defaultProfilesURL,
    now: Date = Date()
  ) throws -> [RuntimeAssistantGroup] {
    try mutateProfile(botId: botId, url: url, now: now) { profile in
      profile["lifecycle"] = lifecycle.rawValue
    }
  }

  static func rollbackToLatestSnapshot(
    botId: String,
    targetRevision: Int? = nil,
    url: URL = defaultProfilesURL,
    now: Date = Date()
  ) throws -> [RuntimeAssistantGroup] {
    try mutateProfile(botId: botId, url: url, now: now) { profile in
      if (profile["locked"] as? Bool) == true {
        throw RuntimeBotControlStoreError.profileLocked(botId)
      }
      var evolution = (profile["evolution"] as? [String: Any]) ?? [:]
      let snapshots = (evolution["snapshots"] as? [[String: Any]]) ?? []
      let target: [String: Any]?
      if let targetRevision {
        target = snapshots.first(where: { ($0["revision"] as? Int) == targetRevision })
      } else {
        target = snapshots.last
      }
      guard let snapshot = target else {
        throw RuntimeBotControlStoreError.noSnapshotsAvailable(botId)
      }
      if let restoredInstructions = snapshot["systemInstructions"] as? String {
        profile["systemInstructions"] = restoredInstructions
      }
      let currentRev = (profile["revision"] as? Int) ?? 1
      let restoredRev = (snapshot["revision"] as? Int) ?? max(1, currentRev - 1)
      profile["revision"] = currentRev + 1
      evolution["consecutiveFailures"] = 0
      evolution["lastEvolutionAt"] = isoTimestamp(now)
      evolution["lastEvolutionSummary"] = L10n.t("settings.specialists.rolledBackSummary", "\(restoredRev)")
      profile["evolution"] = evolution
    }
  }

  private static func mutateProfile(
    botId: String,
    url: URL,
    now: Date,
    transform: (inout [String: Any]) throws -> Void
  ) throws -> [RuntimeAssistantGroup] {
    let data = try Data(contentsOf: url)
    guard var root = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw RuntimeBotControlStoreError.legacyOrInvalidSchema(nil)
    }
    let schemaVersion = root["schemaVersion"] as? Int
    guard schemaVersion == 2, var profiles = root["profiles"] as? [String: [String: Any]] else {
      throw RuntimeBotControlStoreError.legacyOrInvalidSchema(schemaVersion)
    }
    guard var target = profiles[botId] else {
      throw RuntimeBotControlStoreError.profileNotFound(botId)
    }
    try transform(&target)
    let stamp = isoTimestamp(now)
    target["updatedAt"] = stamp
    profiles[botId] = target
    root["profiles"] = profiles
    root["updatedAt"] = stamp

    let encoded = try JSONSerialization.data(
      withJSONObject: root,
      options: [.prettyPrinted, .sortedKeys]
    )
    let tmp = url.appendingPathExtension("tmp")
    try encoded.write(to: tmp, options: .atomic)
    _ = try FileManager.default.replaceItemAt(url, withItemAt: tmp)
    return try loadGroups(from: url)
  }

  private static func parseSummary(fallbackId: String, raw: [String: Any]) -> RuntimeBotProfileSummary? {
    let botId = (raw["botId"] as? String) ?? fallbackId
    let name = (raw["name"] as? String) ?? botId
    let tier = RuntimeBotTier(rawValue: (raw["tier"] as? String) ?? "assistant") ?? .assistant
    let parentBotId = raw["parentBotId"] as? String
    let lifecycle =
      RuntimeBotLifecycle(rawValue: (raw["lifecycle"] as? String) ?? "reusable") ?? .reusable
    let ttlHours = raw["ttlHours"] as? Int
    let locked = (raw["locked"] as? Bool) ?? false
    let roleSummary = (raw["roleSummary"] as? String) ?? ""
    let revision = (raw["revision"] as? Int) ?? 1
    let updatedAt = (raw["updatedAt"] as? String) ?? ""
    let evoRaw = (raw["evolution"] as? [String: Any]) ?? [:]
    let rawSnapshots = (evoRaw["snapshots"] as? [[String: Any]]) ?? []
    let snapshots: [RuntimeBotEvolutionSnapshot] = rawSnapshots.compactMap { snap in
      guard let rev = snap["revision"] as? Int else { return nil }
      return RuntimeBotEvolutionSnapshot(
        revision: rev,
        capturedAt: (snap["capturedAt"] as? String) ?? "",
        summary: (snap["summary"] as? String) ?? "",
        systemInstructions: snap["systemInstructions"] as? String
      )
    }
    let evolution = RuntimeBotEvolutionState(
      version: (evoRaw["version"] as? Int) ?? 1,
      consecutiveSuccesses: (evoRaw["consecutiveSuccesses"] as? Int) ?? 0,
      consecutiveFailures: (evoRaw["consecutiveFailures"] as? Int) ?? 0,
      totalRuns: (evoRaw["totalRuns"] as? Int) ?? 0,
      lastRunAt: evoRaw["lastRunAt"] as? String,
      lastEvolutionAt: evoRaw["lastEvolutionAt"] as? String,
      lastEvolutionSummary: evoRaw["lastEvolutionSummary"] as? String,
      snapshots: snapshots
    )
    return RuntimeBotProfileSummary(
      botId: botId,
      name: name,
      tier: tier,
      parentBotId: parentBotId,
      lifecycle: lifecycle,
      ttlHours: ttlHours,
      locked: locked,
      roleSummary: roleSummary,
      revision: revision,
      updatedAt: updatedAt,
      evolution: evolution
    )
  }

  private static func isoTimestamp(_ date: Date) -> String {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return formatter.string(from: date)
  }
}

/// Isolated fine-grained sub-store for Runtime v2 Assistant + Specialist hierarchy.
@MainActor
final class RuntimeBotControlStore: ObservableObject {
  @Published private(set) var groups: [RuntimeAssistantGroup] = []
  @Published private(set) var isLoading = false
  @Published private(set) var errorMessage: String?

  private let profilesURL: URL

  init(profilesURL: URL = RuntimeBotProfilesStoreIO.defaultProfilesURL) {
    self.profilesURL = profilesURL
  }

  func refresh() {
    isLoading = true
    errorMessage = nil
    let url = profilesURL
    Task.detached(priority: .userInitiated) {
      do {
        let loaded = try RuntimeBotProfilesStoreIO.loadGroups(from: url)
        await MainActor.run {
          self.groups = loaded
          self.isLoading = false
        }
      } catch {
        await MainActor.run {
          self.errorMessage = Self.describe(error)
          self.isLoading = false
        }
      }
    }
  }

  func toggleLocked(botId: String) {
    performMutation { url in
      try RuntimeBotProfilesStoreIO.toggleLocked(botId: botId, url: url)
    }
  }

  func setLifecycle(botId: String, lifecycle: RuntimeBotLifecycle) {
    performMutation { url in
      try RuntimeBotProfilesStoreIO.setLifecycle(botId: botId, lifecycle: lifecycle, url: url)
    }
  }

  func rollback(botId: String) {
    performMutation { url in
      try RuntimeBotProfilesStoreIO.rollbackToLatestSnapshot(botId: botId, url: url)
    }
  }

  private func performMutation(
    _ operation: @escaping @Sendable (URL) throws -> [RuntimeAssistantGroup]
  ) {
    let url = profilesURL
    errorMessage = nil
    Task.detached(priority: .userInitiated) {
      do {
        let updated = try operation(url)
        await MainActor.run {
          self.groups = updated
        }
      } catch {
        await MainActor.run {
          self.errorMessage = Self.describe(error)
        }
      }
    }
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
      }
    }
    return error.localizedDescription
  }
}
