import ForgeExtensionHost
import SwiftUI

struct BotInlineScheduleBody: View {
  let context: BotInlineCardContext

  @State private var busyScheduleId: String?
  @State private var showAllSchedules = false
  @State private var notice: String?
  @Environment(\.forgeTheme) private var theme

  private static let collapsedScheduleLimit = 5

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
        let visibleSchedules =
          showAllSchedules
          ? context.schedules
          : Array(context.schedules.prefix(Self.collapsedScheduleLimit))
        VStack(spacing: 6) {
          ForEach(visibleSchedules) { schedule in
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
        if context.schedules.count > Self.collapsedScheduleLimit {
          BotInlineExpandToggle(
            isExpanded: showAllSchedules,
            totalCount: context.schedules.count
          ) {
            showAllSchedules.toggle()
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
        .buttonStyle(.forgeGhost)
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
  @State private var showAllWorkflows = false
  @Environment(\.forgeTheme) private var theme

  private static let collapsedWorkflowLimit = 5

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      if context.workflowsLoading && context.workflows.isEmpty {
        HStack(spacing: 8) {
          ProgressView().controlSize(.small)
          Text(L10n.t("common.loading"))
            .font(.system(size: 12))
            .foregroundStyle(theme.ink.secondary.color)
        }
      } else if context.workflows.isEmpty {
        Text(L10n.t("botInlineCard.noWorkflowsAvailable"))
          .font(.system(size: 12.5))
          .foregroundStyle(theme.ink.secondary.color)
      } else {
        let visibleWorkflows =
          showAllWorkflows
          ? context.workflows
          : Array(context.workflows.prefix(Self.collapsedWorkflowLimit))
        VStack(spacing: 6) {
          ForEach(visibleWorkflows) { wf in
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
                    : (wf.localizedDescription ?? wf.workflowId)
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
        if context.workflows.count > Self.collapsedWorkflowLimit {
          BotInlineExpandToggle(
            isExpanded: showAllWorkflows,
            totalCount: context.workflows.count
          ) {
            showAllWorkflows.toggle()
          }
        }
      }

      HStack(spacing: 8) {
        Button(L10n.t("common.refresh")) {
          Task { await context.onRefreshWorkflows() }
        }
        .buttonStyle(.forgeSecondary)
        .disabled(context.workflowsLoading)

        Button(L10n.t("botInlineCard.openWorkflowCanvas")) {
          context.onOpenWorkflow(nil)
        }
        .buttonStyle(.forgeGhost)
      }
    }
    .task {
      if context.workflows.isEmpty {
        await context.onRefreshWorkflows()
      }
    }
  }
}

struct BotInlineCredentialBody: View {
  let item: BotInlineSystemItem
  let context: BotInlineCardContext
  @State private var togglingRef: String?
  @State private var showAddForm: Bool
  @State private var originInput: String
  @State private var accountInput: String
  @State private var secretInput = ""
  @State private var authorizeOnSave = true
  @State private var savingEntry = false
  @State private var showAllLocalVaultEntries = false
  @State private var showAllManagedCredentials = false
  @State private var localFeedback: String?
  @Environment(\.forgeTheme) private var theme

  private static let collapsedLocalVaultEntryLimit = 4
  private static let collapsedManagedCredentialLimit = 5

  init(item: BotInlineSystemItem, context: BotInlineCardContext) {
    self.item = item
    self.context = context
    self._showAddForm = State(initialValue: item.autoExpandForm)
    let initialOrigin = item.prefillOrigin.map(Self.normalizeVaultOrigin) ?? ""
    self._originInput = State(initialValue: initialOrigin)
    self._accountInput = State(initialValue: item.prefillAccount ?? "")
  }

  nonisolated static func normalizeVaultOrigin(_ raw: String) -> String {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return "" }
    let candidate = trimmed.contains("://") ? trimmed : "https://\(trimmed)"
    guard let components = URLComponents(string: candidate),
      let scheme = components.scheme?.lowercased(),
      (scheme == "https" || scheme == "http"),
      let host = components.host?.lowercased(),
      !host.isEmpty
    else {
      return trimmed
    }
    if let port = components.port,
      !((scheme == "https" && port == 443) || (scheme == "http" && port == 80))
    {
      return "\(scheme)://\(host):\(port)"
    }
    return "\(scheme)://\(host)"
  }

  private var isVaultUnlocked: Bool {
    context.localVaultStatus?.unlocked == true
  }

  private var isVaultAttached: Bool {
    context.localVaultStatus?.nativeOwnerAttached == true
  }

  private var vaultStatusText: String {
    guard let status = context.localVaultStatus else {
      return context.localVaultLoading
        ? L10n.t("settings.localVault.checkingStatus")
        : L10n.t("settings.localVault.disconnected")
    }
    if status.unlocked { return L10n.t("settings.localVault.unlocked") }
    if status.nativeOwnerAttached { return L10n.t("settings.localVault.locked") }
    return L10n.t("settings.localVault.disconnected")
  }

  private var vaultStatusTone: ForgeNeutralTone {
    guard let status = context.localVaultStatus else { return .neutral }
    if status.unlocked { return .positive }
    if status.nativeOwnerAttached { return .caution }
    return .neutral
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      // 1. Local Encrypted Vault (Website accounts / passwords — zero chat plaintext)
      VStack(alignment: .leading, spacing: 6) {
        HStack(spacing: 6) {
          Text(L10n.t("bot.vault.localVaultTitle"))
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(theme.ink.primary.color)
          ForgeMetaBadge(
            text: vaultStatusText,
            tone: vaultStatusTone,
            showDot: true
          )
          if let keychainLabel = context.localVaultStatus?.keychainLabel, !keychainLabel.isEmpty {
            ForgeMetaBadge(text: keychainLabel, tone: .neutral)
          }
          Spacer(minLength: 4)
          if isVaultAttached {
            Button(isVaultUnlocked ? L10n.t("bot.vault.actionLock") : L10n.t("bot.vault.actionUnlock")) {
              Task {
                if isVaultUnlocked {
                  await context.onLockLocalVault()
                } else {
                  await context.onUnlockLocalVault()
                }
              }
            }
            .buttonStyle(.forgeSecondary)
            .disabled(context.localVaultLoading)
          } else {
            Button(L10n.t("settings.localVault.refreshStatus")) {
              Task { await context.onRefreshLocalVault() }
            }
            .buttonStyle(.forgeGhost)
            .disabled(context.localVaultLoading)
          }

          Button(showAddForm ? L10n.t("bot.vault.toggleCollapseForm") : L10n.t("bot.vault.toggleAddSecure")) {
            showAddForm.toggle()
            localFeedback = nil
          }
          .buttonStyle(.forgePrimary(size: .sm))
          .accessibilityIdentifier("bot.vault.toggleAddForm")
        }

        if showAddForm {
          VStack(alignment: .leading, spacing: 6) {
            Text(L10n.t("bot.vault.zeroPlaintextHint"))
              .font(.system(size: 10.5))
              .foregroundStyle(theme.ink.tertiary.color)

            TextField(L10n.t("bot.vault.originPlaceholder"), text: $originInput)
              .textFieldStyle(.plain)
              .font(.system(size: 12))
              .padding(.horizontal, 9)
              .padding(.vertical, 6)
              .background(
                theme.surfaces.input.color,
                in: RoundedRectangle(cornerRadius: 8, style: .continuous)
              )
              .accessibilityIdentifier("bot.vault.originField")

            TextField(L10n.t("bot.vault.accountPlaceholder"), text: $accountInput)
              .textFieldStyle(.plain)
              .font(.system(size: 12))
              .padding(.horizontal, 9)
              .padding(.vertical, 6)
              .background(
                theme.surfaces.input.color,
                in: RoundedRectangle(cornerRadius: 8, style: .continuous)
              )
              .accessibilityIdentifier("bot.vault.accountField")

            SecureField(L10n.t("bot.vault.secretPlaceholder"), text: $secretInput)
              .textFieldStyle(.plain)
              .font(.system(size: 12))
              .padding(.horizontal, 9)
              .padding(.vertical, 6)
              .background(
                theme.surfaces.input.color,
                in: RoundedRectangle(cornerRadius: 8, style: .continuous)
              )
              .accessibilityIdentifier("bot.vault.secretField")

            Toggle(L10n.t("bot.vault.authorizeAutofillToggle"), isOn: $authorizeOnSave)
              .toggleStyle(.switch)
              .controlSize(.mini)
              .font(.system(size: 11.5))
              .foregroundStyle(theme.ink.secondary.color)

            HStack(spacing: 8) {
              Button(savingEntry ? L10n.t("bot.vault.saving") : L10n.t("bot.vault.saveToVault")) {
                let origin = Self.normalizeVaultOrigin(originInput)
                originInput = origin
                let account = accountInput.trimmingCharacters(in: .whitespacesAndNewlines)
                let secret = secretInput
                guard !origin.isEmpty, !account.isEmpty, !secret.isEmpty else {
                  localFeedback = L10n.t("bot.vault.missingFieldsError")
                  return
                }
                submitVaultEntry(origin: origin, account: account, secret: secret, isVaultUnlocked: isVaultUnlocked)
              }
              .buttonStyle(.forgePrimary(size: .sm))
              .disabled(savingEntry || context.localVaultLoading)
              .accessibilityIdentifier("bot.vault.saveEntryButton")

              Button(L10n.t("common.cancel")) {
                secretInput = ""
                showAddForm = false
                localFeedback = nil
              }
              .buttonStyle(.forgeGhost)
            }
          }
          .padding(10)
          .background(
            theme.surfaces.canvasRecessed.color,
            in: RoundedRectangle(cornerRadius: 10, style: .continuous)
          )
        }

        if let feedback = localFeedback ?? context.localVaultError ?? context.localVaultNotice,
          !feedback.isEmpty
        {
          Text(feedback)
            .font(.system(size: 11))
            .foregroundStyle(
              context.localVaultError != nil
                ? theme.semantic.decision.color : theme.semantic.delivered.color)
        }

        if !context.localVaultEntries.isEmpty {
          let visibleLocalVaultEntries =
            showAllLocalVaultEntries
            ? context.localVaultEntries
            : Array(context.localVaultEntries.prefix(Self.collapsedLocalVaultEntryLimit))
          VStack(spacing: 4) {
            ForEach(visibleLocalVaultEntries) { entry in
              HStack(spacing: 8) {
                VStack(alignment: .leading, spacing: 1) {
                  Text(entry.origin)
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(theme.ink.primary.color)
                    .lineLimit(1)
                  Text(entry.account)
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(theme.ink.tertiary.color)
                    .lineLimit(1)
                }
                Spacer(minLength: 4)
                ForgeMetaBadge(text: entry.kindLabel, tone: .neutral)
              }
              .padding(.horizontal, 10)
              .padding(.vertical, 5)
              .background(
                theme.surfaces.canvasRecessed.color,
                in: RoundedRectangle(cornerRadius: 8, style: .continuous)
              )
            }
          }
          if context.localVaultEntries.count > Self.collapsedLocalVaultEntryLimit {
            BotInlineExpandToggle(
              isExpanded: showAllLocalVaultEntries,
              totalCount: context.localVaultEntries.count
            ) {
              showAllLocalVaultEntries.toggle()
            }
          }
        }
      }

      // 2. Managed API Credentials
      if !context.managedCredentials.isEmpty {
        Divider().opacity(0.4)
        let visibleManagedCredentials =
          showAllManagedCredentials
          ? context.managedCredentials
          : Array(context.managedCredentials.prefix(Self.collapsedManagedCredentialLimit))
        VStack(spacing: 5) {
          ForEach(visibleManagedCredentials, id: \.credentialRef) { cred in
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
        if context.managedCredentials.count > Self.collapsedManagedCredentialLimit {
          BotInlineExpandToggle(
            isExpanded: showAllManagedCredentials,
            totalCount: context.managedCredentials.count
          ) {
            showAllManagedCredentials.toggle()
          }
        }
      } else if context.localVaultEntries.isEmpty {
        Text(L10n.t("botInlineCard.noManagedCredentials"))
          .font(.system(size: 12))
          .foregroundStyle(theme.ink.tertiary.color)
      }

      Button(L10n.t("botInlineCard.openCredentialsPanel")) { context.onOpenCredentialVault() }
        .buttonStyle(.forgeGhost)
    }
    .task {
      await context.onRefreshLocalVault()
    }
  }
  private func submitVaultEntry(origin: String, account: String, secret: String, isVaultUnlocked: Bool) {
    savingEntry = true
    localFeedback = nil
    Task {
      if !isVaultUnlocked {
        await context.onUnlockLocalVault()
      }
      let ok = await context.onSaveLocalVaultEntry(
        origin, account, "password", secret, authorizeOnSave)
      savingEntry = false
      if ok {
        secretInput = ""
        showAddForm = false
        localFeedback = L10n.t("bot.vault.savedLocalFeedback", origin, account)
        context.onMarkResolved(L10n.t("bot.vault.savedResolvedSummary", origin, account))
      } else {
        localFeedback = context.localVaultError ?? L10n.t("bot.vault.saveFailedFallback")
      }
    }
  }
}

struct BotInlineExtensionBody: View {
  let context: BotInlineCardContext
  @State private var busyId: String?
  @State private var showAllExtensions = false
  @Environment(\.forgeTheme) private var theme

  private static let collapsedExtensionLimit = 5

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      if context.extensions.isEmpty {
        Text(L10n.t("botInlineCard.noExtensionsInstalled"))
          .font(.system(size: 12.5))
          .foregroundStyle(theme.ink.secondary.color)
      } else {
        let visibleExtensions =
          showAllExtensions
          ? context.extensions
          : Array(context.extensions.prefix(Self.collapsedExtensionLimit))
        VStack(spacing: 5) {
          ForEach(visibleExtensions, id: \.id) { ext in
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
        if context.extensions.count > Self.collapsedExtensionLimit {
          BotInlineExpandToggle(
            isExpanded: showAllExtensions,
            totalCount: context.extensions.count
          ) {
            showAllExtensions.toggle()
          }
        }
      }

      Button(L10n.t("botInlineCard.openExtensionsCenter")) { context.onOpenExtensions() }
        .buttonStyle(.forgeGhost)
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
        statPill(title: L10n.t("activitySchedules.scheduledTasks"), value: "\(context.schedules.count)")
        statPill(title: L10n.t("botInlineCard.extensions"), value: "\(context.extensions.count)")
      }
      Button(L10n.t("botInlineCard.viewDetailedUsage")) { context.onOpenUsage() }
        .buttonStyle(.forgeSecondary)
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
