import Foundation

/// Canonical Activity item projected from Requirement + Autopilot execution state (#743 / #649).
/// Explicitly separates active Requirements (`requirementActive`) from actively executing work
/// (`actuallyRunning`), and never invents synthetic percentage progress.
struct DetaillessActivityItem: Identifiable, Equatable, Sendable {
  let id: String
  let taskRef: String
  let requirementId: String
  let title: String
  let projectId: String?
  let projectName: String?
  let repositoryId: String?
  let priority: String?
  let assignee: String?
  let reconcileRequired: Bool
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
  let origin: String?
  let triageStage: String?
  let journeyTag: String?
  let verificationState: String?
  let deferredUntil: String?
  let deferReason: String?

  init(
    id: String,
    taskRef: String,
    requirementId: String,
    title: String,
    projectId: String? = nil,
    projectName: String?,
    repositoryId: String? = nil,
    priority: String? = nil,
    assignee: String? = nil,
    reconcileRequired: Bool = false,
    status: ForgeTaskStatus,
    requirementActive: Bool,
    actuallyRunning: Bool,
    stageSummary: String,
    blocker: String?,
    updatedAt: String?,
    currentPlanId: String?,
    runId: String?,
    model: String?,
    turns: Int,
    evidenceCount: Int,
    origin: String? = nil,
    triageStage: String? = nil,
    journeyTag: String? = nil,
    verificationState: String? = nil,
    deferredUntil: String? = nil,
    deferReason: String? = nil
  ) {
    self.id = id
    self.taskRef = taskRef
    self.requirementId = requirementId
    self.title = title
    self.projectId = projectId
    self.projectName = projectName
    self.repositoryId = repositoryId
    self.priority = priority
    self.assignee = assignee
    self.reconcileRequired = reconcileRequired
    self.status = status
    self.requirementActive = requirementActive
    self.actuallyRunning = actuallyRunning
    self.stageSummary = stageSummary
    self.blocker = blocker
    self.updatedAt = updatedAt
    self.currentPlanId = currentPlanId
    self.runId = runId
    self.model = model
    self.turns = turns
    self.evidenceCount = evidenceCount
    self.origin = origin
    self.triageStage = triageStage
    self.journeyTag = journeyTag
    self.verificationState = verificationState
    self.deferredUntil = deferredUntil
    self.deferReason = deferReason
  }

  var isStandalone: Bool {
    let trimmed = projectId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return trimmed.isEmpty
  }

  var dimensions: TaskSemanticDimensions {
    TaskSemanticDimensions.derive(
      status: status,
      hasEvidence: evidenceCount > 0,
      hasUnfinishedCriteria: false,
      stopReason: blocker
    )
  }
}

enum DetaillessInboxCategory: String, CaseIterable, Equatable, Sendable {
  case delivery
  case decision
  case failure

  var label: String {
    switch self {
    case .delivery: return L10n.t("projection.status.delivered")
    case .decision: return L10n.t("projection.status.awaitingYourDecision")
    case .failure: return L10n.t("projection.status.executionFailed")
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
    return !["done", "completed", "delivered", "closed", "cancelled", "canceled", "archived"]
      .contains(raw)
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
    projectName: String?,
    projectNames: [String: String]? = nil,
    repositoryNames: [String: String] = [:],
    standaloneBotRuns: [RuntimeBotRunSummary] = [],
    botNames: [String: String] = [:]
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
      } else if let summary = record.progressSummary?.trimmingCharacters(
        in: .whitespacesAndNewlines), !summary.isEmpty
      {
        stageSummary = summary
      } else {
        switch derived.status {
        case .queued: stageSummary = L10n.t("projection.status.waitingForDispatch")
        case .running: stageSummary = L10n.t("projection.status.executing")
        case .paused: stageSummary = L10n.t("designSystem.status.paused")
        case .waitingDecision: stageSummary = L10n.t("projection.status.needsConfirmation")
        case .blocked:
          stageSummary = autopilot?.stopReason ?? L10n.t("projection.status.blockingDependencies")
        case .failed:
          stageSummary = autopilot?.stopReason ?? L10n.t("projection.status.executionFailedHint")
        case .delivered: stageSummary = ""
        case .cancelled: stageSummary = ""
        case .unknown: stageSummary = L10n.t("projection.status.liveStateUnverified")
        case .idleRequirement: stageSummary = ""
        }
      }
      let blocker: String? =
        (derived.status == .waitingDecision || derived.status == .blocked
          || derived.status == .failed)
        ? autopilot?.stopReason
        : nil

      let resolvedProjectName: String?
      if let projectNames {
        if let pid = record.projectId?.trimmingCharacters(in: .whitespacesAndNewlines),
          !pid.isEmpty
        {
          resolvedProjectName = TaskProjectNameSanitizer.displayName(
            rawProjectId: pid,
            semanticProjectNames: projectNames,
            repositoryNames: repositoryNames
          )
        } else if let repoId = record.repositoryId?.trimmingCharacters(in: .whitespacesAndNewlines),
          !repoId.isEmpty
        {
          let repoDisplay = repositoryNames[repoId]?.trimmingCharacters(in: .whitespacesAndNewlines)
          if let repoDisplay, !repoDisplay.isEmpty,
            !TaskProjectNameSanitizer.looksLikeInternalId(repoDisplay)
          {
            resolvedProjectName = repoDisplay
          } else {
            resolvedProjectName = L10n.t("projection.status.projectOwnershipPending")
          }
        } else {
          resolvedProjectName = nil
        }
      } else {
        resolvedProjectName = projectName
      }

      return DetaillessActivityItem(
        id: record.recordId,
        taskRef: "req:\(record.recordId)",
        requirementId: record.recordId,
        title: record.title,
        projectId: record.projectId,
        projectName: resolvedProjectName,
        repositoryId: record.repositoryId,
        priority: record.priority,
        assignee: record.assignee,
        reconcileRequired: record.reconcileRequired,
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
        evidenceCount: autopilot?.evidenceRefs.count ?? 0,
        origin: record.origin,
        triageStage: record.triageStage,
        journeyTag: record.journeyTag,
        verificationState: record.verificationState,
        deferredUntil: record.deferredUntil,
        deferReason: record.deferReason
      )
    }

    var combinedItems = items
    if !standaloneBotRuns.isEmpty {
      var seenRunIds = Set(
        items.compactMap { item -> String? in
          let trimmed = item.runId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
          return trimmed.isEmpty ? nil : trimmed
        })
      let existingRequirementIds = Set(
        items.compactMap { item -> String? in
          let trimmed = item.requirementId.trimmingCharacters(in: .whitespacesAndNewlines)
          return trimmed.isEmpty ? nil : trimmed
        })
      for run in standaloneBotRuns {
        let runId = run.runId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !runId.isEmpty, !seenRunIds.contains(runId) else { continue }
        if let reqId = run.activeRequirementId?.trimmingCharacters(in: .whitespacesAndNewlines),
          !reqId.isEmpty, existingRequirementIds.contains(reqId)
        {
          continue
        }
        seenRunIds.insert(runId)
        let resolvedProjectName: String?
        if let repoId = run.repoId?.trimmingCharacters(in: .whitespacesAndNewlines),
          !repoId.isEmpty,
          let repoDisplay = repositoryNames[repoId]?.trimmingCharacters(
            in: .whitespacesAndNewlines),
          !repoDisplay.isEmpty, !TaskProjectNameSanitizer.looksLikeInternalId(repoDisplay)
        {
          resolvedProjectName = repoDisplay
        } else {
          resolvedProjectName = nil
        }
        let botTitle: String
        if let customName = botNames[run.botId]?.trimmingCharacters(in: .whitespacesAndNewlines),
          !customName.isEmpty
        {
          botTitle = customName
        } else {
          botTitle = run.botId
        }
        let stageSummary: String
        if let summary = run.summary?.trimmingCharacters(in: .whitespacesAndNewlines),
          !summary.isEmpty
        {
          stageSummary = summary
        } else if let phase = run.activePhaseId?.trimmingCharacters(in: .whitespacesAndNewlines),
          !phase.isEmpty
        {
          stageSummary = phase
        } else {
          stageSummary = run.isActive ? L10n.t("projection.status.executing") : ""
        }
        combinedItems.append(
          DetaillessActivityItem(
            id: "botrun:\(runId)",
            taskRef: "bot:\(run.botId)",
            requirementId: run.activeRequirementId ?? "",
            title: botTitle,
            projectId: nil,
            projectName: resolvedProjectName,
            status: run.isActive ? .running : .delivered,
            requirementActive: false,
            actuallyRunning: run.isActive,
            stageSummary: stageSummary,
            blocker: nil,
            updatedAt: run.updatedAt,
            currentPlanId: nil,
            runId: runId,
            model: nil,
            turns: run.totalTurns,
            evidenceCount: 0
          )
        )
      }
    }

    return combinedItems.sorted { lhs, rhs in
      let lp = priorityRank[lhs.status] ?? 99
      let rp = priorityRank[rhs.status] ?? 99
      if lp != rp { return lp < rp }
      if lhs.updatedAt != rhs.updatedAt { return (lhs.updatedAt ?? "") > (rhs.updatedAt ?? "") }
      return lhs.id < rhs.id
    }
  }
}

enum DetaillessInboxProjectionEngine {
  static func category(for request: UserRequestDetail) -> DetaillessInboxCategory {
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
    return .decision
  }

  /// Deduplicate repeated observations of the same canonical request only.
  /// Similar titles, actions or repository scopes never authorize a shared decision.
  static func build(
    from requests: [UserRequestDetail],
    includeResolved: Bool = false
  ) -> [DetaillessInboxDedupeItem] {
    var order: [String] = []
    var latest: [String: UserRequestDetail] = [:]
    for request in requests {
      if let previous = latest[request.requestId] {
        if (request.updatedAt ?? "") >= (previous.updatedAt ?? "") {
          latest[request.requestId] = request
        }
      } else {
        order.append(request.requestId)
        latest[request.requestId] = request
      }
    }
    return order.compactMap { id in
      guard let request = latest[id], includeResolved || request.status == "pending" else {
        return nil
      }
      return DetaillessInboxDedupeItem(
        id: id,
        dedupeKey: id,
        category: category(for: request),
        primaryRequest: request,
        allRequestIds: [id],
        occurrenceCount: 1
      )
    }
  }
}
