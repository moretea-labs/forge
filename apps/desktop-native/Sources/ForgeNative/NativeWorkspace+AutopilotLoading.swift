import Foundation

@MainActor
extension NativeWorkspace {
  nonisolated static func chunkRequirementIds(_ ids: [String], batchSize: Int = 80) -> [[String]] {
    let clampedSize = max(1, min(batchSize, 100))
    var seen = Set<String>()
    var unique: [String] = []
    unique.reserveCapacity(ids.count)
    for raw in ids {
      let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmed.isEmpty, seen.insert(trimmed).inserted else { continue }
      unique.append(trimmed)
    }
    guard !unique.isEmpty else { return [] }
    var chunks: [[String]] = []
    var start = 0
    while start < unique.count {
      let end = min(start + clampedSize, unique.count)
      chunks.append(Array(unique[start..<end]))
      start = end
    }
    return chunks
  }

  func loadPlanningAutopilotStatuses(_ requirementIds: [String]) async {
    guard let repoId = projectRepositoryId ?? self.repoId, let checkoutId else {
      invalidateAutopilotRequests()
      planningAutopilotStatuses = [:]
      planningAutopilotStatusError = nil
      return
    }
    let projectId = selectedProjectId
    let chunks = Self.chunkRequirementIds(requirementIds, batchSize: 80)
    guard !chunks.isEmpty else {
      invalidateAutopilotRequests()
      planningAutopilotStatuses = [:]
      planningAutopilotStatusError = nil
      return
    }
    guard !autopilotLoading, !autopilotControlPending else { return }
    let requestGeneration = beginAutopilotRequest()
    let contextGeneration = projectContextGeneration
    var failed: [(String, String)] = []
    var next: [String: AutopilotStatusDetail] = [:]
    var batchTransportErrors: [String] = []

    for chunk in chunks {
      do {
        let value = try await ForgeBridge.request(
          "read_project_autopilot_statuses",
          [
            "repoId": repoId,
            "checkoutId": checkoutId,
            "requirementIds": chunk,
          ])
        guard
          autopilotRequestIsCurrent(
            requestGeneration, repoId: repoId, checkoutId: checkoutId,
            contextGeneration: contextGeneration
          )
        else { return }
        let raw = value["statuses"] as? [String: Any] ?? [:]
        for requirementId in chunk {
          guard let dictionary = raw[requirementId] as? [String: Any] else {
            failed.append((requirementId, L10n.t("workspace.autopilotLoading.emptyState")))
            continue
          }
          let payload = dictionary["data"] as? [String: Any] ?? dictionary
          if let message = Self.autopilotStatusPayloadError(payload["error"]) {
            failed.append((requirementId, message))
            continue
          }
          guard
            let status = Self.autopilotStatusReadbackDetail(
              dictionary, repoId: repoId, checkoutId: checkoutId, requirementId: requirementId
            )
          else {
            failed.append((requirementId, L10n.t("workspace.autopilotLoading.invalidRevisionOrWorkspace")))
            continue
          }
          next[requirementId] = status
          resolveAutopilotOutcomeUnknown(
            projectId: projectId, repoId: repoId, checkoutId: checkoutId, requirementId: requirementId
          )
          clearAutopilotOutcomeUnknownMessage(for: requirementId)
        }
        if !next.isEmpty {
          planningAutopilotStatuses.merge(next) { _, updated in updated }
        }
      } catch {
        guard
          autopilotRequestIsCurrent(
            requestGeneration, repoId: repoId, checkoutId: checkoutId,
            contextGeneration: contextGeneration
          )
        else { return }
        batchTransportErrors.append(
          ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
        )
      }
    }

    if next.isEmpty, let firstTransportError = batchTransportErrors.first {
      planningAutopilotStatuses = [:]
      autopilotStatus = nil
      planningAutopilotStatusError = firstTransportError
      return
    }
    planningAutopilotStatuses = next
    if let selectedId = selectedRecord,
      let selected = records.first(where: { $0.id == selectedId })
    {
      let requirementId =
        selected.kind == .requirement ? selected.recordId : selected.requirementId
      autopilotStatus = requirementId.flatMap { next[$0] }
    }
    if let first = failed.first {
      let failure =
        failed.count == 1
        ? "\(first.0): \(first.1)"
        : L10n.t("workspace.autopilotLoading.partialRefreshFailed", "\(failed.count)", "\(first.0)", "\(first.1)")
      planningAutopilotStatusError = failure
    } else if let firstTransportError = batchTransportErrors.first {
      planningAutopilotStatusError = firstTransportError
    } else {
      planningAutopilotStatusError = nil
    }
  }

  func loadAutopilotStatus(_ requirementId: String) async -> Bool {
    guard let repoId, let checkoutId,
      let selectionId = selectedRecord,
      let selected = records.first(where: { $0.id == selectionId }),
      selected.kind == .requirement, selected.recordId == requirementId
    else {
      invalidateAutopilotRequests()
      return false
    }
    guard !autopilotLoading, !autopilotControlPending else { return false }
    let projectId = selectedProjectId
    let requestGeneration = beginAutopilotRequest()
    let contextGeneration = projectContextGeneration
    autopilotLoading = true
    defer {
      if autopilotRequestIsCurrent(
        requestGeneration, repoId: repoId, checkoutId: checkoutId,
        contextGeneration: contextGeneration
      ) {
        autopilotLoading = false
      }
    }
    do {
      let value = try await ForgeBridge.request(
        "autopilot_control",
        [
          "repoId": repoId, "checkoutId": checkoutId,
          "requirementId": requirementId, "operation": "status",
        ])
      guard
        let parsed = Self.autopilotStatusReadbackDetail(
          value, repoId: repoId, checkoutId: checkoutId, requirementId: requirementId
        )
      else { throw NativeWorkspaceReadbackError.invalidAutopilotStatusScope }
      resolveAutopilotOutcomeUnknown(
        projectId: projectId, repoId: repoId, checkoutId: checkoutId, requirementId: requirementId
      )
      clearAutopilotOutcomeUnknownMessage(for: requirementId)
      guard
        autopilotRequestIsCurrent(
          requestGeneration, repoId: repoId, checkoutId: checkoutId,
          contextGeneration: contextGeneration
        ), self.selectedRecord == selectionId
      else { return false }
      autopilotStatus = parsed
      planningAutopilotStatuses[requirementId] = parsed
      planningAutopilotStatusError = nil
      return true
    } catch {
      guard
        autopilotRequestIsCurrent(
          requestGeneration, repoId: repoId, checkoutId: checkoutId,
          contextGeneration: contextGeneration
        ), self.selectedRecord == selectionId
      else { return false }
      autopilotStatus = nil
      planningAutopilotStatuses.removeValue(forKey: requirementId)
      self.error =
        autopilotOutcomeUnknown(for: requirementId)
        ? L10n.t(
          "workspace.autopilotLoading.readbackStillFailed",
          "\(requirementId)",
          ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
        )
        : ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message
      return false
    }
  }

  nonisolated static func autopilotStatusPayloadError(
    _ raw: Any?,
    language: ForgeAppLanguage = L10n.currentLanguage
  ) -> String? {
    let fallbackKey = "workspace.autopilotLoading.readFailed"
    if let message = raw as? String {
      let trimmed = message.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmed.isEmpty else { return nil }
      return ForgeBridgeErrorLocalizer.contextualNotice(
        trimmed,
        fallbackKey: fallbackKey,
        language: language
      ).message
    }
    if let error = raw as? [String: Any] {
      let candidate = (error["message"] as? String ?? error["code"] as? String ?? "")
        .trimmingCharacters(in: .whitespacesAndNewlines)
      guard !candidate.isEmpty else {
        return L10n.t(fallbackKey, language: language)
      }
      return ForgeBridgeErrorLocalizer.contextualNotice(
        candidate,
        fallbackKey: fallbackKey,
        language: language
      ).message
    }
    return nil
  }
}
