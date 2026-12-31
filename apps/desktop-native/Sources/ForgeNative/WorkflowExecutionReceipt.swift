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
    let data = dict["data"] as? [String: Any]
    let workflow = (dict["workflow"] as? [String: Any]) ?? (data?["workflow"] as? [String: Any])
    let workflowBinding = workflow?["binding"] as? [String: Any]
    let workflowPublicationReceipt = workflow?["publicationReceipt"] as? [String: Any]
    let run = (dict["run"] as? [String: Any]) ?? (data?["run"] as? [String: Any])
    let runReceipt = run?["receipt"] as? [String: Any]
    let topReceipt = (dict["receipt"] as? [String: Any]) ?? (data?["receipt"] as? [String: Any])
    let sources: [[String: Any]] = [
      workflowPublicationReceipt, runReceipt, topReceipt, workflow, run, data, dict,
    ].compactMap { $0 }

    let rawStatus =
      (workflow?["status"] as? String)
      ?? (run?["status"] as? String)
      ?? (data?["status"] as? String)
      ?? (dict["status"] as? String)
      ?? "completed"
    let status = rawStatus.trimmingCharacters(in: .whitespacesAndNewlines)
    let normalizedStatus = status.lowercased()
    let rawRunId =
      (workflowBinding?["runId"] as? String)
      ?? (workflow?["runId"] as? String)
      ?? (run?["runId"] as? String)
      ?? (run?["id"] as? String)
      ?? (data?["runId"] as? String)
      ?? (dict["runId"] as? String)
      ?? ""
    let trimmedRunId = rawRunId.trimmingCharacters(in: .whitespacesAndNewlines)
    let explicitOk = dict["ok"] as? Bool
    let reconcileStepId = (workflow?["reconcileStepId"] as? String)?
      .trimmingCharacters(in: .whitespacesAndNewlines)
    let explicitReconcile =
      (workflow?["reconcileRequired"] as? Bool ?? false)
      || (workflow?["outcomeUnknown"] as? Bool ?? false)
      || (run?["reconcileRequired"] as? Bool ?? false)
      || (dict["reconcileRequired"] as? Bool ?? false)
      || (run?["outcomeUnknown"] as? Bool ?? false)
      || (dict["outcomeUnknown"] as? Bool ?? false)
      || (reconcileStepId?.isEmpty == false && reconcileStatuses.contains(normalizedStatus))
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

  /// Records the outcome of a manual or automated reconciliation while preserving
  /// previously persisted receipt metadata (`externalId`, `externalUrl`, `inputsSummary`,
  /// `handoffInputs`) whenever the settlement payload omits them.
  @discardableResult
  static func recordReconciled(
    workflowId: String,
    outcome: WorkflowExecutionOutcome,
    existing: WorkflowRunReceipt?,
    inputsSummary: String? = nil,
    handoffInputs: [String: String]? = nil,
    defaults: UserDefaults = .standard,
    now: Date = Date()
  ) -> WorkflowRunReceipt? {
    let mergedOutcome = WorkflowExecutionOutcome(
      ok: outcome.ok,
      summary: outcome.summary,
      runId: outcome.runId ?? existing?.runId,
      status: outcome.status ?? existing?.status,
      requiresReconciliation: outcome.requiresReconciliation,
      externalId: outcome.externalId ?? existing?.externalId,
      externalUrl: outcome.externalUrl ?? existing?.externalUrl
    )
    let trimmedInputs = inputsSummary?.trimmingCharacters(in: .whitespacesAndNewlines)
    let mergedInputs = (trimmedInputs?.isEmpty == false) ? trimmedInputs : existing?.inputsSummary
    let mergedHandoff = Self.mergeHandoffInputs(existing: existing?.handoffInputs, incoming: handoffInputs)
    return record(
      workflowId: workflowId,
      outcome: mergedOutcome,
      inputsSummary: mergedInputs,
      handoffInputs: mergedHandoff,
      defaults: defaults,
      now: now
    )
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

  /// Merges non-empty incoming handoff inputs over previously persisted values so
  /// partial reconcile settlement payloads never drop `account` / `session_id`.
  static func mergeHandoffInputs(
    existing: [String: String]?,
    incoming: [String: String]?
  ) -> [String: String]? {
    let base = WorkflowFollowUpHandoff.sanitizeHandoffInputs(existing) ?? [:]
    let next = WorkflowFollowUpHandoff.sanitizeHandoffInputs(incoming) ?? [:]
    let merged = base.merging(next) { _, new in new }
    return merged.isEmpty ? nil : merged
  }
}

/// Deterministic handoff descriptor linking verified release-growth receipts to their
/// downstream follow-up workflow (`x.publish-post` -> `x.observe-post-metrics` after 12h,
/// and `x.observe-post-metrics` -> `x.reply-to-comment`).
/// Catalog-level summary of an inbound release-growth follow-up handoff so users
/// can see due/countdown/ready status before opening `WorkflowRunSheet`.
struct WorkflowFollowUpBadgeState: Equatable, Sendable {
  let isDue: Bool
  let isCountdown: Bool
  let label: String
  let handoff: WorkflowFollowUpHandoff
}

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

  /// Returns a follow-up handoff only when the downstream workflow has not already
  /// recorded a verified, non-pending receipt for the same post at or after `receipt.recordedAt`.
  static func activeFrom(
    receipt: WorkflowRunReceipt,
    defaults: UserDefaults = .standard
  ) -> WorkflowFollowUpHandoff? {
    guard let handoff = from(receipt: receipt) else { return nil }
    if hasCompletedDownstreamReceipt(for: handoff, defaults: defaults) {
      return nil
    }
    return handoff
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

  static func resolveCatalogStates(
    for workflowIds: [String],
    defaults: UserDefaults = .standard,
    now: Date = Date()
  ) -> [String: WorkflowFollowUpBadgeState] {
    var result: [String: WorkflowFollowUpBadgeState] = [:]
    for workflowId in workflowIds {
      guard let handoff = resolve(forTargetWorkflowId: workflowId, defaults: defaults) else {
        continue
      }
      if handoff.dueAt != nil {
        if handoff.isDue(now: now) {
          result[workflowId] = WorkflowFollowUpBadgeState(
            isDue: true,
            isCountdown: false,
            label: L10n.t("workflow.runSheet.followUpDueShort"),
            handoff: handoff
          )
        } else {
          result[workflowId] = WorkflowFollowUpBadgeState(
            isDue: false,
            isCountdown: true,
            label: L10n.t("workflow.runSheet.followUpInShort", handoff.remainingDurationLabel(now: now)),
            handoff: handoff
          )
        }
      } else {
        result[workflowId] = WorkflowFollowUpBadgeState(
          isDue: false,
          isCountdown: false,
          label: L10n.t("workflow.catalog.receiptReady"),
          handoff: handoff
        )
      }
    }
    return result
  }

  static func resolve(
    forTargetWorkflowId targetWorkflowId: String,
    defaults: UserDefaults = .standard
  ) -> WorkflowFollowUpHandoff? {
    let target = targetWorkflowId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let candidate: WorkflowFollowUpHandoff?
    switch target {
    case "x.observe-post-metrics":
      guard let receipt = WorkflowRunReceiptStore.loadLatest(
        workflowId: "x.publish-post", defaults: defaults
      ) else { return nil }
      candidate = from(receipt: receipt)
    case "x.reply-to-comment":
      if let observed = WorkflowRunReceiptStore.loadLatest(
        workflowId: "x.observe-post-metrics", defaults: defaults
      ), let handoff = from(receipt: observed) {
        candidate = handoff
      } else if let published = WorkflowRunReceiptStore.loadLatest(
        workflowId: "x.publish-post", defaults: defaults
      ), let handoff = from(receipt: published) {
        candidate = WorkflowFollowUpHandoff(
          sourceWorkflowId: handoff.sourceWorkflowId,
          targetWorkflowId: "x.reply-to-comment",
          postId: handoff.postId,
          postUrl: handoff.postUrl,
          recordedAt: handoff.recordedAt,
          dueAt: nil,
          prefillValues: handoff.prefillValues
        )
      } else {
        candidate = nil
      }
    default:
      candidate = nil
    }
    guard let handoff = candidate else { return nil }
    if hasCompletedDownstreamReceipt(for: handoff, defaults: defaults) {
      return nil
    }
    return handoff
  }

  /// Returns `true` when the target workflow already recorded a verified, non-pending
  /// receipt for the same post at or after the upstream handoff timestamp.
  private static func hasCompletedDownstreamReceipt(
    for handoff: WorkflowFollowUpHandoff,
    defaults: UserDefaults
  ) -> Bool {
    guard let downstream = WorkflowRunReceiptStore.loadLatest(
      workflowId: handoff.targetWorkflowId,
      defaults: defaults
    ),
      downstream.ok,
      !downstream.requiresReconciliation,
      downstream.recordedAt >= handoff.recordedAt
    else {
      return false
    }
    return matchesSamePost(handoff: handoff, downstream: downstream)
  }

  private static func matchesSamePost(
    handoff: WorkflowFollowUpHandoff,
    downstream: WorkflowRunReceipt
  ) -> Bool {
    let upstreamUrl = normalizedPostURL(handoff.postUrl)
    let downstreamUrl = normalizedPostURL(
      downstream.handoffInputs?["post_url"] ?? downstream.externalUrl
    )
    if let upstreamUrl, let downstreamUrl, upstreamUrl == downstreamUrl {
      return true
    }
    if let upstreamId = normalizedPostId(handoff.postId),
      let downstreamId = normalizedPostId(downstream.externalId)
    {
      return upstreamId == downstreamId
    }
    if let upstreamId = normalizedPostId(handoff.postId),
      let downstreamUrl,
      downstreamUrl.hasSuffix("/status/\(upstreamId)")
    {
      return true
    }
    return false
  }

  private static func normalizedPostId(_ raw: String?) -> String? {
    guard let raw else { return nil }
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
  }

  private static func normalizedPostURL(_ raw: String?) -> String? {
    guard let valid = WorkflowExecutionOutcome.validatedHTTPURLString(raw) else { return nil }
    guard var components = URLComponents(string: valid) else { return nil }
    components.scheme = components.scheme?.lowercased()
    components.host = components.host?.lowercased()
    components.query = nil
    components.fragment = nil
    var normalized = components.string ?? valid
    while normalized.hasSuffix("/") {
      normalized.removeLast()
    }
    return normalized
  }
}

