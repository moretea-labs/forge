import ForgeExtensionHost
import SwiftUI

struct BotInlineScheduleBody: View {
  let context: BotInlineCardContext

  @State private var busyScheduleId: String?
  @State private var notice: String?
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      if context.schedulesLoading && context.schedules.isEmpty {
        HStack(spacing: 8) {
          ProgressView().controlSize(.small)
          Text(L10n.t("activitySchedules.loading"))
            .font(.system(size: 12))
            .foregroundStyle(theme.ink.secondary.color)
        }
      } else if context.schedules.isEmpty {
        Text(L10n.t("botInlineCard.noSchedulesInProject"))
          .font(.system(size: 12.5))
          .foregroundStyle(theme.ink.secondary.color)
      } else {
        VStack(spacing: 6) {
          ForEach(context.schedules.prefix(5)) { schedule in
            HStack(spacing: 8) {
              VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                  Text(schedule.name)
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundStyle(theme.ink.primary.color)
                    .lineLimit(1)
                  ForgeMetaBadge(
                    text: schedule.enabled ? L10n.t("designSystem.status.running") : L10n.t("designSystem.status.paused"),
                    tone: schedule.enabled ? .positive : .neutral,
                    showDot: true
                  )
                }
                Text("\(schedule.trigger) · \(schedule.operation)")
                  .font(.system(size: 11))
                  .foregroundStyle(theme.ink.tertiary.color)
                  .lineLimit(1)
              }
              Spacer(minLength: 4)
              Button(schedule.enabled ? L10n.t("task.action.pause") : L10n.t("botInlineCard.resume")) {
                busyScheduleId = schedule.scheduleId
                Task {
                  let err = await context.onControlSchedule(
                    schedule, schedule.enabled ? .pause : .resume)
                  busyScheduleId = nil
                  if let err {
                    notice = err
                  } else {
                    context.onMarkResolved(
                      L10n.t(schedule.enabled ? "schedule.status.pausedNamed" : "schedule.status.resumedNamed", schedule.name))
                  }
                }
              }
              .buttonStyle(.forgeSecondary)
              .disabled(busyScheduleId != nil)

              Button(L10n.t("botInlineCard.run")) {
                busyScheduleId = schedule.scheduleId
                Task {
                  let err = await context.onControlSchedule(schedule, .trigger)
                  busyScheduleId = nil
                  if let err {
                    notice = err
                  } else {
                    context.onMarkResolved(L10n.t("botInlineCard.scheduleTriggered", "\(schedule.name)"))
                  }
                }
              }
              .buttonStyle(.forgeGhost)
              .disabled(busyScheduleId != nil || !schedule.enabled)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .background(
              theme.surfaces.canvasRecessed.color,
              in: RoundedRectangle(cornerRadius: 10, style: .continuous)
            )
          }
        }
      }

      if let notice {
        Text(notice)
          .font(.system(size: 11))
          .foregroundStyle(theme.ink.secondary.color)
      }

      HStack(spacing: 8) {
        Button(L10n.t("common.refresh")) {
          Task { await context.onRefreshSchedules() }
        }
        .buttonStyle(.forgeSecondary)

        Button(L10n.t("botInlineCard.openSchedulesPage")) {
          context.onOpenSchedules()
        }
        .buttonStyle(.forgePrimary)
      }
    }
    .task {
      if context.schedules.isEmpty {
        await context.onRefreshSchedules()
      }
    }
  }
}

struct BotInlineWorkflowBody: View {
  let context: BotInlineCardContext
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      if context.workflows.isEmpty {
        Text(L10n.t("botInlineCard.noWorkflowsAvailable"))
          .font(.system(size: 12.5))
          .foregroundStyle(theme.ink.secondary.color)
      } else {
        VStack(spacing: 6) {
          ForEach(context.workflows.prefix(5)) { wf in
            HStack(spacing: 8) {
              VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                  Text(wf.title ?? wf.workflowId)
                    .font(.system(size: 12.5, weight: .medium))
                    .foregroundStyle(theme.ink.primary.color)
                    .lineLimit(1)
                  ForgeMetaBadge(
                    text: "v\(wf.version)",
                    tone: wf.isActive ? .positive : .neutral
                  )
                }
                let subCount = wf.childWorkflowDependencies.count
                Text(
                  subCount > 0
                    ? L10n.t("botInlineCard.subWorkflowsHint", "\(subCount)")
                    : (wf.description ?? wf.workflowId)
                )
                .font(.system(size: 11))
                .foregroundStyle(theme.ink.tertiary.color)
                .lineLimit(1)
              }
              Spacer(minLength: 4)
              Button(L10n.t("botInlineCard.run")) {
                context.onRunWorkflowInBot(wf)
              }
              .buttonStyle(.forgeSecondary)

              Button(L10n.t("enum.workflowViewMode.canvas")) {
                context.onOpenWorkflow(wf.workflowId)
              }
              .buttonStyle(.forgeGhost)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 7)
            .background(
              theme.surfaces.canvasRecessed.color,
              in: RoundedRectangle(cornerRadius: 10, style: .continuous)
            )
          }
        }
      }

      Button(L10n.t("botInlineCard.openWorkflowCanvas")) {
        context.onOpenWorkflow(nil)
      }
      .buttonStyle(.forgePrimary)
    }
  }
}

struct BotInlineCredentialBody: View {
  let context: BotInlineCardContext
  @State private var togglingRef: String?
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      if context.managedCredentials.isEmpty {
        Text(L10n.t("botInlineCard.noManagedCredentials"))
          .font(.system(size: 12.5))
          .foregroundStyle(theme.ink.secondary.color)
      } else {
        VStack(spacing: 5) {
          ForEach(context.managedCredentials.prefix(5), id: \.credentialRef) { cred in
            HStack(spacing: 8) {
              VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                  Text(cred.label)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(theme.ink.primary.color)
                    .lineLimit(1)
                  ForgeMetaBadge(
                    text: cred.authorized ? L10n.t("botInlineCard.authorized") : L10n.t("botInlineCard.unauthorized"),
                    tone: cred.authorized ? .positive : .neutral,
                    showDot: true
                  )
                }
                Text(cred.endpoint)
                  .font(.system(size: 10.5, design: .monospaced))
                  .foregroundStyle(theme.ink.tertiary.color)
                  .lineLimit(1)
                  .truncationMode(.middle)
              }
              Spacer(minLength: 4)
              Button(cred.authorized ? L10n.t("botInlineCard.revoke") : L10n.t("botInlineCard.authorize")) {
                togglingRef = cred.credentialRef
                Task {
                  await context.onToggleCredentialAuth(cred.credentialRef, !cred.authorized)
                  togglingRef = nil
                  context.onMarkResolved(L10n.t(cred.authorized ? "credential.status.revokedNamed" : "credential.status.authorizedNamed", cred.label))
                }
              }
              .buttonStyle(.forgeSecondary)
              .disabled(togglingRef != nil)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(
              theme.surfaces.canvasRecessed.color,
              in: RoundedRectangle(cornerRadius: 10, style: .continuous)
            )
          }
        }
      }

      Button(L10n.t("botInlineCard.openCredentialsPanel")) { context.onOpenCredentialVault() }
        .buttonStyle(.forgePrimary)
    }
  }
}

struct BotInlineExtensionBody: View {
  let context: BotInlineCardContext
  @State private var busyId: String?
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      if context.extensions.isEmpty {
        Text(L10n.t("botInlineCard.noExtensionsInstalled"))
          .font(.system(size: 12.5))
          .foregroundStyle(theme.ink.secondary.color)
      } else {
        VStack(spacing: 5) {
          ForEach(context.extensions.prefix(5), id: \.id) { ext in
            HStack(spacing: 8) {
              VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                  Text(ext.title)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(theme.ink.primary.color)
                    .lineLimit(1)
                  ForgeMetaBadge(
                    text: "v\(ext.activeVersion)",
                    tone: ext.enabled ? .positive : .neutral
                  )
                }
                Text(ext.kind == .component ? L10n.t("botInlineCard.messageStreamComponents") : L10n.t("botInlineCard.embeddedSubsystems"))
                  .font(.system(size: 10.5))
                  .foregroundStyle(theme.ink.tertiary.color)
              }
              Spacer(minLength: 4)
              if ext.kind == .subsystem && ext.enabled {
                Button(L10n.t("extension.renderer.open")) {
                  ForgeWindowRouter.shared.openSubsystem(ext.id)
                }
                .buttonStyle(.forgePrimary)
              }
              Button(ext.enabled ? L10n.t("botInlineCard.disable") : L10n.t("activitySchedules.enable")) {
                busyId = ext.id
                Task {
                  await context.onToggleExtension(ext)
                  busyId = nil
                }
              }
              .buttonStyle(.forgeSecondary)
              .disabled(busyId != nil)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(
              theme.surfaces.canvasRecessed.color,
              in: RoundedRectangle(cornerRadius: 10, style: .continuous)
            )
          }
        }
      }

      Button(L10n.t("botInlineCard.openExtensionsCenter")) { context.onOpenExtensions() }
        .buttonStyle(.forgePrimary)
    }
  }
}

struct BotInlineUsageBody: View {
  let context: BotInlineCardContext
  @Environment(\.forgeTheme) private var theme

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 8) {
        statPill(title: L10n.t("botInlineCard.availableModels"), value: "\(context.modelOptions.count)")
        statPill(title: L10n.t("shell.context.workflow"), value: "\(context.workflows.count)")
        statPill(title: "Schedule", value: "\(context.schedules.count)")
        statPill(title: L10n.t("botInlineCard.extensions"), value: "\(context.extensions.count)")
      }
      Button(L10n.t("botInlineCard.viewDetailedUsage")) { context.onOpenUsage() }
        .buttonStyle(.forgePrimary)
    }
  }

  private func statPill(title: String, value: String) -> some View {
    VStack(alignment: .leading, spacing: 2) {
      Text(value)
        .font(.system(size: 14, weight: .semibold, design: .monospaced))
        .foregroundStyle(theme.ink.primary.color)
      Text(title)
        .font(.system(size: 10.5))
        .foregroundStyle(theme.ink.tertiary.color)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(.horizontal, 10)
    .padding(.vertical, 7)
    .background(
      theme.surfaces.canvasRecessed.color,
      in: RoundedRectangle(cornerRadius: 10, style: .continuous)
    )
  }
}
