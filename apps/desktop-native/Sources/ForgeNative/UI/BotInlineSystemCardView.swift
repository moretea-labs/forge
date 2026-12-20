import ForgeExtensionHost
import SwiftUI

struct BotModelRouteOption: Identifiable, Equatable {
  let id: String
  let providerId: String
  let title: String
  let subtitle: String
  let isActive: Bool
  let cooldownSeconds: Int?
}

struct BotAutopilotTaskRow: Identifiable {
  let requirementId: String
  let title: String
  let taskStatus: String?
  let autopilot: AutopilotStatusDetail?
  var id: String { requirementId }
}

struct BotInlineCardContext {
  let botName: String
  let mascotStyle: ForgeBotMascotStyle
  let hasConfiguredProvider: Bool
  let modelOptions: [BotModelRouteOption]
  let codexStatus: CodexChatgptStatus?
  let managedCredentials: [ManagedApiCredentialDetail]
  let localVaultStatus: LocalVaultStatusSnapshot?
  let localVaultEntries: [LocalVaultEntryItem]
  let localVaultLoading: Bool
  let localVaultError: String?
  let localVaultNotice: String?
  let schedules: [ProjectScheduleDetail]
  let schedulesLoading: Bool
  let workflows: [WorkflowCatalogItem]
  let workflowsLoading: Bool
  let extensions: [ForgeExtensionRegistryEntry]
  let hasActiveCheckout: Bool
  let autopilotTasks: [BotAutopilotTaskRow]
  let autopilotLoading: Bool
  let autopilotError: String?
  let onSelectModelRoute: (BotModelRouteOption) -> Void
  let onSaveQuickProvider: (String, String, String, String, String?) async -> String?
  let onCheckCodexStatus: () async -> Void
  let onLoginCodex: () async -> String?
  let onTestProvider: (String) async -> String?
  let onOpenSettingsModels: () -> Void
  let onOpenCredentialVault: () -> Void
  let onToggleCredentialAuth: (String, Bool) async -> Void
  let onRefreshLocalVault: () async -> Void
  let onUnlockLocalVault: () async -> Void
  let onLockLocalVault: () async -> Void
  let onSaveLocalVaultEntry: (String, String, String, String, Bool) async -> Bool
  let onControlSchedule: (ProjectScheduleDetail, ProjectScheduleAction) async -> String?
  let onRefreshSchedules: () async -> Void
  let onOpenSchedules: () -> Void
  let onRefreshWorkflows: () async -> Void
  let onOpenWorkflow: (String?) -> Void
  let onRunWorkflowInBot: (WorkflowCatalogItem) -> Void
  let onToggleExtension: (ForgeExtensionRegistryEntry) async -> Void
  let onOpenExtensions: () -> Void
  let onOpenUsage: () -> Void
  let onRefreshAutopilot: () async -> Void
  let onControlAutopilot: (String, String) async -> String?
  let onOpenModelSwitcherInline: () -> Void
  let onOpenTasksPage: () -> Void
  let onBypassToLLM: () -> Void
  let onReopen: () -> Void
  let onCollapse: () -> Void
  let onDismiss: () -> Void
  let onMarkResolved: (String) -> Void
  let onRetryWithNewModel: ((String) -> Void)?
}

/// Extensible system-owned interactive card rendered inline inside the Bot chat stream.
/// Visually distinguished from LLM replies via a local-action mascot badge and paired with
/// a side misrecognition escape bubble so users can always forward the prompt to the LLM.
struct BotInlineSystemCardView: View {
  let item: BotInlineSystemItem
  let showAvatar: Bool
  let context: BotInlineCardContext

  @Environment(\.forgeTheme) private var theme
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  private var showsBypassAction: Bool {
    !item.isExplicitSlashCommand
      && !item.matchedRule.hasPrefix("slash:")
      && !item.matchedRule.hasPrefix("hero:")
      && !item.matchedRule.hasPrefix("action:")
      && !item.matchedRule.hasPrefix("rpc:")
  }

  private var isCollapsedResolved: Bool {
    item.resolvedSummary != nil && item.isCollapsed && !item.isBypassedToLLM
  }

  var body: some View {
    HStack(alignment: .top, spacing: 12) {
      if showAvatar {
        ForgeBotMascotView(
          state: item.isBypassedToLLM ? .idle : (isCollapsedResolved ? .completed : .localAction),
          overrideStyle: context.mascotStyle,
          scale: 0.35
        )
        .frame(width: 34, height: 34)
        .padding(.top, 2)
      } else {
        Color.clear.frame(width: 34, height: 1)
      }

      VStack(alignment: .leading, spacing: 8) {
        if item.isBypassedToLLM {
          HStack(spacing: 6) {
            ForgeIcon(.cornerDownRight, size: 11.5)
              .foregroundStyle(theme.ink.tertiary.color)
            Text(L10n.t("botSystemCard.handedOffToModel"))
              .font(.system(size: 12))
              .foregroundStyle(theme.ink.tertiary.color)
          }
          .padding(.horizontal, 12)
          .padding(.vertical, 7)
          .background(theme.surfaces.controlSecondary.color.opacity(0.45), in: Capsule())
        } else if isCollapsedResolved, let summary = item.resolvedSummary {
          HStack(spacing: 8) {
            ForgeIcon(.checkCircle, size: 13)
              .foregroundStyle(theme.semantic.delivered.color)
            Text(summary)
              .font(.system(size: 12.5, weight: .medium))
              .foregroundStyle(theme.ink.primary.color)
              .lineLimit(1)
            if let retryPrompt = item.retryPromptOnResolve,
              let onRetry = context.onRetryWithNewModel
            {
              Button(L10n.t("botSystemCard.continueWithNewModel")) {
                onRetry(retryPrompt)
              }
              .buttonStyle(.forgePrimary)
            }
            Button(L10n.t("botSystemCard.adjustAgain")) {
              withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
                context.onReopen()
              }
            }
            .buttonStyle(.forgeGhost)
            .accessibilityIdentifier("bot.localCard.reopen")
          }
          .padding(.horizontal, 12)
          .padding(.vertical, 7)
          .background(theme.surfaces.cardElevated.color, in: Capsule())
          .overlay(Capsule().strokeBorder(theme.strokes.hairline.color, lineWidth: 0.75))
          .transition(.opacity.combined(with: .scale(scale: 0.98, anchor: .leading)))
        } else {
          if showAvatar {
            HStack(spacing: 6) {
              Text(context.botName)
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(theme.ink.tertiary.color)
              ForgeMetaBadge(text: L10n.t("botSystemCard.localDirect"), tone: .accent, showDot: true)
                .help(L10n.t("botSystemCard.localInstantResponse"))
            }
          }

          HStack(alignment: .bottom, spacing: 10) {
            VStack(alignment: .leading, spacing: 10) {
              HStack(spacing: 6) {
                Text(item.kind.displayTitle)
                  .font(.system(size: 12.5, weight: .semibold))
                  .foregroundStyle(theme.ink.primary.color)
                if !showAvatar {
                  ForgeMetaBadge(text: L10n.t("botSystemCard.localDirect"), tone: .accent, showDot: true)
                    .help(L10n.t("botSystemCard.localInstantResponse"))
                }
                Spacer(minLength: 4)
                if item.resolvedSummary != nil {
                  Button(L10n.t("designSystem.action.collapse")) {
                    withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
                      context.onCollapse()
                    }
                  }
                  .buttonStyle(.forgeGhost)
                }
                Button {
                  withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
                    context.onDismiss()
                  }
                } label: {
                  ForgeIcon(.x, size: 11)
                    .foregroundStyle(theme.ink.tertiary.color)
                    .frame(width: 22, height: 22)
                    .forgeHoverFill(cornerRadius: 6)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("bot.localCard.dismiss")
              }
              cardBody
            }
            .frame(maxWidth: 460, alignment: .leading)
            .padding(14)
            .background(
              theme.surfaces.cardElevated.color,
              in: RoundedRectangle(cornerRadius: 16, style: .continuous)
            )
            .overlay(
              RoundedRectangle(cornerRadius: 16, style: .continuous)
                .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.75)
            )

            if showsBypassAction {
              Button {
                withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
                  context.onBypassToLLM()
                }
              } label: {
                HStack(spacing: 5) {
                  ForgeIcon(.sparkles, size: 11)
                    .foregroundStyle(theme.semantic.accent.color)
                  Text(L10n.t("botSystemCard.rethink"))
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(theme.ink.secondary.color)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 7)
                .background(
                  theme.surfaces.controlSecondary.color.opacity(0.65),
                  in: Capsule()
                )
                .overlay(
                  Capsule()
                    .strokeBorder(theme.strokes.hairline.color, lineWidth: 0.5)
                )
              }
              .buttonStyle(.plain)
              .help(L10n.t("botSystemCard.intentMismatchTooltip"))
              .accessibilityIdentifier("bot.localCard.bypass")
            }
          }
        }
      }
      .animation(reduceMotion ? nil : ForgeTheme.interactiveSpring, value: item.isCollapsed)
      .animation(reduceMotion ? nil : ForgeTheme.interactiveSpring, value: item.isBypassedToLLM)
      Spacer(minLength: 0)
    }
  }

  @ViewBuilder
  private var cardBody: some View {
    switch item.kind {
    case .modelSwitcher:
      BotInlineModelSwitcherBody(item: item, context: context)
    case .providerSetup:
      BotInlineProviderSetupBody(item: item, context: context)
    case .appearanceAndButtonColor:
      BotInlineAppearanceBody(onMarkResolved: context.onMarkResolved)
    case .credentialVault:
      BotInlineCredentialBody(item: item, context: context)
    case .scheduleOverview:
      BotInlineScheduleBody(context: context)
    case .workflowCatalog:
      BotInlineWorkflowBody(context: context)
    case .extensionCatalog:
      BotInlineExtensionBody(context: context)
    case .usageSummary:
      BotInlineUsageBody(context: context)
    case .autopilotControl:
      BotInlineAutopilotBody(context: context)
    }
  }
}

@MainActor
extension NativeWorkspace {
  func inlineCardContext(for item: BotInlineSystemItem) -> BotInlineCardContext {
    let model = self
    let profiles = model.localApiSettings?.profiles ?? []
    var options: [BotModelRouteOption] = profiles.map { profile in
      BotModelRouteOption(
        id: profile.providerId,
        providerId: profile.providerId,
        title: profile.label.isEmpty ? profile.model : profile.label,
        subtitle: profile.model,
        isActive: model.selectedProvider == profile.providerId,
        cooldownSeconds: ModelStabilityRouter.shared.cooldownRemainingSeconds(
          for: profile.providerId)
      )
    }
    if model.codexChatgptStatus?.signedIn == true {
      options.append(
        BotModelRouteOption(
          id: "codex_chatgpt",
          providerId: "codex_chatgpt",
          title: "ChatGPT · Codex",
          subtitle: L10n.t("botProviderSetup.codexOAuthSession"),
          isActive: model.selectedProvider == "codex_chatgpt",
          cooldownSeconds: ModelStabilityRouter.shared.cooldownRemainingSeconds(
            for: "codex_chatgpt")
        )
      )
    }

    let autopilotRows = BotInlineAutopilotBody.buildTaskRows(
      records: model.records,
      statuses: model.planningAutopilotStatuses
    )

    return BotInlineCardContext(
      botName: model.activeBot.name,
      mascotStyle: model.activeBotMascotStyle,
      hasConfiguredProvider: model.hasConfiguredModelProvider,
      modelOptions: options,
      codexStatus: model.codexChatgptStatus,
      managedCredentials: model.managedApiCredentials,
      localVaultStatus: model.localVaultStatus,
      localVaultEntries: model.localVaultEntries,
      localVaultLoading: model.localVaultLoading,
      localVaultError: model.localVaultError,
      localVaultNotice: model.localVaultNotice,
      schedules: model.schedules,
      schedulesLoading: model.schedulesReadLoading,
      workflows: model.workflowCatalog,
      workflowsLoading: model.governanceStore.loading,
      extensions: model.extensionHost.entries,
      hasActiveCheckout: model.repoId != nil && model.checkoutId != nil,
      autopilotTasks: autopilotRows,
      autopilotLoading: model.autopilotLoading,
      autopilotError: model.planningAutopilotStatusError,
      onSelectModelRoute: { option in
        Task { _ = await model.selectDefaultProvider(option.providerId) }
        BotStreamStore.shared.markResolved(
          itemId: item.id,
          threadId: item.threadId,
          summary: L10n.t("botSystemCard.switchedToModel", "\(option.title)", "\(option.subtitle)")
        )
      },
      onSaveQuickProvider: { label, endpoint, modelId, apiProtocol, credRef in
        let existing = model.localApiSettings?.profiles ?? []
        let slug = label.lowercased().replacingOccurrences(of: " ", with: "-")
        let id = "quick-\(slug.isEmpty ? "api" : slug)-\(Int(Date().timeIntervalSince1970) % 10000)"
        let newProfile = ApiProviderProfileDetail(
          id: id,
          providerId: "api:\(id)",
          label: label,
          endpoint: endpoint,
          model: modelId,
          apiProtocol: apiProtocol,
          credentialRef: credRef,
          hasKey: credRef != nil,
          endpointReady: true
        )
        let ok = await model.saveLocalApiSettings(
          defaultProvider: newProfile.providerId,
          profiles: existing + [newProfile]
        )
        if ok {
          model.selectThreadProvider(newProfile.providerId)
          BotStreamStore.shared.markResolved(
            itemId: item.id,
            threadId: item.threadId,
            summary: L10n.t("botSystemCard.configuredAndEnabled", "\(label)", "\(modelId)")
          )
          return nil
        }
        return model.error ?? L10n.t("botSystemCard.saveModelConfigFailed")
      },
      onCheckCodexStatus: {
        _ = await model.refreshCodexChatgptStatus()
      },
      onLoginCodex: {
        do {
          try await model.loginCodexChatgpt()
          if model.codexChatgptStatus?.signedIn == true {
            _ = await model.selectDefaultProvider("codex_chatgpt")
            BotStreamStore.shared.markResolved(
              itemId: item.id,
              threadId: item.threadId,
              summary: L10n.t("botSystemCard.codexSignedInEnabled")
            )
            return nil
          }
          return L10n.t("botSystemCard.loginStatusUnconfirmed")
        } catch {
          return L10n.t("botSystemCard.loginFailed", "\(error.localizedDescription)")
        }
      },
      onTestProvider: { providerId in
        do {
          if providerId == "codex_chatgpt" {
            try await model.testCodexChatgpt()
          } else {
            try await model.testSavedApiProfile(providerId: providerId)
          }
          ModelStabilityRouter.shared.recordSuccess(providerId: providerId)
          return nil
        } catch {
          return L10n.t("botSystemCard.probeFailed", "\(error.localizedDescription)")
        }
      },
      onOpenSettingsModels: {
        ForgeWindowRouter.shared.openSettings(SettingsTab.models)
      },
      onOpenCredentialVault: {
        ForgeWindowRouter.shared.send(.openCredentialVault)
      },
      onToggleCredentialAuth: { ref, authorized in
        _ = await model.setManagedApiCredentialAuthorization(ref, authorized: authorized)
      },
      onRefreshLocalVault: {
        await model.loadLocalVaultState()
      },
      onUnlockLocalVault: {
        await model.unlockLocalVault(ttlMinutes: 60)
      },
      onLockLocalVault: {
        await model.lockLocalVault()
      },
      onSaveLocalVaultEntry: { origin, account, kind, secret, authorize in
        await model.upsertLocalVaultEntry(
          origin: origin, account: account, kind: kind, secret: secret, authorize: authorize)
      },
      onControlSchedule: { schedule, action in
        await model.controlScheduleForBot(schedule, action: action)
      },
      onRefreshSchedules: {
        await model.refreshSchedulesForBot()
      },
      onOpenSchedules: {
        ForgeWindowRouter.shared.openAutomation(AutomationTab.schedules)
      },
      onRefreshWorkflows: {
        await model.loadWorkflowGovernance()
      },
      onOpenWorkflow: { workflowId in
        if let workflowId, !workflowId.isEmpty {
          ForgeWindowRouter.shared.openWorkflowCanvas(workflowId: workflowId)
        } else {
          ForgeWindowRouter.shared.navigate(to: DetaillessDestination.workflows)
        }
      },
      onRunWorkflowInBot: { wf in
        let title = wf.title ?? wf.workflowId
        BotStreamStore.shared.markResolved(
          itemId: item.id, threadId: item.threadId, summary: L10n.t("botSystemCard.workflowStarted", "\(title)")
        )
        model.draft = L10n.t("botSystemCard.runWorkflowPrompt", "\(title)", "\(wf.workflowId)")
        Task { await model.sendOrAppendInBot() }
      },
      onToggleExtension: { entry in
        if let err = await model.toggleExtensionEnabledForBot(entry) {
          model.error = err
        } else {
          let stateLabel = entry.enabled ? L10n.t("enum.workflowFilterTab.inactive") : L10n.t("enum.workflowFilterTab.active")
          BotStreamStore.shared.markResolved(
            itemId: item.id, threadId: item.threadId, summary: L10n.t("botSystemCard.extensionAction", "\(stateLabel)", "\(entry.title)")
          )
        }
      },
      onOpenExtensions: {
        ForgeWindowRouter.shared.navigate(to: DetaillessDestination.plugins)
      },
      onOpenUsage: {
        ForgeWindowRouter.shared.openSettings(.usage)
      },
      onRefreshAutopilot: {
        if model.records.filter({ $0.kind == .requirement }).isEmpty,
          let loaded = try? await model.readPlanningRecords(
            projectId: model.selectedProjectId,
            repoId: model.repoId
          )
        {
          model.records = loaded
        }
        await model.refreshPlanningAutopilotStatuses()
      },
      onControlAutopilot: { requirementId, operation in
        let ok = await model.executeAutopilotAction(requirementId: requirementId, operation: operation)
        return ok ? nil : (model.error ?? L10n.t("workspace.autopilot.resultUnconfirmed"))
      },
      onOpenModelSwitcherInline: {
        _ = BotStreamStore.shared.appendLocalCard(
          threadId: item.threadId,
          afterMessageId: item.afterMessageId,
          userPrompt: "/model",
          match: BotLocalIntentMatch(
            kind: .modelSwitcher,
            confidence: 1.0,
            matchedRule: "action:autopilot_switch_model",
            isExplicitSlashCommand: true
          )
        )
      },
      onOpenTasksPage: {
        ForgeWindowRouter.shared.navigate(to: DetaillessDestination.requirements)
      },
      onBypassToLLM: {
        Task { await model.bypassLocalIntentAndSend(item) }
      },
      onReopen: {
        BotStreamStore.shared.reopenCard(itemId: item.id, threadId: item.threadId)
      },
      onCollapse: {
        BotStreamStore.shared.collapseCard(itemId: item.id, threadId: item.threadId)
      },
      onDismiss: {
        BotStreamStore.shared.dismissCard(itemId: item.id, threadId: item.threadId)
      },
      onMarkResolved: { summary in
        BotStreamStore.shared.markResolved(
          itemId: item.id, threadId: item.threadId, summary: summary)
      },
      onRetryWithNewModel: { retryPrompt in
        model.draft = retryPrompt
        Task { await model.sendOrAppendInBot() }
      }
    )
  }
}
