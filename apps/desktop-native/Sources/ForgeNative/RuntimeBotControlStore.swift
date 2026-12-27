import Foundation
import SwiftUI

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


/// Lightweight summary of a `bot.control` session run for Activity projection and jump resolution.
struct RuntimeBotRunSummary: Identifiable, Equatable, Sendable {
  let runId: String
  let botId: String
  let repoId: String?
  let status: String
  let activePhaseId: String?
  let activeRequirementId: String?
  let totalTurns: Int
  let updatedAt: String?
  let summary: String?

  var id: String { runId }

  var isActive: Bool {
    status.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "active"
  }
}

/// Read-only parser for `bot.control(list_runs)` payloads.
enum RuntimeBotRunIO {
  static func parseRuns(fromListRunsResponse payload: [String: Any]) -> [RuntimeBotRunSummary] {
    let rawArray = extractRunsArray(from: payload) ?? []
    return rawArray.compactMap { parseRun(raw: $0) }
  }

  private static func extractRunsArray(from payload: [String: Any]) -> [[String: Any]]? {
    if let direct = payload["runs"] as? [[String: Any]] { return direct }
    if let data = payload["data"] as? [String: Any],
      let nested = data["runs"] as? [[String: Any]]
    {
      return nested
    }
    if let result = payload["result"] as? [String: Any] {
      if let nested = result["runs"] as? [[String: Any]] { return nested }
      if let nestedData = result["data"] as? [String: Any],
        let runs = nestedData["runs"] as? [[String: Any]]
      {
        return runs
      }
    }
    return nil
  }

  private static func parseRun(raw: [String: Any]) -> RuntimeBotRunSummary? {
    let runId = ((raw["runId"] as? String) ?? (raw["run_id"] as? String))?
      .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let botId = ((raw["botId"] as? String) ?? (raw["bot_id"] as? String))?
      .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    guard !runId.isEmpty, !botId.isEmpty else { return nil }
    let rawRepoId = ((raw["repoId"] as? String) ?? (raw["repo_id"] as? String))?
      .trimmingCharacters(in: .whitespacesAndNewlines)
    let repoId = (rawRepoId?.isEmpty == false) ? rawRepoId : nil
    let status = (raw["status"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "active"
    let rawPhase = ((raw["activePhaseId"] as? String) ?? (raw["active_phase_id"] as? String))?
      .trimmingCharacters(in: .whitespacesAndNewlines)
    let activePhaseId = (rawPhase?.isEmpty == false) ? rawPhase : nil
    let rawReq = ((raw["activeRequirementId"] as? String) ?? (raw["active_requirement_id"] as? String))?
      .trimmingCharacters(in: .whitespacesAndNewlines)
    let activeRequirementId = (rawReq?.isEmpty == false) ? rawReq : nil
    let totalTurns = (raw["totalTurns"] as? Int) ?? (raw["total_turns"] as? Int) ?? 0
    let rawUpdated = ((raw["updatedAt"] as? String) ?? (raw["updated_at"] as? String))?
      .trimmingCharacters(in: .whitespacesAndNewlines)
    let updatedAt = (rawUpdated?.isEmpty == false) ? rawUpdated : nil
    let rawSummary = (raw["summary"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
    let summary = (rawSummary?.isEmpty == false) ? rawSummary : nil
    return RuntimeBotRunSummary(
      runId: runId,
      botId: botId,
      repoId: repoId,
      status: status,
      activePhaseId: activePhaseId,
      activeRequirementId: activeRequirementId,
      totalTurns: totalTurns,
      updatedAt: updatedAt,
      summary: summary
    )
  }
}

/// Read-only parser & offline fallback for `bot.control(list_workflow_memories)` and `recalledWorkflowMemories`.
/// Replay/Refine actions strictly strip `requirement_id` so closed requirements are never auto-reattached.
enum RuntimeBotWorkflowMemoryIO {
  static var defaultWorkflowMemoriesURL: URL {
    FileManager.default.homeDirectoryForCurrentUser
      .appendingPathComponent(".forge/controller/config/bots/workflow-memories.json")
  }

  static func loadMemories(
    from url: URL = defaultWorkflowMemoriesURL,
    botId: String? = nil,
    repoId: String? = nil,
    limit: Int = 20
  ) throws -> [RuntimeBotWorkflowMemoryItem] {
    guard FileManager.default.fileExists(atPath: url.path) else {
      return []
    }
    let data = try Data(contentsOf: url)
    guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any],
      let rawMemories = root["memories"] as? [[String: Any]]
    else {
      return []
    }
    let cleanBotId = botId?.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanRepoId = repoId?.trimmingCharacters(in: .whitespacesAndNewlines)
    var items = rawMemories.compactMap { parseItem(raw: $0) }
    if let cleanBotId, !cleanBotId.isEmpty {
      items = items.filter { $0.memory.botId == cleanBotId }
    }
    if let cleanRepoId, !cleanRepoId.isEmpty {
      items = items.filter { $0.memory.repoId == cleanRepoId }
    }
    items.sort { $0.memory.lastSucceededAt > $1.memory.lastSucceededAt }
    let capped = max(1, min(100, limit))
    return Array(items.prefix(capped))
  }

  static func parseMemories(fromListResponse payload: [String: Any]) -> [RuntimeBotWorkflowMemoryItem] {
    let rawArray = extractArray(named: "memories", from: payload) ?? []
    return rawArray.compactMap { parseItem(raw: $0) }
  }

  static func parseRecalledMemories(fromResponse payload: [String: Any]) -> [RuntimeBotWorkflowMemoryItem] {
    parseRecalledMemoriesIfPresent(fromResponse: payload) ?? []
  }

  static func parseRecalledMemoriesIfPresent(fromResponse payload: [String: Any]) -> [RuntimeBotWorkflowMemoryItem]? {
    guard let rawArray = extractArray(named: "recalledWorkflowMemories", from: payload) else {
      return nil
    }
    return rawArray.compactMap { parseItem(raw: $0) }
  }

  static func parseRunId(fromResponse payload: [String: Any]) -> String? {
    func extract(from dict: [String: Any]) -> String? {
      if let run = dict["run"] as? [String: Any] {
        let raw = (run["runId"] as? String) ?? (run["run_id"] as? String)
        let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let trimmed, !trimmed.isEmpty { return trimmed }
      }
      let direct = (dict["runId"] as? String) ?? (dict["run_id"] as? String)
      let trimmed = direct?.trimmingCharacters(in: .whitespacesAndNewlines)
      return (trimmed?.isEmpty == false) ? trimmed : nil
    }
    if let found = extract(from: payload) { return found }
    if let nested = payload["data"] as? [String: Any], let found = extract(from: nested) { return found }
    if let resultObj = payload["result"] as? [String: Any], let found = extract(from: resultObj) { return found }
    return nil
  }

  static func parseActiveRunId(fromListRunsResponse payload: [String: Any]) -> String? {
    guard let runs = extractArray(named: "runs", from: payload), let first = runs.first else {
      return nil
    }
    let rawId = (first["runId"] as? String) ?? (first["run_id"] as? String)
    let trimmed = rawId?.trimmingCharacters(in: .whitespacesAndNewlines)
    return (trimmed?.isEmpty == false) ? trimmed : nil
  }

  private static func extractArray(named key: String, from payload: [String: Any]) -> [[String: Any]]? {
    if let direct = payload[key] as? [[String: Any]] {
      return direct
    }
    if let nested = payload["data"] as? [String: Any],
      let nestedItems = nested[key] as? [[String: Any]]
    {
      return nestedItems
    }
    if let resultObj = payload["result"] as? [String: Any],
      let resultItems = resultObj[key] as? [[String: Any]]
    {
      return resultItems
    }
    return nil
  }

  private static func parseItem(raw: [String: Any]) -> RuntimeBotWorkflowMemoryItem? {
    // Supports both flat `{ ...memory, replayAction, refineAction }` (list_workflow_memories)
    // and nested `{ memory: { ... }, score, matchReasons, replayAction, refineAction }` (recalledWorkflowMemories).
    let memoryRaw = (raw["memory"] as? [String: Any]) ?? raw
    guard let memory = parseRecord(raw: memoryRaw) else { return nil }

    let score: Double?
    if let d = raw["score"] as? Double {
      score = d
    } else if let i = raw["score"] as? Int {
      score = Double(i)
    } else {
      score = nil
    }
    let matchReasons = (raw["matchReasons"] as? [String]) ?? []

    let replayAction = parseAction(
      raw: raw["replayAction"] as? [String: Any],
      fallbackMemory: memory,
      mode: .replay
    )
    let refineAction = parseAction(
      raw: raw["refineAction"] as? [String: Any],
      fallbackMemory: memory,
      mode: .refine
    )

    return RuntimeBotWorkflowMemoryItem(
      memory: memory,
      score: score,
      matchReasons: matchReasons,
      replayAction: replayAction,
      refineAction: refineAction
    )
  }

  private static func parseRecord(raw: [String: Any]) -> RuntimeBotWorkflowMemoryRecord? {
    guard let memoryId = raw["memoryId"] as? String, !memoryId.isEmpty,
      let botId = raw["botId"] as? String, !botId.isEmpty
    else {
      return nil
    }
    let successCount = (raw["successCount"] as? Int) ?? 1
    return RuntimeBotWorkflowMemoryRecord(
      memoryId: memoryId,
      botId: botId,
      repoId: raw["repoId"] as? String,
      workflowId: raw["workflowId"] as? String,
      stage: raw["stage"] as? String,
      focusScopes: (raw["focusScopes"] as? [String]) ?? [],
      triggerKeywords: (raw["triggerKeywords"] as? [String]) ?? [],
      checkpointSummaries: (raw["checkpointSummaries"] as? [String]) ?? [],
      lastRunId: (raw["lastRunId"] as? String) ?? "",
      lastRequirementId: raw["lastRequirementId"] as? String,
      lastSummary: raw["lastSummary"] as? String,
      allowedPaths: (raw["allowedPaths"] as? [String]) ?? [],
      successCount: successCount,
      firstSucceededAt: (raw["firstSucceededAt"] as? String) ?? "",
      lastSucceededAt: (raw["lastSucceededAt"] as? String) ?? ""
    )
  }

  private static func parseAction(
    raw: [String: Any]?,
    fallbackMemory: RuntimeBotWorkflowMemoryRecord,
    mode: RuntimeBotWorkflowReplayAction.Mode
  ) -> RuntimeBotWorkflowReplayAction {
    let args = (raw?["arguments"] as? [String: Any]) ?? [:]
    let botId = (args["bot_id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
    let resolvedBotId = (botId?.isEmpty == false) ? botId! : fallbackMemory.botId
    let rawRepoId = (args["repo_id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
    let resolvedRepoId = (rawRepoId?.isEmpty == false) ? rawRepoId : fallbackMemory.repoId
    let rawPaths = (args["allowed_paths"] as? [String]) ?? fallbackMemory.allowedPaths
    let defaultLabel = mode == .replay
      ? "Replay \(fallbackMemory.displayTitle)"
      : "Refine \(fallbackMemory.displayTitle)"
    let label = (raw?["label"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
    let newRun = mode == .refine ? true : ((args["new_run"] as? Bool) ?? false)

    // Intentionally never read or store `args["requirement_id"]`.
    return RuntimeBotWorkflowReplayAction(
      capabilityId: (raw?["capabilityId"] as? String) ?? "bot.control",
      action: (raw?["action"] as? String) ?? "session_open",
      mode: mode,
      label: (label?.isEmpty == false) ? label! : defaultLabel,
      botId: resolvedBotId,
      repoId: resolvedRepoId,
      allowedPaths: rawPaths,
      newRun: newRun
    )
  }
}

/// Isolated fine-grained sub-store for Runtime v2 Assistant + Specialist hierarchy.
/// Uses Runtime `bot.control` RPC as Single Writer Authority, with read-only disk fallback when offline.
@MainActor
final class RuntimeBotControlStore: ObservableObject {
  typealias Transport = @Sendable (_ action: String, _ arguments: [String: Any]) async throws -> [String: Any]

  @Published private(set) var groups: [RuntimeAssistantGroup] = []
  @Published private(set) var workflowMemories: [RuntimeBotWorkflowMemoryItem] = []
  @Published private(set) var recalledWorkflowMemories: [RuntimeBotWorkflowMemoryItem] = []
  struct ActiveWorkflowMemoryAction: Equatable {
    let memoryId: String
    let mode: RuntimeBotWorkflowReplayAction.Mode
  }

  @Published private(set) var isLoadingWorkflowMemories = false
  @Published private(set) var activeWorkflowMemoryAction: ActiveWorkflowMemoryAction?
  @Published private(set) var lastReusedWorkflowLabel: String?
  @Published private(set) var lastReusedWorkflowRunId: String?
  @Published private(set) var lastReusedWorkflowBotId: String?
  @Published private(set) var isLoading = false
  @Published private(set) var isMutating = false
  @Published private(set) var errorMessage: String?
  @Published private(set) var errorDiagnostic: String?

  private let profilesURL: URL
  private let workflowMemoriesURL: URL
  private let transport: Transport

  init(
    profilesURL: URL = RuntimeBotProfilesStoreIO.defaultProfilesURL,
    workflowMemoriesURL: URL = RuntimeBotWorkflowMemoryIO.defaultWorkflowMemoriesURL,
    transport: Transport? = nil
  ) {
    self.profilesURL = profilesURL
    self.workflowMemoriesURL = workflowMemoriesURL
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
    errorDiagnostic = nil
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
        let notice = Self.describeNotice(fallbackError)
        self.errorMessage = notice.message
        self.errorDiagnostic = notice.diagnosticDetail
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
      errorDiagnostic = nil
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


  func refreshWorkflowMemories(botId: String? = nil, repoId: String? = nil, limit: Int = 20) {
    Task { [weak self] in
      await self?.refreshWorkflowMemoriesAsync(botId: botId, repoId: repoId, limit: limit)
    }
  }

  func refreshWorkflowMemoriesAsync(botId: String? = nil, repoId: String? = nil, limit: Int = 20) async {
    isLoadingWorkflowMemories = true
    errorMessage = nil
    errorDiagnostic = nil
    let transport = self.transport
    let url = self.workflowMemoriesURL
    var args: [String: Any] = ["limit": max(1, min(100, limit))]
    if let botId, !botId.isEmpty { args["bot_id"] = botId }
    if let repoId, !repoId.isEmpty { args["repo_id"] = repoId }
    do {
      let response = try await transport("list_workflow_memories", args)
      self.workflowMemories = RuntimeBotWorkflowMemoryIO.parseMemories(fromListResponse: response)
      await self.recallActiveRunWorkflowMemoriesIfAvailable(botId: botId, repoId: repoId)
      self.isLoadingWorkflowMemories = false
    } catch {
      do {
        let fallback = try await Task.detached(priority: .userInitiated) {
          try RuntimeBotWorkflowMemoryIO.loadMemories(from: url, botId: botId, repoId: repoId, limit: limit)
        }.value
        self.workflowMemories = fallback
        await self.recallActiveRunWorkflowMemoriesIfAvailable(botId: botId, repoId: repoId)
        self.isLoadingWorkflowMemories = false
      } catch let fallbackError {
        let notice = Self.describeNotice(fallbackError)
        self.errorMessage = notice.message
        self.errorDiagnostic = notice.diagnosticDetail
        self.isLoadingWorkflowMemories = false
      }
    }
  }

  func recallActiveRunWorkflowMemoriesIfAvailable(botId: String? = nil, repoId: String? = nil) async {
    var listArgs: [String: Any] = ["status": "active", "limit": 1]
    if let botId, !botId.isEmpty { listArgs["bot_id"] = botId }
    if let repoId, !repoId.isEmpty { listArgs["repo_id"] = repoId }
    do {
      let runsResponse = try await transport("list_runs", listArgs)
      guard let activeRunId = RuntimeBotWorkflowMemoryIO.parseActiveRunId(fromListRunsResponse: runsResponse) else {
        self.recalledWorkflowMemories = []
        return
      }
      await recallWorkflowMemoriesForRunAsync(runId: activeRunId)
    } catch {
      // Non-fatal advisory lookup
    }
  }

  func recallWorkflowMemoriesForRunAsync(runId: String) async {
    let cleanRunId = runId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanRunId.isEmpty else { return }
    do {
      let response = try await transport("session_directive", ["run_id": cleanRunId])
      self.recalledWorkflowMemories = RuntimeBotWorkflowMemoryIO.parseRecalledMemories(fromResponse: response)
    } catch {
      // Non-fatal advisory recall
    }
  }

  @discardableResult
  func executeWorkflowMemoryActionAsync(
    _ action: RuntimeBotWorkflowReplayAction,
    memoryId: String? = nil
  ) async -> Bool {
    isMutating = true
    activeWorkflowMemoryAction = memoryId.map { ActiveWorkflowMemoryAction(memoryId: $0, mode: action.mode) }
    errorMessage = nil
    errorDiagnostic = nil
    lastReusedWorkflowLabel = nil
    lastReusedWorkflowRunId = nil
    lastReusedWorkflowBotId = nil
    defer {
      isMutating = false
      activeWorkflowMemoryAction = nil
    }
    do {
      let response = try await transport(action.action, action.rpcArguments)
      let returnedRunId = RuntimeBotWorkflowMemoryIO.parseRunId(fromResponse: response)
      if let recalled = RuntimeBotWorkflowMemoryIO.parseRecalledMemoriesIfPresent(fromResponse: response) {
        self.recalledWorkflowMemories = recalled
      } else if let runId = returnedRunId {
        await recallWorkflowMemoriesForRunAsync(runId: runId)
      }
      self.lastReusedWorkflowRunId = returnedRunId
      self.lastReusedWorkflowBotId = action.botId
      self.lastReusedWorkflowLabel = action.label
      return true
    } catch {
      let notice = Self.describeNotice(error)
      self.errorMessage = notice.message
      self.errorDiagnostic = notice.diagnosticDetail
      return false
    }
  }

  func executeWorkflowMemoryAction(
    _ action: RuntimeBotWorkflowReplayAction,
    memoryId: String? = nil
  ) {
    Task { [weak self] in
      _ = await self?.executeWorkflowMemoryActionAsync(action, memoryId: memoryId)
    }
  }

  func dismissLastReusedWorkflowBanner() {
    lastReusedWorkflowLabel = nil
    lastReusedWorkflowRunId = nil
    lastReusedWorkflowBotId = nil
  }

  private func performRpcMutation(action: String, arguments: [String: Any]) async -> Bool {
    isMutating = true
    errorMessage = nil
    errorDiagnostic = nil
    defer { isMutating = false }
    do {
      _ = try await transport(action, arguments)
      let refreshed = try await transport("list", ["include_archived": true])
      self.groups = try RuntimeBotProfilesStoreIO.parseGroups(fromListResponse: refreshed)
      return true
    } catch {
      let notice = Self.describeNotice(error)
      self.errorMessage = notice.message
      self.errorDiagnostic = notice.diagnosticDetail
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

  private static func describeNotice(_ error: Error) -> ForgeBridgeErrorLocalizer.LocalizedNotice {
    if let storeError = error as? RuntimeBotControlStoreError {
      switch storeError {
      case .legacyOrInvalidSchema(let version):
        return ForgeBridgeErrorLocalizer.LocalizedNotice(
          message: L10n.t("settings.specialists.error.incompatibleSchema", version.map(String.init) ?? "unknown")
        )
      case .profileNotFound(let id):
        return ForgeBridgeErrorLocalizer.LocalizedNotice(
          message: L10n.t("settings.specialists.error.profileNotFound", id)
        )
      case .profileLocked(let id):
        return ForgeBridgeErrorLocalizer.LocalizedNotice(
          message: L10n.t("settings.specialists.error.profileLocked", id)
        )
      case .noSnapshotsAvailable(let id):
        return ForgeBridgeErrorLocalizer.LocalizedNotice(
          message: L10n.t("settings.specialists.error.noSnapshots", id)
        )
      case .invalidSpecialistId:
        return ForgeBridgeErrorLocalizer.LocalizedNotice(
          message: L10n.t("settings.specialists.error.invalidId")
        )
      case .remote(let message):
        let trimmed = message.trimmingCharacters(in: .whitespacesAndNewlines)
        let notice = ForgeBridgeErrorLocalizer.presentableNotice(trimmed)
        return ForgeBridgeErrorLocalizer.LocalizedNotice(
          message: notice.message,
          diagnosticDetail: notice.diagnosticDetail ?? (trimmed != notice.message && !trimmed.isEmpty ? trimmed : nil)
        )
      }
    }
    let trimmed = error.localizedDescription.trimmingCharacters(in: .whitespacesAndNewlines)
    let notice = ForgeBridgeErrorLocalizer.presentableNotice(trimmed)
    return ForgeBridgeErrorLocalizer.LocalizedNotice(
      message: notice.message,
      diagnosticDetail: notice.diagnosticDetail ?? (trimmed != notice.message && !trimmed.isEmpty ? trimmed : nil)
    )
  }

  private static func describe(_ error: Error) -> String {
    describeNotice(error).message
  }
}
