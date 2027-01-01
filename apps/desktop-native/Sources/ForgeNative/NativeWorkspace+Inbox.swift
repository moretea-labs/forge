import Foundation

@MainActor
extension NativeWorkspace {
  nonisolated static func userRequestRows(_ result: [String: Any]) -> [UserRequestDetail] {
    let outer = result["data"] as? [String: Any] ?? result
    let data = outer["data"] as? [String: Any] ?? outer
    let rows = data["items"] as? [[String: Any]] ?? []
    return rows.compactMap { row in
      guard let requestId = row["requestId"] as? String,
        let title = row["title"] as? String,
        let summary = row["summary"] as? String
      else { return nil }
      let targetScope = row["targetScope"] as? [String: Any]
      return UserRequestDetail(
        requestId: requestId,
        kind: row["kind"] as? String ?? "unknown",
        title: title,
        summary: summary,
        actionRequired: row["actionRequired"] as? String ?? "unknown",
        status: row["status"] as? String ?? "unknown",
        targetRepoId: targetScope?["repoId"] as? String,
        targetScopeKind: targetScope?["scopeKind"] as? String,
        updatedAt: row["updatedAt"] as? String,
        targetScopeId: targetScope?["scopeId"] as? String,
        targetRequirementId: targetScope?["requirementId"] as? String
      )
    }
  }

  nonisolated static func userRequestsPossiblyTruncated(_ result: [String: Any]) -> Bool {
    let outer = result["data"] as? [String: Any] ?? result
    let data = outer["data"] as? [String: Any] ?? outer
    return data["possiblyTruncated"] as? Bool == true
  }

  nonisolated static func userRequestsTotalCount(_ result: [String: Any]) -> Int? {
    let outer = result["data"] as? [String: Any] ?? result
    let data = outer["data"] as? [String: Any] ?? outer
    guard data["countExact"] as? Bool == true else { return nil }
    return (data["totalCount"] as? NSNumber)?.intValue
  }

  nonisolated static func relevantUserRequestRows(
    _ rows: [UserRequestDetail], repoId: String?
  ) -> [UserRequestDetail] {
    DetaillessInboxProjectionEngine.build(from: rows).map(\.primaryRequest).filter { request in
      if let targetRepoId = request.targetRepoId {
        return targetRepoId == repoId
      }
      return request.targetScopeKind == nil
    }
  }

  nonisolated static func projectScopedRequestIsCurrent(
    requestRepoId: String?, currentRepoId: String?,
    requestGeneration: Int, currentGeneration: Int
  ) -> Bool {
    requestRepoId == currentRepoId && requestGeneration == currentGeneration
  }

  nonisolated static func liveActivityRequestIsCurrent(
    requestConversationId: String, currentConversationId: String?,
    requestGeneration: Int, currentGeneration: Int
  ) -> Bool {
    requestConversationId == currentConversationId && requestGeneration == currentGeneration
  }

  nonisolated static func autopilotRequestIsCurrent(
    requestRepoId: String?, currentRepoId: String?,
    requestCheckoutId: String?, currentCheckoutId: String?,
    requestGeneration: Int, currentGeneration: Int,
    requestContextGeneration: Int, currentContextGeneration: Int
  ) -> Bool {
    requestRepoId == currentRepoId
      && requestCheckoutId == currentCheckoutId
      && requestGeneration == currentGeneration
      && requestContextGeneration == currentContextGeneration
  }

  func userRequestsOperationIsCurrent(_ generation: Int, repoId targetRepoId: String?)
    -> Bool
  {
    Self.projectScopedRequestIsCurrent(
      requestRepoId: targetRepoId, currentRepoId: repoId,
      requestGeneration: generation, currentGeneration: userRequestsRequestGeneration
    )
  }

  func finishUserRequestsOperation(_ generation: Int) {
    guard userRequestsRequestGeneration == generation else { return }
    userRequestsLoading = false
    userRequestsStatusStore.resolving = false
    userRequestsLoadingRepoId = nil
  }

  nonisolated static func validatedRequestRows(_ value: [String: Any]) throws -> [UserRequestDetail]
  {
    let outer = value["data"] as? [String: Any] ?? value
    let data = outer["data"] as? [String: Any] ?? outer
    let rows = userRequestRows(value)
    guard let records = data["items"] as? [[String: Any]], records.count == rows.count,
      rows.allSatisfy({ !$0.requestId.isEmpty })
    else { throw ForgeBridgeError.invalidResponse }
    return rows
  }

  func loadUserRequests(includeAllProjects: Bool = false) async {
    let targetRepoId = includeAllProjects ? nil : repoId
    if userRequestsLoading && userRequestsLoadingRepoId == targetRepoId { return }
    userRequestsRequestGeneration += 1
    let requestGeneration = userRequestsRequestGeneration
    userRequestsLoadingRepoId = targetRepoId
    userRequestsLoading = true
    defer { finishUserRequestsOperation(requestGeneration) }
    do {
      let value = try await ForgeBridge.request(
        "read_user_requests",
        targetRepoId.map { ["repoId": $0] } ?? [:]
      )
      if !includeAllProjects {
        guard userRequestsOperationIsCurrent(requestGeneration, repoId: targetRepoId) else {
          return
        }
      } else {
        guard userRequestsRequestGeneration == requestGeneration else { return }
      }
      let localSubsystem = userRequests.filter { $0.requestId.hasPrefix("subsystem:") }
      userRequests = try localSubsystem + Self.validatedRequestRows(value)
      userRequestsPossiblyTruncated = Self.userRequestsPossiblyTruncated(value)
      userRequestsTotalCount = Self.userRequestsTotalCount(value)
      userRequestsError = nil
      userRequestsErrorDiagnostic = nil
      userRequestsStatusStore.hasLoadedOnce = true
      userRequestsStatusStore.lastLoadedAt = Date()
    } catch {
      if !includeAllProjects {
        guard userRequestsOperationIsCurrent(requestGeneration, repoId: targetRepoId) else {
          return
        }
      } else {
        guard userRequestsRequestGeneration == requestGeneration else { return }
      }
      let notice = ForgeBridgeErrorLocalizer.contextualNotice(
        error.localizedDescription,
        fallbackKey: "workspace.inbox.loadFailed"
      )
      userRequestsError = notice.message
      userRequestsErrorDiagnostic = notice.diagnosticDetail
    }
  }

  nonisolated static func userRequestResolutionConfirmed(
    _ receipt: [String: Any], requestId: String, expectedDecision: String? = nil
  ) -> Bool {
    let data = receipt["data"] as? [String: Any] ?? receipt
    guard let item = data["item"] as? [String: Any],
      item["requestId"] as? String == requestId,
      item["status"] as? String == "resolved"
    else { return false }
    if let expectedDecision {
      let resolution = item["resolution"] as? [String: Any]
      return resolution?["decision"] as? String == expectedDecision
    }
    return true
  }

  nonisolated static func userRequestResolutionFailureMessage(
    _ raw: String,
    language: ForgeAppLanguage = L10n.currentLanguage
  ) -> String {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    let genericBridge = L10n.t("bridge.error.generic", language: language)
    let notice = ForgeBridgeErrorLocalizer.presentableNotice(trimmed, language: language)
    if notice.diagnosticDetail != nil,
      !notice.message.isEmpty,
      notice.message != genericBridge
    {
      return L10n.t("workspace.inbox.resultUnconfirmed", language: language, notice.message)
    }
    return L10n.t("workspace.inbox.resultUnconfirmedGeneric", language: language)
  }

  nonisolated static func decisionOutcomeLabel(
    for normalizedDecision: String,
    language: ForgeAppLanguage = L10n.currentLanguage
  ) -> String {
    let trimmed = normalizedDecision.trimmingCharacters(in: .whitespacesAndNewlines)
    let lower = trimmed.lowercased()
    func extractNote(after prefix: String) -> String? {
      guard lower.hasPrefix(prefix) else { return nil }
      let suffix = String(trimmed.dropFirst(prefix.count))
        .trimmingCharacters(in: .whitespacesAndNewlines)
      if suffix.isEmpty { return nil }
      if suffix.hasPrefix(":") {
        let note = String(suffix.dropFirst()).trimmingCharacters(in: .whitespacesAndNewlines)
        return note.isEmpty ? nil : note
      }
      return nil
    }
    if lower == "approved" || lower.hasPrefix("approved:") {
      let base = L10n.t("workspace.inbox.statusApproved", language: language)
      if let note = extractNote(after: "approved") {
        return "\(base) · \(note)"
      }
      return base
    }
    if lower == "rejected" || lower.hasPrefix("rejected:") {
      let base = L10n.t("workspace.inbox.statusRejected", language: language)
      if let note = extractNote(after: "rejected") {
        return "\(base) · \(note)"
      }
      return base
    }
    return L10n.t("workspace.inbox.statusHandled", language: language)
  }

  @discardableResult
  func resolveUserRequest(
    _ request: UserRequestDetail, decision: String, dismiss: Bool = false,
    source: BotDecisionSyncSource = .botStream
  ) async -> Bool {
    guard !userRequestsStatusStore.resolving else { return false }
    let targetRepoId = repoId
    let normalized = decision.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !normalized.isEmpty else {
      userRequestsError = L10n.t("workspace.inbox.enterDecisionFirst")
      userRequestsErrorDiagnostic = nil
      return false
    }
    guard request.supportsGenericDecision else {
      userRequestsError = L10n.t("workspace.inbox.requiresTrustedSurface")
      userRequestsErrorDiagnostic = nil
      return false
    }
    guard request.status == "pending",
      DetaillessInboxProjectionEngine.build(from: userRequests)
        .contains(where: { $0.primaryRequest == request })
    else {
      userRequestsError = L10n.t("workspace.inbox.requestStateChanged")
      userRequestsErrorDiagnostic = nil
      return false
    }
    userRequestsRequestGeneration += 1
    let requestGeneration = userRequestsRequestGeneration
    userRequestsLoadingRepoId = targetRepoId
    userRequestsLoading = true
    userRequestsStatusStore.resolving = true
    defer { finishUserRequestsOperation(requestGeneration) }
    do {
      let receipt = try await ForgeBridge.request(
        "control_user_request",
        [
          "requestId": request.requestId,
          "action": dismiss ? "dismiss" : "resolve",
          "decision": normalized,
        ])
      guard userRequestsOperationIsCurrent(requestGeneration, repoId: targetRepoId) else {
        return false
      }
      guard
        Self.userRequestResolutionConfirmed(
          receipt, requestId: request.requestId, expectedDecision: normalized)
      else {
        userRequestsError = L10n.t("workspace.inbox.decisionUnconfirmed")
        userRequestsErrorDiagnostic = nil
        return false
      }
      let value = try await ForgeBridge.request(
        "read_user_requests",
        [:]
      )
      guard userRequestsOperationIsCurrent(requestGeneration, repoId: targetRepoId) else {
        return false
      }
      let rows = try Self.validatedRequestRows(value)
      let localSubsystem = userRequests.filter { $0.requestId.hasPrefix("subsystem:") }
      userRequests = localSubsystem + rows
      userRequestsPossiblyTruncated = Self.userRequestsPossiblyTruncated(value)
      userRequestsTotalCount = Self.userRequestsTotalCount(value)
      if rows.contains(where: { $0.requestId == request.requestId && $0.status == "pending" }) {
        userRequestsError = L10n.t("workspace.inbox.decisionReceiptNotSynced")
        userRequestsErrorDiagnostic = nil
        return false
      }
      userRequestsError = nil
      userRequestsErrorDiagnostic = nil
      let outcome = Self.decisionOutcomeLabel(for: normalized)
      BotStreamStore.shared.recordDecisionReceipt(
        requestId: request.requestId, botId: bot(for: request).id,
        title: request.title, outcomeLabel: outcome, source: source
      )
      return true
    } catch {
      guard userRequestsOperationIsCurrent(requestGeneration, repoId: targetRepoId) else {
        return false
      }
      // Submission may have been accepted before transport failed.
      // Keep the draft and ask for a read-only refresh, never resubmit.
      let rawError = error.localizedDescription.trimmingCharacters(in: .whitespacesAndNewlines)
      userRequestsError = Self.userRequestResolutionFailureMessage(rawError)
      userRequestsErrorDiagnostic = rawError.isEmpty ? nil : rawError
      return false
    }
  }
}
