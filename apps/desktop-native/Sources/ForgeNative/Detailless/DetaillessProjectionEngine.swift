import Foundation

/// Canonical Activity item projected from Requirement + Autopilot execution state (#743 / #649).
/// Explicitly separates active Requirements (`requirementActive`) from actively executing work
/// (`actuallyRunning`), and never invents synthetic percentage progress.
struct DetaillessActivityItem: Identifiable, Equatable, Sendable {
  let id: String
  let taskRef: String
  let requirementId: String
  let title: String
  let projectName: String?
  let status: ForgeTaskStatus
  let requirementActive: Bool
  let actuallyRunning: Bool
  let stageSummary: String
  let blocker: String?
  let updatedAt: String?
  // On-demand L2-L4 metadata (hidden in default L0/L1 view)
  let currentPlanId: String?
  let runId: String?
  let model: String?
  let turns: Int
  let evidenceCount: Int
}

enum DetaillessInboxCategory: String, CaseIterable, Equatable, Sendable {
  case delivery
  case decision
  case failure

  var label: String {
    switch self {
    case .delivery: return "交付结果"
    case .decision: return "待你决策"
    case .failure: return "执行失败"
    }
  }

  var taskStatus: ForgeTaskStatus {
    switch self {
    case .delivery: return .delivered
    case .decision: return .waitingDecision
    case .failure: return .failed
    }
  }
}

struct DetaillessInboxDedupeItem: Identifiable, Equatable, Sendable {
  let id: String
  let dedupeKey: String
  let category: DetaillessInboxCategory
  let primaryRequest: UserRequestDetail
  let allRequestIds: [String]
  let occurrenceCount: Int
}

enum DetaillessActivityProjectionEngine {
  private static let priorityRank: [ForgeTaskStatus: Int] = [
    .running: 0,
    .waitingDecision: 1,
    .queued: 2,
    .paused: 3,
    .failed: 4,
    .blocked: 5,
    .unknown: 6,
    .idleRequirement: 7,
    .delivered: 8,
    .cancelled: 9,
  ]

  static func isRequirementOpen(state: String, taskStatus: String?) -> Bool {
    let raw = (taskStatus ?? state).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return !["done", "completed", "closed", "cancelled", "canceled", "archived"].contains(raw)
  }

  static func deriveStatus(
    record: ForgeRecord,
    autopilot: AutopilotStatusDetail?
  ) -> (requirementActive: Bool, actuallyRunning: Bool, status: ForgeTaskStatus) {
    let normalizedState = (record.taskStatus ?? record.state).trimmingCharacters(
      in: .whitespacesAndNewlines
    ).lowercased()
    let requirementActive = isRequirementOpen(state: record.state, taskStatus: record.taskStatus)
    let runStatus =
      (autopilot?.runStatus ?? record.observedRunStatus)?.trimmingCharacters(
        in: .whitespacesAndNewlines
      ).lowercased() ?? ""
    // Requirement acceptance belongs to the canonical Requirement, not a Run or its evidence.
    if ["cancelled", "canceled"].contains(normalizedState) {
      return (false, false, .cancelled)
    }
    if ["done", "completed"].contains(normalizedState) {
      return (false, false, .delivered)
    }
    if !requirementActive {
      return (false, false, .unknown)
    }
    if (autopilot?.hasPendingProcessRecovery == true || record.observedRunRecoveryPending)
      && autopilot?.runtimeActive != true
    {
      return (true, false, .unknown)
    }
    if autopilot?.runtimeActive == true {
      return (true, true, .running)
    }
    if autopilot?.requiresReapproval == true || record.observedRunRequiresReapproval
      || runStatus == "waiting_approval"
      || ["waiting_decision", "waiting_for_user"].contains(normalizedState)
    {
      return (true, false, .waitingDecision)
    }
    if runStatus == "paused" || normalizedState == "paused" {
      return (true, false, .paused)
    }
    if runStatus == "queued" || normalizedState == "queued" {
      return (true, false, .queued)
    }
    if runStatus == "failed" || runStatus == "error" || normalizedState == "failed" {
      return (true, false, .failed)
    }
    if runStatus == "blocked" || normalizedState == "blocked" {
      return (true, false, .blocked)
    }
    if ["unknown", "stale"].contains(normalizedState)
      || ["unknown", "stale", "running", "active", "executing"].contains(runStatus)
    {
      return (true, false, .unknown)
    }
    // A stopped or cancelled Run does not end its parent Requirement.
    // A successful Run alone also does not imply a user decision is pending.
    return (true, false, .idleRequirement)
  }

  static func build(
    records: [ForgeRecord],
    autopilotStatuses: [String: AutopilotStatusDetail],
    projectName: String?, projectNames: [String: String]? = nil
  ) -> [DetaillessActivityItem] {
    let requirements = records.filter { $0.kind == .requirement }
    let items: [DetaillessActivityItem] = requirements.map { record in
      let autopilot = autopilotStatuses[record.recordId]
      let derived = deriveStatus(record: record, autopilot: autopilot)
      let stageSummary: String
      if let last = (autopilot?.lastSummary ?? record.progressSummary)?.trimmingCharacters(
        in: .whitespacesAndNewlines),
        !last.isEmpty
      {
        stageSummary = last
      } else {
        switch derived.status {
        case .queued: stageSummary = "已排队，等待调度执行"
        case .running: stageSummary = "正在执行已授权任务"
        case .paused: stageSummary = "已暂停，可随时恢复执行"
        case .waitingDecision: stageSummary = "等待人工确认、验收或重新授权"
        case .blocked: stageSummary = "存在阻塞依赖或前置条件未满足"
        case .failed: stageSummary = autopilot?.stopReason ?? "执行失败，需排查或重试"
        case .delivered: stageSummary = "结果已交付"
        case .cancelled: stageSummary = "已取消（未交付）"
        case .unknown: stageSummary = "状态未知或缺少交付证据"
        case .idleRequirement: stageSummary = "活跃需求（当前未在后台运行）"
        }
      }
      let blocker: String? =
        (derived.status == .blocked || derived.status == .failed)
        ? autopilot?.stopReason
        : nil

      return DetaillessActivityItem(
        id: record.recordId,
        taskRef: "req:\(record.recordId)",
        requirementId: record.recordId,
        title: record.title,
        projectName: projectNames == nil
          ? projectName
          : (record.projectId.map { projectNames?[$0] ?? $0 }
            ?? (record.repositoryId != nil && record.projectAssociation != "unassigned"
              ? "项目归属待核对" : nil)),
        status: derived.status,
        requirementActive: derived.requirementActive,
        actuallyRunning: derived.actuallyRunning,
        stageSummary: stageSummary,
        blocker: blocker,
        updatedAt: autopilot?.updatedAt ?? record.observedUpdatedAt,
        currentPlanId: autopilot?.currentPlanId,
        runId: autopilot?.runId,
        model: autopilot?.model,
        turns: autopilot?.turns ?? 0,
        evidenceCount: autopilot?.evidenceRefs.count ?? 0
      )
    }

    return items.sorted { lhs, rhs in
      let lp = priorityRank[lhs.status] ?? 99
      let rp = priorityRank[rhs.status] ?? 99
      if lp != rp { return lp < rp }
      return (lhs.updatedAt ?? "") > (rhs.updatedAt ?? "")
    }
  }
}

enum DetaillessInboxProjectionEngine {
  static func category(for request: UserRequestDetail) -> DetaillessInboxCategory {
    let kind = request.kind.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let action = request.actionRequired.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    switch action {
    case "recover", "retry_failure", "resolve_failure":
      return .failure
    case "review_delivery", "accept_delivery":
      return .delivery
    case "product_decision", "approve_scope", "authorize_run":
      return .decision
    default:
      break
    }
    if kind.contains("fail") || kind.contains("error") || action.contains("recover") {
      return .failure
    }
    if kind.contains("deliver") || kind.contains("result") || action.contains("review_delivery") {
      return .delivery
    }
    return .decision
  }

  /// Deduplicate repeated UserRequests by canonical scope+action+repo+title while preserving
  /// all underlying requestIds so independent scopes never conflate (#649 C01).
  static func build(
    from requests: [UserRequestDetail],
    includeResolved: Bool = false
  ) -> [DetaillessInboxDedupeItem] {
    let scoped = includeResolved ? requests : requests.filter { $0.status == "pending" }
    var order: [String] = []
    var grouped:
      [String: (
        primary: UserRequestDetail, requestIds: [String], category: DetaillessInboxCategory
      )] = [:]

    for request in scoped {
      let normalizedTitle = request.title.trimmingCharacters(in: .whitespacesAndNewlines)
        .lowercased()
      let scopeKind =
        request.targetScopeKind?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        ?? "global"
      let statusBucket = includeResolved ? ":\(request.status.lowercased())" : ""
      let key =
        "\(request.actionRequired.lowercased()):\(scopeKind):\(request.targetRepoId ?? "global"):\(normalizedTitle)\(statusBucket)"
      if var existing = grouped[key] {
        existing.requestIds.append(request.requestId)
        if (request.updatedAt ?? "") >= (existing.primary.updatedAt ?? "") {
          existing.primary = request
        }
        grouped[key] = existing
      } else {
        order.append(key)
        grouped[key] = (
          primary: request, requestIds: [request.requestId], category: category(for: request)
        )
      }
    }

    return order.compactMap { key in
      guard let entry = grouped[key] else { return nil }
      return DetaillessInboxDedupeItem(
        id: entry.primary.requestId,
        dedupeKey: key,
        category: entry.category,
        primaryRequest: entry.primary,
        allRequestIds: entry.requestIds,
        occurrenceCount: entry.requestIds.count
      )
    }
  }
}
