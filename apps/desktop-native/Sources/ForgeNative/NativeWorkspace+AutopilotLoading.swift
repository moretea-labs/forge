import Foundation

@MainActor
extension NativeWorkspace {
  func loadPlanningAutopilotStatuses(_ requirementIds: [String]) async {
    guard let repoId = projectRepositoryId, let checkoutId else {
      invalidateAutopilotRequests()
      planningAutopilotStatuses = [:]
      planningAutopilotStatusError = nil
      return
    }
    let projectId = selectedProjectId
    guard !requirementIds.isEmpty else {
      invalidateAutopilotRequests()
      planningAutopilotStatuses = [:]
      planningAutopilotStatusError = nil
      return
    }
    guard !autopilotLoading, !autopilotControlPending else { return }
    let requestGeneration = beginAutopilotRequest()
    let contextGeneration = projectContextGeneration
    do {
      let value = try await ForgeBridge.request(
        "read_project_autopilot_statuses",
        [
          "repoId": repoId,
          "checkoutId": checkoutId,
          "requirementIds": requirementIds,
        ])
      guard
        autopilotRequestIsCurrent(
          requestGeneration, repoId: repoId, checkoutId: checkoutId,
          contextGeneration: contextGeneration
        )
      else { return }
      let raw = value["statuses"] as? [String: Any] ?? [:]
      var failed: [(String, String)] = []
      var next: [String: AutopilotStatusDetail] = [:]
      for requirementId in requirementIds {
        guard let dictionary = raw[requirementId] as? [String: Any] else {
          failed.append((requirementId, "未返回执行状态"))
          continue
        }
        let payload = dictionary["data"] as? [String: Any] ?? dictionary
        if let message = payload["error"] as? String, !message.isEmpty {
          failed.append((requirementId, message))
          continue
        }
        if let error = payload["error"] as? [String: Any] {
          let message = error["message"] as? String ?? error["code"] as? String ?? "执行状态读取失败"
          failed.append((requirementId, message))
          continue
        }
        guard
          let status = Self.autopilotStatusReadbackDetail(
            dictionary, repoId: repoId, checkoutId: checkoutId, requirementId: requirementId
          )
        else {
          failed.append((requirementId, "状态缺少有效 Requirement 修订或与当前工作区不匹配"))
          continue
        }
        next[requirementId] = status
        resolveAutopilotOutcomeUnknown(
          projectId: projectId, repoId: repoId, checkoutId: checkoutId, requirementId: requirementId
        )
        clearAutopilotOutcomeUnknownMessage(for: requirementId)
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
          : "部分执行态刷新失败（\(failed.count)）· \(first.0): \(first.1)"
        planningAutopilotStatusError = failure
      } else {
        planningAutopilotStatusError = nil
      }
    } catch {
      guard
        autopilotRequestIsCurrent(
          requestGeneration, repoId: repoId, checkoutId: checkoutId,
          contextGeneration: contextGeneration
        )
      else { return }
      planningAutopilotStatuses = [:]
      autopilotStatus = nil
      planningAutopilotStatusError = error.localizedDescription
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
        ? "操作结果未确认（\(requirementId)）。状态读回仍失败：\(error.localizedDescription)。请勿重复提交。"
        : error.localizedDescription
      return false
    }
  }
}
