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

struct RuntimeBotWorkflowReplayAction: Equatable, Sendable {
  enum Mode: String, Codable, Equatable, Sendable {
    case replay
    case refine
  }

  let capabilityId: String
  let action: String
  let mode: Mode
  let label: String
  let botId: String
  let repoId: String?
  let allowedPaths: [String]
  let newRun: Bool

  /// Strictly omits `requirement_id` so Replay/Refine never re-attaches a closed requirement.
  var rpcArguments: [String: Any] {
    var args: [String: Any] = ["bot_id": botId]
    if let repoId, !repoId.isEmpty { args["repo_id"] = repoId }
    if !allowedPaths.isEmpty { args["allowed_paths"] = allowedPaths }
    if newRun { args["new_run"] = true }
    return args
  }
}

struct RuntimeBotWorkflowMemoryRecord: Identifiable, Equatable, Sendable {
  let memoryId: String
  let botId: String
  let repoId: String?
  let workflowId: String?
  let stage: String?
  let focusScopes: [String]
  let triggerKeywords: [String]
  let checkpointSummaries: [String]
  let lastRunId: String
  /// Historical metadata only; never forwarded into replay/refine RPC arguments.
  let lastRequirementId: String?
  let lastSummary: String?
  let allowedPaths: [String]
  let successCount: Int
  let firstSucceededAt: String
  let lastSucceededAt: String

  var id: String { memoryId }

  var displayTitle: String {
    if let workflowId, !workflowId.isEmpty { return workflowId }
    return botId
  }

  var displaySummary: String? {
    if let lastSummary, !lastSummary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      return lastSummary.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    return checkpointSummaries.first(where: { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty })
  }
}

struct RuntimeBotWorkflowMemoryItem: Identifiable, Equatable, Sendable {
  let memory: RuntimeBotWorkflowMemoryRecord
  let score: Double?
  let matchReasons: [String]
  let replayAction: RuntimeBotWorkflowReplayAction
  let refineAction: RuntimeBotWorkflowReplayAction

  var id: String { memory.memoryId }
}
