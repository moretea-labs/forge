import Foundation

/// Structured result of `execute_workflow`, preserving `runId` and `status` alongside
/// `ok` and `summary` so post-execution UI can jump directly into the live run or copy its ID.
struct WorkflowExecutionOutcome: Equatable, Sendable {
  let ok: Bool
  let summary: String
  let runId: String?
  let status: String?
  let requiresReconciliation: Bool
  let externalId: String?
  let externalUrl: String?

  private static let reconcileStatuses: Set<String> = [
    "reconcile_required",
    "outcome_unknown",
    "unknown",
  ]

  private static let failureStatuses: Set<String> = [
    "failed",
    "error",
    "cancelled",
    "canceled",
    "timed_out",
    "timeout",
    "rejected",
    "blocked",
  ]

  init(
    ok: Bool,
    summary: String,
    runId: String? = nil,
    status: String? = nil,
    requiresReconciliation: Bool = false,
    externalId: String? = nil,
    externalUrl: String? = nil
  ) {
    self.ok = ok
    self.summary = summary
    let trimmedRun = runId?.trimmingCharacters(in: .whitespacesAndNewlines)
    self.runId = (trimmedRun?.isEmpty == false) ? trimmedRun : nil
    let trimmedStatus = status?.trimmingCharacters(in: .whitespacesAndNewlines)
    self.status = (trimmedStatus?.isEmpty == false) ? trimmedStatus : nil
    self.requiresReconciliation = requiresReconciliation
    let trimmedExtId = externalId?.trimmingCharacters(in: .whitespacesAndNewlines)
    self.externalId = (trimmedExtId?.isEmpty == false) ? trimmedExtId : nil
    self.externalUrl = Self.validatedHTTPURLString(externalUrl)
  }

  static func validatedHTTPURLString(_ raw: String?) -> String? {
    guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
      !trimmed.isEmpty,
      let url = URL(string: trimmed),
      let scheme = url.scheme?.lowercased(),
      scheme == "http" || scheme == "https",
      url.host?.isEmpty == false
    else {
      return nil
    }
    return trimmed
  }

  private static func firstNonEmptyString(
    in dicts: [[String: Any]],
    keys: [String]
  ) -> String? {
    for dict in dicts {
      for key in keys {
        if let value = dict[key] as? String {
          let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
          if !trimmed.isEmpty { return trimmed }
        }
      }
    }
    return nil
  }

  static func parse(from dict: [String: Any]) -> WorkflowExecutionOutcome {
    let run = dict["run"] as? [String: Any]
    let runReceipt = run?["receipt"] as? [String: Any]
    let topReceipt = dict["receipt"] as? [String: Any]
    let sources: [[String: Any]] = [runReceipt, topReceipt, run, dict].compactMap { $0 }

    let rawStatus = (run?["status"] as? String) ?? (dict["status"] as? String) ?? "completed"
    let status = rawStatus.trimmingCharacters(in: .whitespacesAndNewlines)
    let normalizedStatus = status.lowercased()
    let rawRunId =
      (run?["runId"] as? String)
      ?? (run?["id"] as? String)
      ?? (dict["runId"] as? String)
      ?? ""
    let trimmedRunId = rawRunId.trimmingCharacters(in: .whitespacesAndNewlines)
    let explicitOk = dict["ok"] as? Bool
    let explicitReconcile =
      (run?["reconcileRequired"] as? Bool ?? false)
      || (dict["reconcileRequired"] as? Bool ?? false)
      || (run?["outcomeUnknown"] as? Bool ?? false)
      || (dict["outcomeUnknown"] as? Bool ?? false)
    let needsReconcile = explicitReconcile || reconcileStatuses.contains(normalizedStatus)
    let isFailure = failureStatuses.contains(normalizedStatus)
    let isOk = (explicitOk ?? true) && !needsReconcile && !isFailure

    let externalId = firstNonEmptyString(
      in: sources,
      keys: ["externalId", "postId", "receiptId", "tweetId"]
    )
    let rawExternalUrl = firstNonEmptyString(
      in: sources,
      keys: ["externalUrl", "postUrl", "receiptUrl", "url"]
    )

    let detail: String
    if needsReconcile && !trimmedRunId.isEmpty {
      detail = L10n.t("workflow.governance.runReconcileSummary", "\(trimmedRunId)", "\(status)")
    } else if !trimmedRunId.isEmpty {
      detail = L10n.t("workflow.governance.runStatusSummary", "\(trimmedRunId)", "\(status)")
    } else {
      detail = L10n.t("requirementDetail.statusValue", "\(status)")
    }
    return WorkflowExecutionOutcome(
      ok: isOk,
      summary: detail,
      runId: trimmedRunId.isEmpty ? nil : trimmedRunId,
      status: status.isEmpty ? nil : status,
      requiresReconciliation: needsReconcile,
      externalId: externalId,
      externalUrl: rawExternalUrl
    )
  }

  static func reconcileBotPrompt(
    workflowId: String,
    title: String,
    runId: String?,
    status: String?,
    inputsSummary: String?
  ) -> String {
    let inputsSuffix: String
    if let inputsSummary, !inputsSummary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      inputsSuffix = L10n.t(
        "workflow.runSheet.reconcileInputsSuffix",
        "\(inputsSummary.trimmingCharacters(in: .whitespacesAndNewlines))"
      )
    } else {
      inputsSuffix = ""
    }
    return L10n.t(
      "workflow.runSheet.reconcileBotPrompt",
      "\(title)",
      "\(workflowId)",
      "\(runId ?? "unknown")",
      "\(status ?? "reconcile_required")",
      "\(inputsSuffix)"
    )
  }

  static func diagnoseBotPrompt(
    workflowId: String,
    title: String,
    runId: String?,
    status: String?,
    summary: String,
    inputsSummary: String?
  ) -> String {
    let inputsSuffix: String
    if let inputsSummary, !inputsSummary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      inputsSuffix = L10n.t(
        "workflow.runSheet.reconcileInputsSuffix",
        "\(inputsSummary.trimmingCharacters(in: .whitespacesAndNewlines))"
      )
    } else {
      inputsSuffix = ""
    }
    return L10n.t(
      "workflow.runSheet.diagnoseBotPrompt",
      "\(title)",
      "\(workflowId)",
      "\(runId ?? "n/a")",
      "\(status ?? "failed")",
      "\(inputsSuffix)",
      "\(summary)"
    )
  }
}

/// Persistent receipt captured after executing a workflow from `WorkflowRunSheet`.
/// Unresolved `requiresReconciliation` receipts are stored separately so reopening
/// the sheet or restarting Forge keeps the duplicate-write safety lock active.
struct WorkflowRunReceipt: Codable, Equatable, Sendable {
  let workflowId: String
  let runId: String?
  let status: String?
  let summary: String
  let ok: Bool
  let requiresReconciliation: Bool
  let inputsSummary: String?
  let externalId: String?
  let externalUrl: String?
  /// Non-sensitive routing keys persisted solely to pre-fill downstream follow-up workflows
  /// (for example `account`, `session_id`, `post_url`). Free-text copy/replies are excluded.
  let handoffInputs: [String: String]?
  let recordedAt: Date

  init(
    workflowId: String,
    runId: String?,
    status: String?,
    summary: String,
    ok: Bool,
    requiresReconciliation: Bool,
    inputsSummary: String?,
    externalId: String?,
    externalUrl: String?,
    handoffInputs: [String: String]? = nil,
    recordedAt: Date
  ) {
    self.workflowId = workflowId
    self.runId = runId
    self.status = status
    self.summary = summary
    self.ok = ok
    self.requiresReconciliation = requiresReconciliation
    self.inputsSummary = inputsSummary
    self.externalId = externalId
    self.externalUrl = externalUrl
    self.handoffInputs = WorkflowFollowUpHandoff.sanitizeHandoffInputs(handoffInputs)
    self.recordedAt = recordedAt
  }

  func toOutcome() -> WorkflowExecutionOutcome {
    WorkflowExecutionOutcome(
      ok: ok,
      summary: summary,
      runId: runId,
      status: status,
      requiresReconciliation: requiresReconciliation,
      externalId: externalId,
      externalUrl: externalUrl
    )
  }
}

enum WorkflowRunReceiptStore {
  static let latestKeyPrefix = "forge.workflow.receipts.latest.v1."
  static let pendingReconcileKeyPrefix = "forge.workflow.receipts.pendingReconcile.v1."
  static let pendingReconcileIndexKey = "forge.workflow.receipts.pendingReconcileIndex.v1"

  static func storageKey(prefix: String, workflowId: String) -> String {
    prefix + workflowId.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  @discardableResult
  static func record(
    workflowId: String,
    outcome: WorkflowExecutionOutcome,
    inputsSummary: String?,
    handoffInputs: [String: String]? = nil,
    defaults: UserDefaults = .standard,
    now: Date = Date()
  ) -> WorkflowRunReceipt? {
    let trimmedId = workflowId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedId.isEmpty else { return nil }
    let cleanInputs = inputsSummary?.trimmingCharacters(in: .whitespacesAndNewlines)
    let receipt = WorkflowRunReceipt(
      workflowId: trimmedId,
      runId: outcome.runId,
      status: outcome.status,
      summary: outcome.summary,
      ok: outcome.ok,
      requiresReconciliation: outcome.requiresReconciliation,
      inputsSummary: (cleanInputs?.isEmpty == false) ? cleanInputs : nil,
      externalId: outcome.externalId,
      externalUrl: outcome.externalUrl,
      handoffInputs: handoffInputs,
      recordedAt: now
    )
    if let data = try? JSONEncoder().encode(receipt) {
      defaults.set(data, forKey: storageKey(prefix: latestKeyPrefix, workflowId: trimmedId))
      if outcome.requiresReconciliation {
        defaults.set(
          data,
          forKey: storageKey(prefix: pendingReconcileKeyPrefix, workflowId: trimmedId)
        )
        var ids = loadPendingReconcileWorkflowIds(defaults: defaults)
        ids.insert(trimmedId)
        defaults.set(Array(ids).sorted(), forKey: pendingReconcileIndexKey)
      } else if let pending = loadPendingReconcile(workflowId: trimmedId, defaults: defaults),
        let resolvedRunId = outcome.runId,
        !resolvedRunId.isEmpty,
        pending.runId == resolvedRunId
      {
        clearPendingReconcile(workflowId: trimmedId, defaults: defaults)
      }
    }
    return receipt
  }

  static func loadLatest(
    workflowId: String,
    defaults: UserDefaults = .standard
  ) -> WorkflowRunReceipt? {
    let trimmedId = workflowId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedId.isEmpty,
      let data = defaults.data(forKey: storageKey(prefix: latestKeyPrefix, workflowId: trimmedId)),
      let decoded = try? JSONDecoder().decode(WorkflowRunReceipt.self, from: data)
    else {
      return nil
    }
    return decoded
  }

  static func loadPendingReconcile(
    workflowId: String,
    defaults: UserDefaults = .standard
  ) -> WorkflowRunReceipt? {
    let trimmedId = workflowId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedId.isEmpty,
      let data = defaults.data(
        forKey: storageKey(prefix: pendingReconcileKeyPrefix, workflowId: trimmedId)
      ),
      let decoded = try? JSONDecoder().decode(WorkflowRunReceipt.self, from: data),
      decoded.requiresReconciliation
    else {
      return nil
    }
    return decoded
  }

  static func loadPendingReconcileWorkflowIds(
    defaults: UserDefaults = .standard
  ) -> Set<String> {
    guard let list = defaults.stringArray(forKey: pendingReconcileIndexKey) else {
      return []
    }
    let valid = list.filter { loadPendingReconcile(workflowId: $0, defaults: defaults) != nil }
    return Set(valid)
  }

  static func clearPendingReconcile(
    workflowId: String,
    defaults: UserDefaults = .standard
  ) {
    let trimmedId = workflowId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedId.isEmpty else { return }
    defaults.removeObject(
      forKey: storageKey(prefix: pendingReconcileKeyPrefix, workflowId: trimmedId)
    )
    var ids = (defaults.stringArray(forKey: pendingReconcileIndexKey) ?? [])
    ids.removeAll { $0 == trimmedId }
    defaults.set(Array(Set(ids)).sorted(), forKey: pendingReconcileIndexKey)
  }
}

/// Deterministic handoff descriptor linking verified release-growth receipts to their
/// downstream follow-up workflow (`x.publish-post` -> `x.observe-post-metrics` after 12h,
/// and `x.observe-post-metrics` -> `x.reply-to-comment`).
struct WorkflowFollowUpHandoff: Equatable, Sendable {
  static let defaultObserveDelay: TimeInterval = 12 * 3600
  static let allowedHandoffInputKeys: Set<String> = ["account", "session_id", "post_url"]

  let sourceWorkflowId: String
  let targetWorkflowId: String
  let postId: String?
  let postUrl: String
  let recordedAt: Date
  let dueAt: Date?
  let prefillValues: [String: WorkflowConfigValue]

  func isDue(now: Date = Date()) -> Bool {
    guard let dueAt else { return true }
    return now >= dueAt
  }

  func remainingInterval(now: Date = Date()) -> TimeInterval {
    guard let dueAt else { return 0 }
    return max(0, dueAt.timeIntervalSince(now))
  }

  func remainingDurationLabel(now: Date = Date()) -> String {
    let totalMinutes = Int(ceil(remainingInterval(now: now) / 60))
    let hours = totalMinutes / 60
    let minutes = totalMinutes % 60
    if hours > 0 && minutes > 0 {
      return "\(hours)h \(minutes)m"
    }
    if hours > 0 {
      return "\(hours)h"
    }
    return "\(max(1, minutes))m"
  }

  static func sanitizeHandoffInputs(_ raw: [String: String]?) -> [String: String]? {
    guard let raw else { return nil }
    var out: [String: String] = [:]
    for (key, value) in raw {
      let cleanKey = key.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      guard allowedHandoffInputKeys.contains(cleanKey) else { continue }
      let cleanValue = value.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !cleanValue.isEmpty else { continue }
      if cleanKey == "post_url" {
        guard let validated = WorkflowExecutionOutcome.validatedHTTPURLString(cleanValue) else {
          continue
        }
        out[cleanKey] = validated
      } else {
        out[cleanKey] = cleanValue
      }
    }
    return out.isEmpty ? nil : out
  }

  static func extractHandoffInputs(from inputs: [String: Any]) -> [String: String]? {
    var raw: [String: String] = [:]
    for key in allowedHandoffInputKeys {
      if let value = inputs[key] as? String {
        raw[key] = value
      }
    }
    return sanitizeHandoffInputs(raw)
  }

  static func from(receipt: WorkflowRunReceipt) -> WorkflowFollowUpHandoff? {
    guard receipt.ok, !receipt.requiresReconciliation else { return nil }
    let sourceId = receipt.workflowId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let targetId: String
    let dueAt: Date?
    switch sourceId {
    case "x.publish-post":
      targetId = "x.observe-post-metrics"
      dueAt = receipt.recordedAt.addingTimeInterval(defaultObserveDelay)
    case "x.observe-post-metrics":
      targetId = "x.reply-to-comment"
      dueAt = nil
    default:
      return nil
    }
    let resolvedPostUrl =
      WorkflowExecutionOutcome.validatedHTTPURLString(receipt.externalUrl)
      ?? WorkflowExecutionOutcome.validatedHTTPURLString(receipt.handoffInputs?["post_url"])
    guard let postUrl = resolvedPostUrl else { return nil }

    var prefill: [String: WorkflowConfigValue] = ["post_url": .string(postUrl)]
    if let account = receipt.handoffInputs?["account"], !account.isEmpty {
      prefill["account"] = .string(account)
    }
    if let sessionId = receipt.handoffInputs?["session_id"], !sessionId.isEmpty {
      prefill["session_id"] = .string(sessionId)
    }

    return WorkflowFollowUpHandoff(
      sourceWorkflowId: sourceId,
      targetWorkflowId: targetId,
      postId: receipt.externalId,
      postUrl: postUrl,
      recordedAt: receipt.recordedAt,
      dueAt: dueAt,
      prefillValues: prefill
    )
  }

  static func resolve(
    forTargetWorkflowId targetWorkflowId: String,
    defaults: UserDefaults = .standard
  ) -> WorkflowFollowUpHandoff? {
    let target = targetWorkflowId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    switch target {
    case "x.observe-post-metrics":
      guard let receipt = WorkflowRunReceiptStore.loadLatest(
        workflowId: "x.publish-post", defaults: defaults
      ) else { return nil }
      return from(receipt: receipt)
    case "x.reply-to-comment":
      if let observed = WorkflowRunReceiptStore.loadLatest(
        workflowId: "x.observe-post-metrics", defaults: defaults
      ), let handoff = from(receipt: observed) {
        return handoff
      }
      if let published = WorkflowRunReceiptStore.loadLatest(
        workflowId: "x.publish-post", defaults: defaults
      ), let handoff = from(receipt: published) {
        return WorkflowFollowUpHandoff(
          sourceWorkflowId: handoff.sourceWorkflowId,
          targetWorkflowId: "x.reply-to-comment",
          postId: handoff.postId,
          postUrl: handoff.postUrl,
          recordedAt: handoff.recordedAt,
          dueAt: nil,
          prefillValues: handoff.prefillValues
        )
      }
      return nil
    default:
      return nil
    }
  }
}

/// Codable representation of a saved input value in `WorkflowInputPresetStore`.
enum WorkflowInputPresetValue: Equatable, Codable, Sendable {
  case string(String)
  case number(Double)
  case bool(Bool)
  case json(String)

  init(from configValue: WorkflowConfigValue) {
    switch configValue {
    case .string(let s): self = .string(s)
    case .number(let n): self = .number(n)
    case .bool(let b): self = .bool(b)
    case .json(let j): self = .json(j)
    }
  }

  var toConfigValue: WorkflowConfigValue {
    switch self {
    case .string(let s): return .string(s)
    case .number(let n): return .number(n)
    case .bool(let b): return .bool(b)
    case .json(let j): return .json(j)
    }
  }
}

struct WorkflowInputPreset: Identifiable, Equatable, Codable, Sendable {
  let id: String
  var name: String
  var values: [String: WorkflowInputPresetValue]
  var updatedAt: Date
}

/// Persists per-workflow named and last-used input presets in `UserDefaults`.
/// Gracefully handles decode/encode failures without throwing or mutating unrelated workflows.
enum WorkflowInputPresetStore {
  private static let lastUsedKeyPrefix = "forge.workflow.inputs.lastUsed.v1."
  private static let presetsKeyPrefix = "forge.workflow.inputs.presets.v1."
  private static let maxNamedPresetsPerWorkflow = 12

  static func storageKey(prefix: String, workflowId: String) -> String {
    prefix + workflowId.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  @discardableResult
  static func saveLastUsed(
    workflowId: String,
    values: [String: WorkflowConfigValue],
    defaults: UserDefaults = .standard
  ) -> Bool {
    let trimmed = workflowId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return false }
    let encodedMap = values.mapValues { WorkflowInputPresetValue(from: $0) }
    guard let data = try? JSONEncoder().encode(encodedMap) else { return false }
    defaults.set(data, forKey: storageKey(prefix: lastUsedKeyPrefix, workflowId: trimmed))
    return true
  }

  static func loadLastUsed(
    workflowId: String,
    defaults: UserDefaults = .standard
  ) -> [String: WorkflowConfigValue] {
    let trimmed = workflowId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty,
      let data = defaults.data(forKey: storageKey(prefix: lastUsedKeyPrefix, workflowId: trimmed)),
      let decoded = try? JSONDecoder().decode([String: WorkflowInputPresetValue].self, from: data)
    else {
      return [:]
    }
    return decoded.mapValues(\.toConfigValue)
  }

  static func loadPresets(
    workflowId: String,
    defaults: UserDefaults = .standard
  ) -> [WorkflowInputPreset] {
    let trimmed = workflowId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty,
      let data = defaults.data(forKey: storageKey(prefix: presetsKeyPrefix, workflowId: trimmed)),
      let decoded = try? JSONDecoder().decode([WorkflowInputPreset].self, from: data)
    else {
      return []
    }
    return decoded.sorted { $0.updatedAt > $1.updatedAt }
  }

  @discardableResult
  static func savePreset(
    workflowId: String,
    name: String,
    values: [String: WorkflowConfigValue],
    defaults: UserDefaults = .standard,
    now: Date = Date()
  ) -> [WorkflowInputPreset] {
    let trimmedId = workflowId.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedId.isEmpty, !cleanName.isEmpty else {
      return loadPresets(workflowId: workflowId, defaults: defaults)
    }
    var existing = loadPresets(workflowId: trimmedId, defaults: defaults)
    let encodedMap = values.mapValues { WorkflowInputPresetValue(from: $0) }
    if let idx = existing.firstIndex(where: {
      $0.name.caseInsensitiveCompare(cleanName) == .orderedSame
    }) {
      existing[idx].name = cleanName
      existing[idx].values = encodedMap
      existing[idx].updatedAt = now
    } else {
      existing.insert(
        WorkflowInputPreset(
          id: "preset-\(UUID().uuidString.lowercased())",
          name: cleanName,
          values: encodedMap,
          updatedAt: now
        ),
        at: 0
      )
    }
    existing.sort { $0.updatedAt > $1.updatedAt }
    if existing.count > maxNamedPresetsPerWorkflow {
      existing = Array(existing.prefix(maxNamedPresetsPerWorkflow))
    }
    if let data = try? JSONEncoder().encode(existing) {
      defaults.set(data, forKey: storageKey(prefix: presetsKeyPrefix, workflowId: trimmedId))
    }
    return existing
  }

  @discardableResult
  static func deletePreset(
    workflowId: String,
    presetId: String,
    defaults: UserDefaults = .standard
  ) -> [WorkflowInputPreset] {
    let trimmedId = workflowId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedId.isEmpty else { return [] }
    var existing = loadPresets(workflowId: trimmedId, defaults: defaults)
    existing.removeAll { $0.id == presetId }
    if let data = try? JSONEncoder().encode(existing) {
      defaults.set(data, forKey: storageKey(prefix: presetsKeyPrefix, workflowId: trimmedId))
    }
    return existing
  }
}

/// Structured draft used to promote a Cognitive Knowledge memory or a verified
/// Runtime Workflow memory into a parameterized, schedulable Workflow Catalog item
/// with bidirectional origin lineage (`originMemoryId` / `originRunId`).
struct WorkflowPromotionDraft: Identifiable, Equatable, Sendable {
  enum SourceKind: String, Equatable, Sendable {
    case knowledgeMemory
    case workflowMemory
  }

  let id: String
  let sourceKind: SourceKind
  var workflowId: String
  var title: String
  var description: String
  var scheduleCadence: String
  var parameterSummary: String
  let originMemoryId: String?
  let originRunId: String?
  let originBotId: String?
  let concepts: [String]
  let allowedPaths: [String]

  static func slugify(_ raw: String, fallback: String = "custom.workflow") -> String {
    let lowered = raw.lowercased()
    var scalars: [UnicodeScalar] = []
    var lastWasSeparator = false
    for scalar in lowered.unicodeScalars {
      if CharacterSet.alphanumerics.contains(scalar) && scalar.isASCII {
        scalars.append(scalar)
        lastWasSeparator = false
      } else if scalar == "." || scalar == "-" || scalar == "_" {
        if !scalars.isEmpty && !lastWasSeparator {
          scalars.append(scalar == "_" ? "-" : scalar)
          lastWasSeparator = true
        }
      } else if !scalars.isEmpty && !lastWasSeparator {
        scalars.append("-")
        lastWasSeparator = true
      }
    }
    while scalars.last == "-" || scalars.last == "." {
      scalars.removeLast()
    }
    let slug = String(String.UnicodeScalarView(scalars)).prefix(48)
    let cleaned = String(slug).trimmingCharacters(in: CharacterSet(charactersIn: "-."))
    if cleaned.count >= 3 {
      return cleaned.contains(".") ? cleaned : "memory.\(cleaned)"
    }
    return fallback
  }

  static func fromKnowledgeMemory(_ memory: KnowledgeMemoryDetail) -> WorkflowPromotionDraft {
    let trimmedText = memory.canonicalText.trimmingCharacters(in: .whitespacesAndNewlines)
    let firstLine =
      trimmedText
      .components(separatedBy: .newlines)
      .first?
      .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let cleanTitle: String = {
      let cleaned = firstLine
        .replacingOccurrences(of: #"^#{1,6}\s*"#, with: "", options: .regularExpression)
        .replacingOccurrences(of: "**", with: "")
        .trimmingCharacters(in: .whitespacesAndNewlines)
      if cleaned.count > 64 {
        return String(cleaned.prefix(64)) + "…"
      }
      return cleaned.isEmpty ? memory.id : cleaned
    }()
    let slugSeed = memory.concepts.first ?? cleanTitle
    let shortSuffix = String(memory.id.suffix(6)).lowercased().filter { $0.isLetter || $0.isNumber }
    let fallbackId = "memory.workflow-\(shortSuffix.isEmpty ? "draft" : shortSuffix)"
    let wfId = slugify(slugSeed, fallback: fallbackId)
    let params =
      memory.concepts.isEmpty
      ? ""
      : memory.concepts.prefix(4).joined(separator: ", ")
    return WorkflowPromotionDraft(
      id: "promote-knowledge-\(memory.id)",
      sourceKind: .knowledgeMemory,
      workflowId: wfId,
      title: cleanTitle,
      description: trimmedText,
      scheduleCadence: "",
      parameterSummary: params,
      originMemoryId: memory.id,
      originRunId: nil,
      originBotId: nil,
      concepts: memory.concepts,
      allowedPaths: []
    )
  }

  static func fromWorkflowMemory(_ item: RuntimeBotWorkflowMemoryItem) -> WorkflowPromotionDraft {
    let mem = item.memory
    let baseTitle = mem.displayTitle
    let wfId: String = {
      if let existing = mem.workflowId?.trimmingCharacters(in: .whitespacesAndNewlines),
        !existing.isEmpty
      {
        return existing
      }
      let seed = mem.stage.map { "\(mem.botId).\($0)" } ?? mem.botId
      return slugify(seed, fallback: "memory.\(mem.memoryId)")
    }()
    let summary = mem.displaySummary ?? mem.checkpointSummaries.joined(separator: "\n")
    let paramHints = (mem.focusScopes + mem.allowedPaths).prefix(4).joined(separator: ", ")
    return WorkflowPromotionDraft(
      id: "promote-wfmem-\(mem.memoryId)",
      sourceKind: .workflowMemory,
      workflowId: wfId,
      title: baseTitle,
      description: summary,
      scheduleCadence: "",
      parameterSummary: paramHints,
      originMemoryId: mem.memoryId,
      originRunId: mem.lastRunId.isEmpty ? nil : mem.lastRunId,
      originBotId: mem.botId,
      concepts: mem.triggerKeywords,
      allowedPaths: mem.allowedPaths
    )
  }

  struct ScheduleSpec: Equatable, Sendable {
    let triggerType: String
    let everyMinutes: Int?
    let cronExpression: String?
  }

  /// Maps UI schedule preset values (`""`, `"hourly"`, `"daily 09:00"`,
  /// `"weekly mon 09:00"`) into structured `create_project_schedule` trigger specs.
  func resolvedScheduleSpec() -> ScheduleSpec? {
    switch scheduleCadence.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
    case "hourly":
      return ScheduleSpec(triggerType: "interval", everyMinutes: 60, cronExpression: nil)
    case "daily 09:00", "daily":
      return ScheduleSpec(triggerType: "cron", everyMinutes: nil, cronExpression: "0 9 * * *")
    case "weekly mon 09:00", "weekly":
      return ScheduleSpec(triggerType: "cron", everyMinutes: nil, cronExpression: "0 9 * * 1")
    default:
      return nil
    }
  }

  /// Parses `parameterSummary` (comma, semicolon, or whitespace separated names)
  /// into valid `WorkflowInputContract` entries.
  func parseInputContract() -> [String: [String: Any]] {
    let separators = CharacterSet(charactersIn: ",;\n\t ")
    let rawTokens = parameterSummary
      .components(separatedBy: separators)
      .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { !$0.isEmpty }
    var seen = Set<String>()
    var contract: [String: [String: Any]] = [:]
    for raw in rawTokens {
      let cleaned = Self.sanitizeWorkflowKey(raw, maxLength: 64)
      guard !cleaned.isEmpty, seen.insert(cleaned).inserted else { continue }
      contract[cleaned] = [
        "type": "string",
        "required": false,
        "title": raw,
      ]
      if contract.count >= 32 { break }
    }
    return contract
  }

  /// Produces manifest tags matching `/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/`
  /// while carrying sanitized `origin-memory.*` / `origin-run.*` lineage tags.
  func buildLineageTags() -> [String] {
    var tags = Set<String>()
    func addTag(_ prefix: String, _ raw: String?) {
      guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return }
      let maxSuffix = max(1, 63 - prefix.count - 1)
      let suffix = Self.sanitizeWorkflowKey(raw, maxLength: maxSuffix)
      guard !suffix.isEmpty else { return }
      tags.insert("\(prefix).\(suffix)")
    }
    addTag("origin-memory", originMemoryId)
    addTag("origin-run", originRunId)
    addTag("origin-bot", originBotId)
    tags.insert("promoted-from-memory")
    return Array(tags.prefix(32)).sorted()
  }

  /// Preserves exact un-truncated lineage identifiers inside `asset.resources`.
  func buildLineageResources() -> [String: String] {
    var resources: [String: String] = [:]
    if let originMemoryId, !originMemoryId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      resources["origin.memoryId"] = originMemoryId.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    if let originRunId, !originRunId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      resources["origin.runId"] = originRunId.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    if let originBotId, !originBotId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      resources["origin.botId"] = originBotId.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    return resources
  }

  func buildBotPromotionPrompt() -> String {
    var lines: [String] = []
    lines.append(
      L10n.t(
        "workflow.promotion.botPromptHeader",
        title.trimmingCharacters(in: .whitespacesAndNewlines),
        workflowId.trimmingCharacters(in: .whitespacesAndNewlines)
      )
    )
    if let originMemoryId, !originMemoryId.isEmpty {
      lines.append("- origin.memoryId: `\(originMemoryId)` (tag: `origin-memory:\(originMemoryId)`)")
    }
    if let originRunId, !originRunId.isEmpty {
      lines.append("- origin.runId: `\(originRunId)` (tag: `origin-run:\(originRunId)`)")
    }
    if let originBotId, !originBotId.isEmpty {
      lines.append("- botId: `\(originBotId)`")
    }
    let cleanParams = parameterSummary.trimmingCharacters(in: .whitespacesAndNewlines)
    if !cleanParams.isEmpty {
      lines.append("- inputContract / parameters: \(cleanParams)")
    }
    let cleanCadence = scheduleCadence.trimmingCharacters(in: .whitespacesAndNewlines)
    if !cleanCadence.isEmpty {
      lines.append("- schedule: \(cleanCadence)")
    }
    if !allowedPaths.isEmpty {
      lines.append("- allowedPaths: \(allowedPaths.joined(separator: ", "))")
    }
    if !concepts.isEmpty {
      lines.append("- concepts: \(concepts.prefix(8).joined(separator: ", "))")
    }
    let cleanDesc = description.trimmingCharacters(in: .whitespacesAndNewlines)
    if !cleanDesc.isEmpty {
      lines.append("")
      lines.append(cleanDesc)
    }
    return lines.joined(separator: "\n")
  }

  static func parseOriginLineage(
    entry: [String: Any],
    descriptor: [String: Any],
    packageMeta: [String: Any],
    tags: [String]
  ) -> (memoryId: String?, runId: String?) {
    let candidateDicts: [[String: Any]] = [
      descriptor["origin"] as? [String: Any],
      descriptor["metadata"] as? [String: Any],
      packageMeta["origin"] as? [String: Any],
      packageMeta["metadata"] as? [String: Any],
      entry["origin"] as? [String: Any],
      descriptor,
      entry,
    ].compactMap { $0 }

    func firstString(_ keys: [String]) -> String? {
      for dict in candidateDicts {
        for key in keys {
          if let val = dict[key] as? String {
            let trimmed = val.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { return trimmed }
          }
        }
      }
      return nil
    }

    var memoryId = firstString(["originMemoryId", "memoryId", "sourceMemoryId"])
    var runId = firstString(["originRunId", "runId", "sourceRunId"])

    if memoryId == nil {
      for tag in tags {
        let trimmed = tag.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.hasPrefix("origin-memory:") {
          let val = String(trimmed.dropFirst("origin-memory:".count))
            .trimmingCharacters(in: .whitespacesAndNewlines)
          if !val.isEmpty {
            memoryId = val
            break
          }
        }
      }
    }
    if runId == nil {
      for tag in tags {
        let trimmed = tag.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.hasPrefix("origin-run:") {
          let val = String(trimmed.dropFirst("origin-run:".count))
            .trimmingCharacters(in: .whitespacesAndNewlines)
          if !val.isEmpty {
            runId = val
            break
          }
        }
      }
    }
    return (memoryId, runId)
  }
}

