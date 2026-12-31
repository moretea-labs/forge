import Foundation
import SQLite3

extension LocalControlPlaneStore {
  // MARK: - Direct Paginated Requirement Read

  static func readGlobalRequirements(
    _ arguments: [String: Any],
    dbPath: String? = nil
  ) throws -> [String: Any]? {
    guard let url = resolveDatabaseURL(overridePath: dbPath) else { return nil }
    let db = try openReadOnly(at: url)
    defer { sqlite3_close(db) }

    let limit = max(1, min(arguments["limit"] as? Int ?? 30, 200))
    let offset = max(0, arguments["offset"] as? Int ?? 0)
    let includeArchived = arguments["includeArchived"] as? Bool ?? false
    let archivedOnly = arguments["archivedOnly"] as? Bool ?? false
    let statusFilter = (arguments["statusFilter"] as? String ?? "all").lowercased()
    let projectIdFilter = (arguments["projectId"] as? String)?.trimmingCharacters(
      in: .whitespacesAndNewlines)
    let repoIdFilter = (arguments["repoId"] as? String)?.trimmingCharacters(
      in: .whitespacesAndNewlines)
    let standaloneOnly = arguments["standaloneOnly"] as? Bool ?? false
    let searchQuery = (arguments["searchQuery"] as? String ?? "")
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .lowercased()
    let priorityFilter =
      ((arguments["priority"] as? String) ?? (arguments["priorityFilter"] as? String) ?? "all")
      .trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let triageStageFilter = (arguments["triageStage"] as? String ?? "")
      .trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let journeyTagFilter = (arguments["journeyTag"] as? String ?? "")
      .trimmingCharacters(in: .whitespacesAndNewlines)
    let verificationStateFilter = (arguments["verificationState"] as? String ?? "")
      .trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let deferredFilter = (arguments["deferred"] as? String ?? "")
      .trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let nowDate = Date()

    // Load active autopilot runs map (usually <10 rows)
    var autopilotByReqId: [String: [String: Any]] = [:]
    var runStmt: OpaquePointer?
    if sqlite3_prepare_v2(
      db,
      "SELECT record_key, payload FROM control_plane_records WHERE namespace = 'requirement_autopilot_run'",
      -1, &runStmt, nil
    ) == SQLITE_OK {
      defer { sqlite3_finalize(runStmt) }
      while sqlite3_step(runStmt) == SQLITE_ROW {
        let payload = columnText(runStmt, 1)
        if let obj = parseJSONObject(payload),
          let reqId = obj["requirementId"] as? String, !reqId.isEmpty
        {
          autopilotByReqId[reqId] = obj
        }
      }
    }

    // Load project placement map (projectId -> repoId, repoId -> projectId)
    var repoToProject: [String: String] = [:]
    var placeStmt: OpaquePointer?
    if sqlite3_prepare_v2(
      db,
      "SELECT payload FROM control_plane_records WHERE namespace = 'project_placement'",
      -1, &placeStmt, nil
    ) == SQLITE_OK {
      defer { sqlite3_finalize(placeStmt) }
      while sqlite3_step(placeStmt) == SQLITE_ROW {
        if let obj = parseJSONObject(columnText(placeStmt, 0)),
          let pid = obj["projectId"] as? String,
          let rid = obj["repositoryId"] as? String
        {
          repoToProject[rid] = pid
        }
      }
    }

    // Query requirements ordered by updated_at DESC directly from SQLite index
    var stmt: OpaquePointer?
    let sql = """
      SELECT record_key, revision, payload, updated_at
      FROM control_plane_records
      WHERE namespace = 'requirement' AND scope = 'controller'
      ORDER BY updated_at DESC
      """
    guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else {
      throw ForgeBridgeError.remote("LOCAL_SQLITE_PREPARE_FAILED")
    }
    defer { sqlite3_finalize(stmt) }

    var matchedRows: [(priority: Int, row: [String: Any])] = []
    var archivedCount = 0
    var statusCounts: [String: Int] = [
      "all": 0, "needsMe": 0, "running": 0, "waiting": 0,
      "attentionOther": 0, "completed": 0, "archived": 0,
    ]
    var funnelCounts: [String: Int] = [
      "inbox": 0, "ready": 0, "awaitingVerification": 0, "deferred": 0,
    ]
    var journeyTagSet = Set<String>()

    while sqlite3_step(stmt) == SQLITE_ROW {
      let key = columnText(stmt, 0)
      let revision = Int(sqlite3_column_int64(stmt, 1))
      let payloadStr = columnText(stmt, 2)
      let rowUpdatedAt = columnText(stmt, 3)
      guard let obj = parseJSONObject(payloadStr) else { continue }

      let reqId = (obj["requirementId"] as? String) ?? key
      let rawStatus = (obj["state"] as? String) ?? "planned"
      let semState = semanticState(from: rawStatus)
      let title = (obj["title"] as? String) ?? reqId
      let outcome = (obj["outcomeStatement"] as? String) ?? ""
      let repoId = obj["repoId"] as? String
      let projectId = (obj["projectId"] as? String) ?? (repoId.flatMap { repoToProject[$0] })
      let archivedAt = obj["archivedAt"] as? String
      let isArchived = archivedAt != nil && !(archivedAt ?? "").isEmpty

      // Scope filtering
      if standaloneOnly {
        let hasProject = (projectId != nil && !(projectId ?? "").isEmpty)
        let hasRepo = (repoId != nil && !(repoId ?? "").isEmpty)
        if hasProject || hasRepo { continue }
      } else if let pid = projectIdFilter, !pid.isEmpty {
        let matchProject = (projectId == pid)
        let matchRepo = (repoIdFilter != nil && !repoIdFilter!.isEmpty && repoId == repoIdFilter)
        if !matchProject && !matchRepo { continue }
      } else if let rid = repoIdFilter, !rid.isEmpty {
        if repoId != rid { continue }
      }

      // Search filtering
      if !searchQuery.isEmpty {
        let haystack = "\(reqId) \(title) \(outcome) \(projectId ?? "") \(repoId ?? "")"
          .lowercased()
        if !haystack.contains(searchQuery) { continue }
      }

      let autopilot = autopilotByReqId[reqId]
      let runStatus = (autopilot?["status"] as? String)?.lowercased()
      let needsAttention = (obj["needsAttention"] as? Bool) ?? false
      let reconcileRequired = (obj["reconcileRequired"] as? Bool) ?? false
      let isRunning = runStatus == "running" || runStatus == "active_run"
      let isNeedsMe =
        needsAttention || reconcileRequired || rawStatus == "waiting_for_user"
        || runStatus == "waiting_decision" || runStatus == "waiting_approval"
      let isAttentionOther =
        runStatus == "paused" || runStatus == "blocked" || runStatus == "failed"

      if isArchived {
        archivedCount += 1
        statusCounts["archived", default: 0] += 1
      } else {
        statusCounts["all", default: 0] += 1
        if semState == "completed" || semState == "cancelled" {
          statusCounts["completed", default: 0] += 1
        } else if isNeedsMe {
          statusCounts["needsMe", default: 0] += 1
        } else if isRunning {
          statusCounts["running", default: 0] += 1
        } else if isAttentionOther {
          statusCounts["attentionOther", default: 0] += 1
        } else {
          statusCounts["waiting", default: 0] += 1
        }
        if semState == "open" {
          let triage = (obj["triageStage"] as? String) ?? "ready"
          funnelCounts[triage == "inbox" ? "inbox" : "ready", default: 0] += 1
          if (obj["verificationState"] as? String) == "awaiting_verification" {
            funnelCounts["awaitingVerification", default: 0] += 1
          }
          if RequirementFunnelFilter.isDeferred(obj["deferredUntil"] as? String, now: nowDate) {
            funnelCounts["deferred", default: 0] += 1
          }
          if let jTag = (obj["journeyTag"] as? String)?.trimmingCharacters(
            in: .whitespacesAndNewlines), !jTag.isEmpty
          {
            journeyTagSet.insert(jTag)
          }
        }
      }

      // Funnel / priority / journey filters (aligned with rh-project-requirement-list.ts)
      if !priorityFilter.isEmpty && priorityFilter != "all" {
        let itemPriority = ((obj["priority"] as? String) ?? "normal").lowercased()
        let okPriority: Bool = {
          if priorityFilter == "urgent" { return itemPriority == "urgent" }
          if priorityFilter == "high" { return itemPriority == "high" || itemPriority == "urgent" }
          return itemPriority == priorityFilter
        }()
        if !okPriority { continue }
      }
      if !triageStageFilter.isEmpty && triageStageFilter != "all" {
        guard semState == "open" else { continue }
        let triage = ((obj["triageStage"] as? String) ?? "ready").lowercased()
        if triage != triageStageFilter { continue }
      }
      if !journeyTagFilter.isEmpty && journeyTagFilter != "all" {
        guard semState == "open" else { continue }
        if (obj["journeyTag"] as? String ?? "") != journeyTagFilter { continue }
      }
      if !verificationStateFilter.isEmpty && verificationStateFilter != "all" {
        guard semState == "open" else { continue }
        let verif = ((obj["verificationState"] as? String) ?? "none").lowercased()
        if verif != verificationStateFilter { continue }
      }
      if !deferredFilter.isEmpty && deferredFilter != "all" {
        guard semState == "open" else { continue }
        let isDef = RequirementFunnelFilter.isDeferred(
          obj["deferredUntil"] as? String, now: nowDate)
        if isDef != (deferredFilter == "deferred") { continue }
      }

      // Archive visibility filter
      if archivedOnly || statusFilter == "archived" {
        if !isArchived { continue }
      } else if !includeArchived && isArchived {
        continue
      }

      // Status filter
      if statusFilter != "all" && statusFilter != "archived" {
        let matches: Bool = {
          switch statusFilter {
          case "completed":
            return semState == "completed" || semState == "cancelled"
          case "needsme":
            return semState == "open" && isNeedsMe
          case "running":
            return semState == "open" && isRunning
          case "attentionother":
            return semState == "open" && isAttentionOther
          case "waiting":
            return semState == "open" && !isNeedsMe && !isRunning && !isAttentionOther
          default:
            return true
          }
        }()
        if !matches { continue }
      }

      var row: [String: Any] = [
        "requirementId": reqId,
        "title": title,
        "state": semState,
        "status": rawStatus,
        "revision": obj["revision"] as? Int ?? revision,
        "updatedAt": (obj["updatedAt"] as? String) ?? rowUpdatedAt,
      ]
      if let specRevision = obj["specRevision"] as? Int { row["specRevision"] = specRevision }
      if reconcileRequired { row["reconcileRequired"] = true }
      if let srcReq = obj["reconcileSourceRequirementId"] as? String {
        row["reconcileSourceRequirementId"] = srcReq
      }
      if let srcSpec = obj["reconcileSourceSpecRevision"] as? Int {
        row["reconcileSourceSpecRevision"] = srcSpec
      }
      if let priority = obj["priority"] as? String { row["priority"] = priority }
      if let origin = obj["origin"] as? String { row["origin"] = origin }
      if let triageStage = obj["triageStage"] as? String { row["triageStage"] = triageStage }
      if let journeyTag = obj["journeyTag"] as? String { row["journeyTag"] = journeyTag }
      if let verificationState = obj["verificationState"] as? String {
        row["verificationState"] = verificationState
      }
      if let deferredUntil = obj["deferredUntil"] as? String {
        row["deferredUntil"] = deferredUntil
      }
      if let deferReason = obj["deferReason"] as? String { row["deferReason"] = deferReason }
      if let assignee = obj["assignee"] as? String { row["assignee"] = assignee }
      if let projectId { row["projectId"] = projectId }
      if let repoId { row["repoId"] = repoId }
      if let parentId = obj["parentRequirementId"] as? String {
        row["parentRequirementId"] = parentId
      }
      if let summary = obj["progressSummary"] as? String { row["progressSummary"] = summary }
      if let archivedAt { row["archivedAt"] = archivedAt }
      if let archivedReason = obj["archivedReason"] as? String {
        row["archivedReason"] = archivedReason
      }
      if let autopilot { row["autopilotRun"] = autopilot }
      let priorityBucket: Int = {
        if isArchived || semState == "completed" || semState == "cancelled" { return 4 }
        if isRunning { return 0 }
        if isNeedsMe { return 1 }
        if isAttentionOther { return 2 }
        return 3
      }()
      matchedRows.append((priority: priorityBucket, row: row))
    }

    // Surface running and needs-attention requirements on page 1 while preserving
    // SQL `updated_at DESC` ordering within each operational priority bucket.
    let orderedRows = matchedRows.sorted { $0.priority < $1.priority }.map(\.row)
    let totalCount = orderedRows.count
    let start = min(offset, totalCount)
    let end = min(start + limit, totalCount)
    let pageSlice = Array(orderedRows[start..<end])
    let hasMore = end < totalCount

    return [
      "requirements": pageSlice,
      "totalCount": totalCount,
      "archivedCount": archivedCount,
      "statusCounts": statusCounts,
      "funnelCounts": funnelCounts,
      "journeyTags": journeyTagSet.sorted(),
      "offset": start,
      "limit": limit,
      "hasMore": hasMore,
      "nextOffset": end,
      "dataSource": "local_sqlite",
    ]
  }

  static func readRequirementDetail(
    requirementId: String,
    dbPath: String? = nil
  ) throws -> [String: Any]? {
    guard let url = resolveDatabaseURL(overridePath: dbPath) else { return nil }
    let db = try openReadOnly(at: url)
    defer { sqlite3_close(db) }

    var stmt: OpaquePointer?
    let sql = """
      SELECT revision, payload, updated_at
      FROM control_plane_records
      WHERE namespace = 'requirement' AND scope = 'controller' AND record_key = ?
      LIMIT 1
      """
    guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else {
      throw ForgeBridgeError.remote("LOCAL_SQLITE_PREPARE_FAILED")
    }
    defer { sqlite3_finalize(stmt) }
    bindText(stmt, 1, requirementId)

    guard sqlite3_step(stmt) == SQLITE_ROW else { return nil }
    let revision = Int(sqlite3_column_int64(stmt, 0))
    let payloadStr = columnText(stmt, 1)
    guard let obj = parseJSONObject(payloadStr) else { return nil }

    let rawStatus = (obj["state"] as? String) ?? "planned"
    var req: [String: Any] = [
      "requirementId": (obj["requirementId"] as? String) ?? requirementId,
      "revision": obj["revision"] as? Int ?? revision,
      "title": (obj["title"] as? String) ?? requirementId,
      "outcomeStatement": (obj["outcomeStatement"] as? String) ?? "",
      "state": semanticState(from: rawStatus),
      "status": rawStatus,
      "acceptanceCriteria": (obj["acceptanceCriteria"] as? [String]) ?? [],
      "progressSummary": (obj["progressSummary"] as? String) ?? "",
      "remainingWork": (obj["remainingWork"] as? [String]) ?? [],
      "acceptedEvidenceRefs": (obj["acceptedEvidenceRefs"] as? [String]) ?? [],
      "dependsOnRequirementIds": (obj["dependsOnRequirementIds"] as? [String]) ?? [],
    ]
    if let specRevision = obj["specRevision"] as? Int { req["specRevision"] = specRevision }
    if let reconcileRequired = obj["reconcileRequired"] as? Bool, reconcileRequired {
      req["reconcileRequired"] = true
    }
    if let srcReq = obj["reconcileSourceRequirementId"] as? String {
      req["reconcileSourceRequirementId"] = srcReq
    }
    if let srcSpec = obj["reconcileSourceSpecRevision"] as? Int {
      req["reconcileSourceSpecRevision"] = srcSpec
    }
    if let priority = obj["priority"] as? String { req["priority"] = priority }
    if let assignee = obj["assignee"] as? String { req["assignee"] = assignee }
    if let archivedAt = obj["archivedAt"] as? String { req["archivedAt"] = archivedAt }
    if let archivedReason = obj["archivedReason"] as? String {
      req["archivedReason"] = archivedReason
    }
    return ["requirement": req, "dataSource": "local_sqlite"]
  }

  static func readProjectPlanList(
    _ arguments: [String: Any],
    dbPath: String? = nil
  ) throws -> [String: Any]? {
    guard let url = resolveDatabaseURL(overridePath: dbPath) else { return nil }
    let db = try openReadOnly(at: url)
    defer { sqlite3_close(db) }

    let limit = max(1, min(arguments["limit"] as? Int ?? 50, 200))
    let offset = max(0, arguments["offset"] as? Int ?? 0)
    let projectId = (arguments["projectId"] as? String)?.trimmingCharacters(
      in: .whitespacesAndNewlines)
    let repoId = (arguments["repoId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)

    var stmt: OpaquePointer?
    let sql = """
      SELECT record_key, scope, revision, payload, updated_at
      FROM control_plane_records
      WHERE namespace = 'plan_contract'
      ORDER BY updated_at DESC
      """
    guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else {
      throw ForgeBridgeError.remote("LOCAL_SQLITE_PREPARE_FAILED")
    }
    defer { sqlite3_finalize(stmt) }

    var matched: [[String: Any]] = []
    while sqlite3_step(stmt) == SQLITE_ROW {
      let key = columnText(stmt, 0)
      let scope = columnText(stmt, 1)
      let revision = Int(sqlite3_column_int64(stmt, 2))
      let payloadStr = columnText(stmt, 3)
      guard let obj = parseJSONObject(payloadStr) else { continue }
      let planRepoId = (obj["repoId"] as? String) ?? (scope.hasPrefix("repo_") ? scope : nil)
      let planProjectId = obj["projectId"] as? String
      if let rid = repoId, !rid.isEmpty, planRepoId != rid { continue }
      if let pid = projectId, !pid.isEmpty, planProjectId != pid && planRepoId == nil { continue }

      let semCtx = obj["semanticContext"] as? [String: Any]
      let goal = (semCtx?["goal"] as? String) ?? (obj["goal"] as? String) ?? key
      var row: [String: Any] = [
        "planId": (obj["planId"] as? String) ?? key,
        "goal": goal,
        "state": (obj["status"] as? String) ?? "draft",
        "revision": obj["revision"] as? Int ?? revision,
      ]
      if let reqId = (semCtx?["requirementId"] as? String) ?? (obj["requirementId"] as? String) {
        row["requirementId"] = reqId
      }
      if let parentId = (semCtx?["parentPlanId"] as? String) ?? (obj["parentPlanId"] as? String) {
        row["parentPlanId"] = parentId
      }
      if let basisSpec = (semCtx?["requirementBasisSpecRevision"] as? Int)
        ?? (obj["requirementBasisSpecRevision"] as? Int)
      {
        row["requirementBasisSpecRevision"] = basisSpec
      }
      matched.append(row)
    }

    let total = matched.count
    let start = min(offset, total)
    let end = min(start + limit, total)
    return [
      "plans": Array(matched[start..<end]),
      "totalCount": total,
      "offset": start,
      "limit": limit,
      "hasMore": end < total,
      "dataSource": "local_sqlite",
    ]
  }

  static func readSemanticProjects(
    _ arguments: [String: Any],
    dbPath: String? = nil
  ) throws -> [String: Any]? {
    guard let url = resolveDatabaseURL(overridePath: dbPath) else { return nil }
    let db = try openReadOnly(at: url)
    defer { sqlite3_close(db) }

    let limit = max(1, min(arguments["limit"] as? Int ?? 100, 500))
    let offset = max(0, arguments["offset"] as? Int ?? 0)

    var placementsByProject: [String: [String]] = [:]
    var placeStmt: OpaquePointer?
    if sqlite3_prepare_v2(
      db,
      "SELECT payload FROM control_plane_records WHERE namespace = 'project_placement'",
      -1, &placeStmt, nil
    ) == SQLITE_OK {
      defer { sqlite3_finalize(placeStmt) }
      while sqlite3_step(placeStmt) == SQLITE_ROW {
        if let obj = parseJSONObject(columnText(placeStmt, 0)),
          let pid = obj["projectId"] as? String,
          let rid = obj["repositoryId"] as? String
        {
          placementsByProject[pid, default: []].append(rid)
        }
      }
    }

    var stmt: OpaquePointer?
    let sql = """
      SELECT record_key, revision, payload, updated_at
      FROM control_plane_records
      WHERE namespace = 'project_semantic'
      ORDER BY updated_at DESC
      """
    guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else {
      throw ForgeBridgeError.remote("LOCAL_SQLITE_PREPARE_FAILED")
    }
    defer { sqlite3_finalize(stmt) }

    var projects: [[String: Any]] = []
    while sqlite3_step(stmt) == SQLITE_ROW {
      let key = columnText(stmt, 0)
      let revision = Int(sqlite3_column_int64(stmt, 1))
      let payloadStr = columnText(stmt, 2)
      let updatedAt = columnText(stmt, 3)
      guard let obj = parseJSONObject(payloadStr) else { continue }
      let pid = (obj["projectId"] as? String) ?? key
      let repoIds = placementsByProject[pid] ?? []
      var item: [String: Any] = [
        "projectId": pid,
        "displayName": (obj["displayName"] as? String) ?? pid,
        "status": (obj["status"] as? String) ?? "active",
        "revision": obj["revision"] as? Int ?? revision,
        "repositoryIds": repoIds,
        "updatedAt": (obj["updatedAt"] as? String) ?? updatedAt,
      ]
      if let workspaceId = obj["workspaceId"] as? String { item["workspaceId"] = workspaceId }
      if let aliases = obj["aliases"] as? [String] { item["aliases"] = aliases }
      if let tags = obj["tags"] as? [String] { item["tags"] = tags }
      if let summary = obj["summary"] as? String { item["summary"] = summary }
      projects.append(item)
    }

    let total = projects.count
    let start = min(offset, total)
    let end = min(start + limit, total)
    return [
      "projects": Array(projects[start..<end]),
      "totalCount": total,
      "offset": start,
      "limit": limit,
      "hasMore": end < total,
      "dataSource": "local_sqlite",
    ]
  }

}
