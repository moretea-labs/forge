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

struct BotInlineCardContext {
  let mascotStyle: ForgeBotMascotStyle
  let hasConfiguredProvider: Bool
  let modelOptions: [BotModelRouteOption]
  let codexStatus: CodexChatgptStatus?
  let managedCredentials: [ManagedApiCredentialDetail]
  let schedules: [ProjectScheduleDetail]
  let schedulesLoading: Bool
  let workflows: [WorkflowCatalogItem]
  let extensions: [ForgeExtensionRegistryEntry]
  let onSelectModelRoute: (BotModelRouteOption) -> Void
  let onSaveQuickProvider: (String, String, String, String, String?) async -> String?
  let onCheckCodexStatus: () async -> Void
  let onLoginCodex: () async -> String?
  let onTestProvider: (String) async -> String?
  let onOpenSettingsModels: () -> Void
  let onOpenCredentialVault: () -> Void
  let onToggleCredentialAuth: (String, Bool) async -> Void
  let onControlSchedule: (ProjectScheduleDetail, ProjectScheduleAction) async -> String?
  let onRefreshSchedules: () async -> Void
  let onOpenSchedules: () -> Void
  let onOpenWorkflow: (String?) -> Void
  let onRunWorkflowInBot: (WorkflowCatalogItem) -> Void
  let onToggleExtension: (ForgeExtensionRegistryEntry) async -> Void
  let onOpenExtensions: () -> Void
  let onOpenUsage: () -> Void
  let onBypassToLLM: () -> Void
  let onReopen: () -> Void
  let onCollapse: () -> Void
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
    !item.matchedRule.hasPrefix("hero:") && !item.matchedRule.hasPrefix("action:")
  }

  private var isCollapsedResolved: Bool {
    item.resolvedSummary != nil && item.isCollapsed && !item.isBypassedToLLM
  }

  var body: some View {
    HStack(alignment: .top, spacing: 12) {
      if showAvatar {
        ZStack(alignment: .bottomTrailing) {
          ForgeBotMascotView(
            state: item.isBypassedToLLM ? .idle : (isCollapsedResolved ? .completed : .localAction),
            overrideStyle: context.mascotStyle,
            scale: 0.35
          )
          .frame(width: 34, height: 34)

          Circle()
            .fill(
              isCollapsedResolved ? theme.semantic.delivered.color : theme.semantic.accent.color
            )
            .frame(width: 14, height: 14)
            .overlay {
              ForgeIcon(isCollapsedResolved ? .check : .zap, size: 8)
                .foregroundStyle(theme.semantic.primaryButtonForeground.color)
            }
            .overlay(Circle().strokeBorder(theme.surfaces.warmCanvas.color, lineWidth: 1.5))
        }
        .padding(.top, 2)
      } else {
        Color.clear.frame(width: 34, height: 1)
      }

      VStack(alignment: .leading, spacing: 8) {
        if item.isBypassedToLLM {
          HStack(spacing: 6) {
            ForgeIcon(.cornerDownRight, size: 11.5)
              .foregroundStyle(theme.ink.tertiary.color)
            Text("已转交模型重新理解")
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
              Button("用新模型继续") {
                onRetry(retryPrompt)
              }
              .buttonStyle(.forgePrimary)
            }
            Button("再次调整") {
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
          HStack(spacing: 6) {
            Text(item.kind.displayTitle)
              .font(.system(size: 12, weight: .semibold))
              .foregroundStyle(theme.ink.secondary.color)
            ForgeMetaBadge(text: "本地直出", tone: .accent, showDot: true)
              .help("未请求大模型，在本地即时响应")
            if item.resolvedSummary != nil {
              Button("收起") {
                withAnimation(reduceMotion ? nil : ForgeTheme.interactiveSpring) {
                  context.onCollapse()
                }
              }
              .buttonStyle(.forgeGhost)
            }
          }

          HStack(alignment: .bottom, spacing: 10) {
            cardBody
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
                  Text("再想想")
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
              .help("意图误判？点此转交真实模型回复，本地识别会记住你的偏好")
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
      BotInlineCredentialBody(context: context)
    case .scheduleOverview:
      BotInlineScheduleBody(context: context)
    case .workflowCatalog:
      BotInlineWorkflowBody(context: context)
    case .extensionCatalog:
      BotInlineExtensionBody(context: context)
    case .usageSummary:
      BotInlineUsageBody(context: context)
    }
  }
}

extension BotChatView {
  func inlineCardContext(for item: BotInlineSystemItem) -> BotInlineCardContext {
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
          subtitle: "Codex OAuth 会话",
          isActive: model.selectedProvider == "codex_chatgpt",
          cooldownSeconds: ModelStabilityRouter.shared.cooldownRemainingSeconds(
            for: "codex_chatgpt")
        )
      )
    }

    return BotInlineCardContext(
      mascotStyle: model.activeBotMascotStyle,
      hasConfiguredProvider: model.hasConfiguredModelProvider,
      modelOptions: options,
      codexStatus: model.codexChatgptStatus,
      managedCredentials: model.managedApiCredentials,
      schedules: model.schedules,
      schedulesLoading: model.schedulesReadLoading,
      workflows: model.workflowCatalog,
      extensions: model.extensionHost.entries,
      onSelectModelRoute: { option in
        model.selectThreadProvider(option.providerId)
        BotStreamStore.shared.markResolved(
          itemId: item.id,
          threadId: item.threadId,
          summary: "已切换至 \(option.title)（\(option.subtitle)）"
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
            summary: "已配置并启用 \(label)（\(modelId)）"
          )
          return nil
        }
        return model.error ?? "保存模型配置失败，请检查 Endpoint 或凭据。"
      },
      onCheckCodexStatus: {
        await model.refreshCodexChatgptStatus()
      },
      onLoginCodex: {
        do {
          try await model.loginCodexChatgpt()
          if model.codexChatgptStatus?.signedIn == true {
            model.selectThreadProvider("codex_chatgpt")
            BotStreamStore.shared.markResolved(
              itemId: item.id,
              threadId: item.threadId,
              summary: "已登录并启用 ChatGPT · Codex"
            )
            return nil
          }
          return "未能确认登录态，请重试或前往设置检查。"
        } catch {
          return "登录失败：\(error.localizedDescription)"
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
          return "探测失败：\(error.localizedDescription)"
        }
      },
      onOpenSettingsModels: {
        NotificationCenter.default.post(name: .forgeOpenSettingsTab, object: SettingsTab.models)
      },
      onOpenCredentialVault: {
        NotificationCenter.default.post(name: .forgeOpenCredentialVault, object: nil)
      },
      onToggleCredentialAuth: { ref, authorized in
        _ = await model.setManagedApiCredentialAuthorization(ref, authorized: authorized)
      },
      onControlSchedule: { schedule, action in
        await model.controlScheduleForBot(schedule, action: action)
      },
      onRefreshSchedules: {
        await model.refreshSchedulesForBot()
      },
      onOpenSchedules: {
        NotificationCenter.default.post(
          name: .forgeOpenAutomationTab, object: AutomationTab.schedules)
      },
      onOpenWorkflow: { workflowId in
        if let workflowId, !workflowId.isEmpty {
          NotificationCenter.default.post(name: .forgeOpenWorkflowCanvas, object: workflowId)
        } else {
          NotificationCenter.default.post(
            name: .forgeNavigateDestination, object: DetaillessDestination.workflows)
        }
      },
      onRunWorkflowInBot: { wf in
        let title = wf.title ?? wf.workflowId
        BotStreamStore.shared.markResolved(
          itemId: item.id, threadId: item.threadId, summary: "已发起工作流「\(title)」"
        )
        model.draft = "请帮我执行工作流「\(title)」（\(wf.workflowId)），如需要参数请先向我确认。"
        Task { await model.sendOrAppendInBot() }
      },
      onToggleExtension: { entry in
        if let err = await model.toggleExtensionEnabledForBot(entry) {
          model.error = err
        } else {
          let stateLabel = entry.enabled ? "已停用" : "已启用"
          BotStreamStore.shared.markResolved(
            itemId: item.id, threadId: item.threadId, summary: "\(stateLabel)扩展「\(entry.title)」"
          )
        }
      },
      onOpenExtensions: {
        NotificationCenter.default.post(
          name: .forgeNavigateDestination, object: DetaillessDestination.plugins)
      },
      onOpenUsage: {
        NotificationCenter.default.post(
          name: .forgeNavigateDestination, object: DetaillessDestination.usage)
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
