import Foundation

enum SemanticRecordKind: String {
  case requirement
  case plan
}
struct ForgeRecord: Identifiable {
  let recordId: String
  let title: String
  let state: String
  let kind: SemanticRecordKind
  let depth: Int
  let requirementId: String?
  let parentPlanId: String?
  var taskStatus: String? = nil
  var priority: String? = nil
  var origin: String? = nil
  var triageStage: String? = nil
  var journeyTag: String? = nil
  var verificationState: String? = nil
  var deferredUntil: String? = nil
  var deferReason: String? = nil
  var assignee: String? = nil
  var projectId: String? = nil
  var projectAssociation: String? = nil
  var repositoryId: String? = nil
  var parentRequirementId: String? = nil
  var progressSummary: String? = nil
  var observedUpdatedAt: String? = nil
  var observedRunStatus: String? = nil
  var observedRunRequiresReapproval = false
  var observedRunRecoveryPending = false
  var archivedAt: String? = nil
  var specRevision: Int? = nil
  var reconcileRequired = false
  var reconcileSourceRequirementId: String? = nil
  var reconcileSourceSpecRevision: Int? = nil
  var requirementBasisSpecRevision: Int? = nil
  var id: String { "\(kind.rawValue):\(recordId)" }
}
struct RequirementDependencyDetail: Identifiable {
  let requirementId: String
  let title: String
  let status: String?
  let revision: Int?
  let repoId: String?
  let missing: Bool
  var id: String { requirementId }
}
struct DependentRequirementDetail: Identifiable {
  let requirementId: String
  let title: String
  let status: String?
  let revision: Int?
  let repoId: String?
  let projectId: String?
  let priority: String?
  let assignee: String?
  let blocksDependent: Bool?
  var id: String { requirementId }
}
struct RequirementRecordDetail {
  let requirementId: String
  let revision: Int
  let title: String
  let outcomeStatement: String
  let state: String
  let acceptanceCriteria: [String]
  let progressSummary: String
  let remainingWork: [String]
  let acceptedEvidenceRefs: [String]
  let taskStatus: String?
  let priority: String?
  var origin: String? = nil
  var triageStage: String? = nil
  var journeyTag: String? = nil
  var verificationState: String? = nil
  var deferredUntil: String? = nil
  var deferReason: String? = nil
  let assignee: String?
  let dependencyRequirementIds: [String]
  let dependencyRequirements: [RequirementDependencyDetail]
  let blockingDependencyIds: [String]
  let dependentRequirements: [DependentRequirementDetail]?
  let dependentRequirementsTruncated: Bool?
  let dependentRequirementCount: Int?
  var archivedAt: String? = nil
  var archivedReason: String? = nil
  var specRevision: Int? = nil
  var reconcileRequired = false
  var reconcileSourceRequirementId: String? = nil
  var reconcileSourceSpecRevision: Int? = nil
}

struct PlanRecordItem: Identifiable {
  let id: String
  let objective: String
}

enum NativeWorkspaceReadbackError: LocalizedError {
  case invalidAutopilotStatusScope

  var errorDescription: String? {
    switch self {
    case .invalidAutopilotStatusScope:
      return L10n.t("semanticRecord.model.autopilotMismatchHidden")
    }
  }
}

struct AutopilotStatusDetail {
  let authorized: Bool
  let providerReady: Bool
  let runtimeActive: Bool
  let requiresReapproval: Bool
  let requirementRevision: Int?
  let approvedRevision: Int?
  let runStatus: String?
  let runId: String?
  let pendingProcessId: String?
  let pendingCommandRequestId: String?
  let stopReason: String?
  let currentPlanId: String?
  let lastSummary: String?
  let evidenceRefs: [String]
  let updatedAt: String?
  let model: String?
  let promptTokens: Int
  let completionTokens: Int
  let totalTokens: Int
  let maxTotalTokens: Int?
  let turns: Int
  let maxTurns: Int?
  let toolCalls: Int
  let maxToolCalls: Int?
  let checkpointPlanIds: [String]
  var providerBlocker: String? = nil
  var recentToolNames: [String] = []

  enum LongRunPreset {
    static let maxTurns = 48
    static let maxToolCalls = 128
    static let maxTotalTokens = 500_000
  }

  var latestToolName: String? {
    recentToolNames.reversed().first { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
  }

  var budgetProgressText: String? {
    var parts: [String] = []
    if let maxTurns, maxTurns > 0 {
      parts.append("\(turns)/\(maxTurns)T")
    } else if turns > 0 {
      parts.append("\(turns)T")
    }
    if let maxToolCalls, maxToolCalls > 0 {
      parts.append("\(toolCalls)/\(maxToolCalls)C")
    } else if toolCalls > 0 {
      parts.append("\(toolCalls)C")
    }
    return parts.isEmpty ? nil : parts.joined(separator: " · ")
  }

  var renewedBudget: (maxTurns: Int, maxToolCalls: Int, maxTotalTokens: Int) {
    let nextTurns = min(120, max(maxTurns ?? 12, 24))
    let nextToolCalls = min(320, max(maxToolCalls ?? 32, 64))
    let nextTokens = min(2_000_000, max(maxTotalTokens ?? 50_000, 200_000))
    return (nextTurns, nextToolCalls, nextTokens)
  }

  var needsBudgetRenewal: Bool {
    runStatus == "paused"
      && ["max_total_tokens_reached", "max_turns_reached", "max_tool_calls_reached"].contains(
        stopReason ?? "")
  }

  var checkpointPlanId: String? {
    guard !requiresReapproval, runStatus == "paused", let stopReason,
      stopReason.hasPrefix("human_checkpoint:")
    else { return nil }
    let planId = String(stopReason.dropFirst("human_checkpoint:".count))
    return planId.isEmpty ? nil : planId
  }

  var hasPendingProcessRecovery: Bool {
    pendingProcessId != nil || pendingCommandRequestId != nil
  }

  var pendingProcessRecoverySummary: String? {
    guard hasPendingProcessRecovery else { return nil }
    if checkpointPlanId != nil {
      return L10n.t("semanticRecord.model.checkpointBlockedUnconfirmed")
    }
    if !authorized || requiresReapproval || needsBudgetRenewal {
      return L10n.t("semanticRecord.model.reapproveBlockedUnconfirmed")
    }
    if !providerReady {
      return L10n.t("semanticRecord.model.verifyAfterServiceRecovery")
    }
    if pendingProcessId != nil {
      return L10n.t("semanticRecord.model.recoveryReadTerminalReceipt")
    }
    return L10n.t("semanticRecord.model.recoveryLookupByRequestId")
  }

  // One status-derived decision shared by Zen and the traditional Planning view.
  // An unconsumed Process correlation must be reconciled under the original authorization;
  // never reauthorize or accept a checkpoint while its terminal receipt is still unknown.
  func nextExecutionOperation(outcomeUnknown: Bool = false) -> String? {
    guard !outcomeUnknown else { return nil }
    if hasPendingProcessRecovery {
      if runtimeActive { return "pause" }
      guard checkpointPlanId == nil,
        authorized, !requiresReapproval, !needsBudgetRenewal,
        providerReady
      else { return nil }
      return ["running", "paused", "blocked", "failed"].contains(runStatus ?? "") ? "resume" : nil
    }
    if !providerReady && (!authorized || requiresReapproval || needsBudgetRenewal) { return nil }
    if !authorized || requiresReapproval || needsBudgetRenewal { return "authorize" }
    if runtimeActive { return "pause" }
    if checkpointPlanId != nil { return "accept_checkpoint" }
    guard providerReady else { return nil }
    return ["running", "paused", "blocked", "failed"].contains(runStatus ?? "") ? "resume" : "start"
  }
}

struct PlanRecordDetail {
  let planId: String
  let revision: Int
  let requirementId: String?
  let parentPlanId: String?
  let requirementBasisRevision: Int?
  let sourceBasisRevision: String?
  let goal: String
  let items: [PlanRecordItem]
  let resolvedDecisions: [String]
  let nonGoals: [String]
  var requirementBasisSpecRevision: Int? = nil
}

enum SemanticRecordDetail {
  case requirement(RequirementRecordDetail)
  case plan(PlanRecordDetail)
}
enum ProjectScheduleAction: String {
  case pause, resume, trigger, delete
}

struct ProjectScheduleOccurrence: Identifiable, Equatable, Sendable {
  let occurrenceId: String
  let scheduleId: String
  let status: String
  let decision: String
  let reason: String?
  let jobId: String?
  let handoffId: String?
  let createdAt: String
  let updatedAt: String
  var id: String { occurrenceId }
}

struct ProjectScheduleDetail: Identifiable {
  let scheduleId: String
  let name: String
  let enabled: Bool
  let trigger: String
  let operation: String
  let updatedAt: String?
  let lastTriggeredAt: String?
  let nextEligibleAt: String?
  let pausedReason: String?
  var repoId: String? = nil
  var workflowId: String? = nil
  var projectId: String? = nil
  var triggerType: String? = nil
  var everyMinutes: Int? = nil
  var cronExpression: String? = nil
  var revision: Int? = nil
  var lastOccurrenceId: String? = nil
  var consecutiveFailures: Int = 0
  var lastObservationStatus: String? = nil
  var recentOccurrences: [ProjectScheduleOccurrence] = []
  var id: String { repoId.map { "\($0):\(scheduleId)" } ?? scheduleId }
}

struct ProjectPluginDetail: Identifiable {
  let pluginId: String
  let displayName: String
  let pluginVersion: String?
  let provider: String?
  let enabled: Bool
  let lifecycle: String
  let health: String
  let ready: Bool
  let capabilities: [String]
  let actionCount: Int
  var id: String { pluginId }
}
