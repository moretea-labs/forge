import SwiftUI

struct ActivitySchedulesGridView: View {
  let schedules: [ProjectScheduleDetail]
  let schedulesLoading: Bool
  let onTrigger: (ProjectScheduleDetail) -> Void
  let onToggle: (ProjectScheduleDetail) -> Void
  var onEdit: ((ProjectScheduleDetail) -> Void)? = nil
  var onDelete: ((ProjectScheduleDetail) -> Void)? = nil
  var onInspect: ((ProjectScheduleDetail) -> Void)? = nil
  var onCreate: (() -> Void)? = nil

  @Environment(\.forgeTheme) private var theme

  var body: some View {
    if schedules.isEmpty {
      HStack(spacing: 12) {
        ForgeInlineEmptyNotice(L10n.t("activitySchedules.emptyDescription"))
        Spacer(minLength: 8)
        if let onCreate {
          Button(L10n.t("workflow.schedule.addSchedule")) { onCreate() }
            .buttonStyle(.forgePrimary(size: .sm))
        }
        Button(L10n.t("activitySchedules.goToWorkflows")) {
          ForgeWindowRouter.shared.openAutomation(AutomationTab.workflows)
        }
        .buttonStyle(.forgeSecondary)
      }
    } else {
      VStack(alignment: .leading, spacing: 10) {
        HStack {
          ForgeSectionHeader(L10n.t("activitySchedules.scheduledTasks"), count: schedules.count)
          Spacer()
          if let onCreate {
            Button(L10n.t("workflow.schedule.addSchedule")) { onCreate() }
              .buttonStyle(.forgeSecondary(size: .sm))
          }
        }
        ForgeListContainer {
          ForEach(Array(schedules.enumerated()), id: \.element.id) { idx, item in
            ForgeListRow(showDivider: idx < schedules.count - 1, verticalPadding: 11) {
              HStack(alignment: .center, spacing: 12) {
                ForgeIconBadge(
                  icon: .clock,
                  tone: item.enabled ? .positive : .neutral,
                  size: 28
                )

                VStack(alignment: .leading, spacing: 3) {
                  HStack(spacing: 8) {
                    Text(item.name)
                      .font(.system(size: 13, weight: .semibold))
                      .foregroundStyle(theme.ink.primary.color)
                      .lineLimit(1)

                    ForgeMetaBadge(
                      text: item.enabled ? L10n.t("enum.workflowFilterTab.active") : L10n.t("designSystem.status.paused"),
                      tone: item.enabled ? .positive : .neutral,
                      showDot: true
                    )

                    if let latest = item.recentOccurrences.first {
                      ForgeMetaBadge(
                        text: latest.status,
                        tone: latest.status == "succeeded"
                          ? .positive
                          : (latest.status == "failed" ? .caution : .neutral)
                      )
                    } else if item.consecutiveFailures > 0 {
                      ForgeMetaBadge(
                        text: L10n.t("activitySchedules.consecutiveFailures", "\(item.consecutiveFailures)"),
                        tone: .caution
                      )
                    }
                  }

                  Text("\(item.trigger) · \(item.operation)")
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(theme.ink.secondary.color)
                    .lineLimit(1)
                    .truncationMode(.middle)

                  if let metaLine = scheduleMetaLine(for: item) {
                    Text(metaLine)
                      .font(.system(size: 11))
                      .foregroundStyle(theme.ink.tertiary.color)
                      .lineLimit(1)
                  }
                }

                Spacer(minLength: 8)

                HStack(spacing: 6) {
                  if let onInspect {
                    Button(
                      item.recentOccurrences.isEmpty
                        ? L10n.t("automation.services.action.details")
                        : L10n.t("activitySchedules.action.runs", "\(item.recentOccurrences.count)")
                    ) { onInspect(item) }
                      .buttonStyle(.forgeGhost)
                  }
                  if let onEdit {
                    Button(L10n.t("common.edit")) { onEdit(item) }
                      .buttonStyle(.forgeGhost)
                      .disabled(schedulesLoading)
                  }
                  if let onDelete {
                    Button(L10n.t("common.delete")) { onDelete(item) }
                      .buttonStyle(.forgeGhost)
                      .disabled(schedulesLoading)
                  }
                  Button(item.enabled ? L10n.t("task.action.pause") : L10n.t("activitySchedules.enable")) { onToggle(item) }
                    .buttonStyle(.forgeGhost)
                    .disabled(schedulesLoading)

                  Button(L10n.t("activitySchedules.triggerNow")) { onTrigger(item) }
                    .buttonStyle(.forgeSecondary)
                    .disabled(schedulesLoading || !item.enabled)
                }
              }
            }
          }
        }
      }
    }
  }

  private func scheduleMetaLine(for item: ProjectScheduleDetail) -> String? {
    var parts: [String] = []
    if !item.enabled, let reason = item.pausedReason?.trimmingCharacters(in: .whitespacesAndNewlines),
      !reason.isEmpty
    {
      parts.append(L10n.t("activitySchedules.pauseReason", "\(reason)"))
    }
    if let next = item.nextEligibleAt, !next.isEmpty, item.enabled {
      parts.append(L10n.t("activitySchedules.nextRun", "\(next)"))
    } else if let last = item.lastTriggeredAt, !last.isEmpty {
      parts.append(L10n.t("activitySchedules.lastTriggered", "\(last)"))
    }
    if let lastOcc = item.lastOccurrenceId, !lastOcc.isEmpty {
      parts.append(lastOcc)
    }
    return parts.isEmpty ? nil : parts.joined(separator: " · ")
  }
}

struct AutomationSchedulesSection: View {
  let repoId: String?
  let refresh: () async -> Void
  let control: (ProjectScheduleDetail, ProjectScheduleAction, String) async -> Void
  @ObservedObject var store: AutomationWorkspaceStore
  @State private var showCreateSheet = false
  @State private var editingSchedule: ProjectScheduleDetail?
  @State private var inspectedScheduleId: String?
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    VStack(alignment: .leading, spacing: 24) {
      schedulesBody
      PersistentServicesSection()
    }
  }

  @ViewBuilder
  private var schedulesBody: some View {
    if let owner = repoId {
      if store.schedulesRepoId != owner
        || ((store.schedulesReadLoading || store.schedulesActionLoading) && store.schedules.isEmpty)
      {
        HStack(spacing: 8) {
          ProgressView().controlSize(.small)
          Text(L10n.t("activitySchedules.loading"))
            .font(.system(size: 12.5))
            .foregroundStyle(theme.ink.secondary.color)
        }
        .padding(.vertical, 8)
      } else if let problem = store.schedulesError {
        ForgeRecoverableErrorBanner(
          message: problem,
          isLoading: store.schedulesReadLoading || store.schedulesActionLoading,
          onRetry: { Task { await refresh() } }
        )
      } else {
        ActivitySchedulesGridView(
          schedules: store.schedules,
          schedulesLoading: (store.schedulesReadLoading || store.schedulesActionLoading),
          onTrigger: { item in
            triggerSchedule(item, owner: owner)
          },
          onToggle: { item in
            toggleSchedule(item, owner: owner)
          },
          onEdit: { item in editingSchedule = item },
          onDelete: { item in
            deleteSchedule(item, owner: owner)
          },
          onInspect: { item in inspectedScheduleId = item.id },
          onCreate: { showCreateSheet = true }
        )
        .sheet(
          item: Binding<ProjectScheduleDetail?>(
            get: {
              guard let id = inspectedScheduleId else { return nil }
              return store.schedules.first(where: { $0.id == id })
            },
            set: { next in inspectedScheduleId = next?.id }
          )
        ) { item in
          ProjectScheduleInspectorSheet(
            schedule: item,
            isBusy: store.schedulesReadLoading || store.schedulesActionLoading,
            onToggle: { toggleSchedule(item, owner: owner) },
            onTrigger: { triggerSchedule(item, owner: owner) }
          )
        }
        .sheet(isPresented: $showCreateSheet) {
          ProjectScheduleEditorSheet(
            repoId: owner,
            onSave: { name, wfId, projId, triggerType, everyMinutes, cronExpression, enabled in
              await store.createProjectSchedule(
                repoId: owner,
                name: name,
                workflowId: wfId,
                projectId: projId,
                triggerType: triggerType,
                everyMinutes: everyMinutes,
                cronExpression: cronExpression,
                enabled: enabled
              )
            }
          )
        }
        .sheet(item: $editingSchedule) { item in
          ProjectScheduleEditorSheet(
            repoId: owner,
            existingSchedule: item,
            onSave: { name, wfId, projId, triggerType, everyMinutes, cronExpression, enabled in
              await store.updateProjectSchedule(
                repoId: owner,
                scheduleId: item.scheduleId,
                name: name,
                triggerType: triggerType,
                everyMinutes: everyMinutes,
                cronExpression: cronExpression,
                enabled: enabled,
                workflowId: wfId,
                projectId: projId
              )
            }
          )
        }
      }
    } else {
      HStack(spacing: 12) {
        ForgeInlineEmptyNotice(L10n.t("activitySchedules.selectWorkspaceHint"))
        Spacer(minLength: 8)
        Button(L10n.t("activitySchedules.selectWorkspace")) {
          ForgeWindowRouter.shared.navigate(to: DetaillessDestination.project)
        }
        .buttonStyle(.forgeSecondary)
      }
    }
  }

  private func triggerSchedule(_ item: ProjectScheduleDetail, owner: String) {
    Task { await control(item, .trigger, owner) }
  }

  private func toggleSchedule(_ item: ProjectScheduleDetail, owner: String) {
    Task { await control(item, item.enabled ? .pause : .resume, owner) }
  }

  private func deleteSchedule(_ item: ProjectScheduleDetail, owner: String) {
    Task { await control(item, .delete, owner) }
  }
}
