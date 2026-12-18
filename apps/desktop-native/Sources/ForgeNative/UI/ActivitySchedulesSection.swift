import SwiftUI

struct ActivitySchedulesGridView: View {
  let schedules: [ProjectScheduleDetail]
  let schedulesLoading: Bool
  let onTrigger: (ProjectScheduleDetail) -> Void
  let onToggle: (ProjectScheduleDetail) -> Void

  @Environment(\.forgeTheme) private var theme

  var body: some View {
    if schedules.isEmpty {
      HStack(spacing: 12) {
        ForgeInlineEmptyNotice(L10n.t("activitySchedules.emptyDescription"))
        Spacer(minLength: 8)
        Button(L10n.t("activitySchedules.goToWorkflows")) {
          ForgeWindowRouter.shared.openAutomation(AutomationTab.workflows)
        }
        .buttonStyle(.forgeSecondary)
      }
    } else {
      VStack(alignment: .leading, spacing: 10) {
        ForgeSectionHeader(L10n.t("activitySchedules.scheduledTasks"), count: schedules.count)
        ForgeListContainer {
          ForEach(Array(schedules.enumerated()), id: \.element.id) { idx, item in
            ForgeListRow(showDivider: idx < schedules.count - 1, verticalPadding: 11) {
              HStack(alignment: .center, spacing: 12) {
                ForgeIconBadge(
                  systemName: "clock",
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
    return parts.isEmpty ? nil : parts.joined(separator: " · ")
  }
}

struct AutomationSchedulesSection: View {
  let repoId: String?
  let refresh: () async -> Void
  let control: (ProjectScheduleDetail, ProjectScheduleAction, String) async -> Void
  @ObservedObject var store: AutomationWorkspaceStore
  @Environment(\.forgeTheme) private var theme

  @ViewBuilder
  var body: some View {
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
        HStack(spacing: 10) {
          ForgeIcon(systemName: "exclamationmark.triangle.fill", size: 11.5)
            .foregroundStyle(theme.semantic.decision.color)
          Text(problem)
            .font(.system(size: 12))
            .foregroundStyle(theme.ink.secondary.color)
            .textSelection(.enabled)
          Spacer(minLength: 8)
          Button(L10n.t("task.action.retry")) { Task { await refresh() } }
            .buttonStyle(.forgeSecondary)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(
          theme.surfaces.canvasRecessed.color,
          in: RoundedRectangle(cornerRadius: theme.radii.control, style: .continuous)
        )
      } else {
        ActivitySchedulesGridView(
          schedules: store.schedules,
          schedulesLoading: (store.schedulesReadLoading || store.schedulesActionLoading),
          onTrigger: { item in
            Task { await control(item, .trigger, owner) }
          },
          onToggle: { item in
            Task {
              await control(
                item, item.enabled ? .pause : .resume, owner)
            }
          })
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
}
