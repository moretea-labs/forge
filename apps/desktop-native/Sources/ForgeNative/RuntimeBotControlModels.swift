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
