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
  let occurrenceCount: Int
}

enum DetaillessActivityProjectionEngine {
  private static let priorityRank: [ForgeTaskStatus: Int] = [
    .running: 0,
    .waitingDecision: 1,
    .failed: 2,
    .blocked: 3,
    .idleRequirement: 4,
    .delivered: 5,
  ]

  static func isRequirementOpen(state: String, taskStatus: String?) -> Bool {
    let raw = (taskStatus ?? state).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return !["done", "completed", "closed", "cancelled", "archived"].contains(raw)
  }

  static func deriveStatus(
    record: ForgeRecord,
    autopilot: AutopilotStatusDetail?
  ) -> (requirementActive: Bool, actuallyRunning: Bool, status: ForgeTaskStatus) {
    let requirementActive = isRequirementOpen(state: record.state, taskStatus: record.taskStatus)
    let runStatus =
      autopilot?.runStatus?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
    let actuallyRunning =
      (autopilot?.runtimeActive == true)
      || ["running", "active", "executing"].contains(runStatus)

    if actuallyRunning {
      return (requirementActive, true, .running)
    }
    if autopilot?.requiresReapproval == true || runStatus == "paused"
      || runStatus == "waiting_approval"
    {
      return (requirementActive, false, .waitingDecision)
    }
    if runStatus == "failed" || runStatus == "error" {
      return (requirementActive, false, .failed)
    }
    let normalizedState = (record.taskStatus ?? record.state).trimmingCharacters(
      in: .whitespacesAndNewlines
    ).lowercased()
    if normalizedState == "blocked" {
      return (requirementActive, false, .blocked)
    }
    if !requirementActive || runStatus == "completed" {
      return (requirementActive, false, .delivered)
    }
    return (true, false, .idleRequirement)
  }

  static func build(
    records: [ForgeRecord],
    autopilotStatuses: [String: AutopilotStatusDetail],
    projectName: String?
  ) -> [DetaillessActivityItem] {
    let requirements = records.filter { $0.kind == .requirement }
    let items: [DetaillessActivityItem] = requirements.map { record in
      let autopilot = autopilotStatuses[record.recordId]
      let derived = deriveStatus(record: record, autopilot: autopilot)
      let stageSummary: String
      if let last = autopilot?.lastSummary?.trimmingCharacters(in: .whitespacesAndNewlines),
        !last.isEmpty
      {
        stageSummary = last
      } else {
        switch derived.status {
        case .running: stageSummary = "正在执行已授权任务"
        case .waitingDecision: stageSummary = "等待人工确认或重新授权"
        case .blocked: stageSummary = "存在阻塞依赖或前置条件未满足"
        case .failed: stageSummary = autopilot?.stopReason ?? "执行失败，需排查或重试"
        case .delivered: stageSummary = "结果已交付"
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
        projectName: projectName,
        status: derived.status,
        requirementActive: derived.requirementActive,
        actuallyRunning: derived.actuallyRunning,
        stageSummary: stageSummary,
        blocker: blocker,
        updatedAt: autopilot?.updatedAt,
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
    let kind = request.kind.lowercased()
    let action = request.actionRequired.lowercased()
    if kind.contains("fail") || kind.contains("error") || action.contains("recover") {
      return .failure
    }
    if kind.contains("deliver") || kind.contains("result") || action.contains("review_delivery") {
      return .delivery
    }
    return .decision
  }

  /// Deduplicate UserRequests by canonical key so repeated signals collapse
  /// into a single Inbox row with an accurate occurrence count (#649 item 4).
  /// By default (`includeResolved == false`), only `pending` requests are returned;
  /// pass `includeResolved: true` for the Inbox "全部" audit view.
  static func build(
    from requests: [UserRequestDetail],
    includeResolved: Bool = false
  ) -> [DetaillessInboxDedupeItem] {
    let scoped = includeResolved ? requests : requests.filter { $0.status == "pending" }
    var order: [String] = []
    var grouped:
      [String: (primary: UserRequestDetail, count: Int, category: DetaillessInboxCategory)] = [:]

    for request in scoped {
      let normalizedTitle = request.title.trimmingCharacters(in: .whitespacesAndNewlines)
        .lowercased()
      let statusBucket = includeResolved ? ":\(request.status.lowercased())" : ""
      let key =
        "\(request.actionRequired.lowercased()):\(request.targetRepoId ?? "global"):\(normalizedTitle)\(statusBucket)"
      if var existing = grouped[key] {
        existing.count += 1
        if (request.updatedAt ?? "") >= (existing.primary.updatedAt ?? "") {
          existing.primary = request
        }
        grouped[key] = existing
      } else {
        order.append(key)
        grouped[key] = (primary: request, count: 1, category: category(for: request))
      }
    }

    return order.compactMap { key in
      guard let entry = grouped[key] else { return nil }
      return DetaillessInboxDedupeItem(
        id: entry.primary.requestId,
        dedupeKey: key,
        category: entry.category,
        primaryRequest: entry.primary,
        occurrenceCount: entry.count
      )
    }
  }
}
