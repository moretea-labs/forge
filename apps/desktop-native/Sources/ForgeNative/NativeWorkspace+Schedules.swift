import Foundation

@MainActor
extension NativeWorkspace {
  nonisolated static func scheduleTriggerLabel(_ trigger: [String: Any]) -> String {
    AutomationWorkspaceStore.scheduleTriggerLabel(trigger)
  }

  nonisolated static func projectScheduleRows(
    _ result: [String: Any],
    repoId: String? = nil
  ) -> [ProjectScheduleDetail] {
    AutomationWorkspaceStore.projectScheduleRows(result, repoId: repoId)
  }

  nonisolated static func scheduleOutcomeWarning(
    action: ProjectScheduleAction,
    receipt: [String: Any],
    refreshed: [ProjectScheduleDetail],
    scheduleId: String
  ) -> String? {
    AutomationWorkspaceStore.scheduleOutcomeWarning(
      action: action, receipt: receipt, refreshed: refreshed, scheduleId: scheduleId
    )
  }

  func beginSchedulePageRefresh(repoId targetRepoId: String) -> Int? {
    automationStore.beginSchedulePageRefresh(repoId: targetRepoId)
  }

  func schedulePageRequestIsCurrent(_ generation: Int, repoId targetRepoId: String) -> Bool {
    Self.projectScopedRequestIsCurrent(
      requestRepoId: targetRepoId, currentRepoId: repoId,
      requestGeneration: generation, currentGeneration: automationStore.scheduleRequestGeneration
    ) && page == .schedule
  }

  func finishSchedulePageRefresh(_ generation: Int) {
    automationStore.finishSchedulePageRefresh(generation)
  }

  func beginScheduleControl(repoId: String) -> Bool {
    automationStore.beginScheduleControl(repoId: repoId)
  }

  func finishScheduleControl(repoId: String) {
    automationStore.finishScheduleControl(repoId: repoId)
  }

  func loadSchedulePage() async {
    await automationStore.loadSchedulePage(
      repoId: repoId,
      isCurrent: { [weak self] generation, targetRepoId in
        self?.schedulePageRequestIsCurrent(generation, repoId: targetRepoId) ?? false
      }
    )
  }

  func canControlSchedule(_ schedule: ProjectScheduleDetail, expectedRepoId: String) -> Bool {
    automationStore.canControlSchedule(
      schedule,
      currentRepoId: repoId,
      expectedRepoId: expectedRepoId,
      isSchedulePage: page == .schedule
    )
  }

  func controlSchedule(
    _ schedule: ProjectScheduleDetail, action: ProjectScheduleAction, expectedRepoId: String
  ) async {
    await automationStore.controlSchedule(
      schedule,
      action: action,
      currentRepoId: repoId,
      expectedRepoId: expectedRepoId,
      isSchedulePage: page == .schedule,
      isStillActive: { [weak self] activeRepoId in
        self?.repoId == activeRepoId && self?.page == .schedule
      }
    )
  }

  func refreshSchedulesForBot() async {
    await automationStore.refreshSchedulesForBot(
      currentRepoId: repoId,
      projectRepoIds: projects.map(\.repoId)
    )
  }

  func controlScheduleForBot(
    _ schedule: ProjectScheduleDetail,
    action: ProjectScheduleAction
  ) async -> String? {
    await automationStore.controlScheduleForBot(schedule, action: action)
  }
}
