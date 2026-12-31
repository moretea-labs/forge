import Foundation

/// Extensible registry of system-owned interactive cards rendered directly inside the Bot chat stream.
enum BotInlineCardKind: String, CaseIterable, Codable, Sendable {
  case providerSetup
  case modelSwitcher
  case appearanceAndButtonColor
  case credentialVault
  case autopilotControl
  case scheduleOverview
  case workflowCatalog
  case extensionCatalog
  case usageSummary

  var displayTitle: String {
    switch self {
    case .providerSetup: return L10n.t("bot.intent.configureProvider.fullTitle")
    case .modelSwitcher: return L10n.t("bot.intent.switchModel.subtitle")
    case .appearanceAndButtonColor: return L10n.t("bot.intent.appearance.fullTitle")
    case .credentialVault: return L10n.t("bot.intent.credentials.title")
    case .autopilotControl: return L10n.t("bot.intent.autopilot.fullTitle")
    case .scheduleOverview: return L10n.t("bot.intent.schedule.title")
    case .workflowCatalog: return L10n.t("bot.intent.workflows.title")
    case .extensionCatalog: return L10n.t("bot.intent.extensions.title")
    case .usageSummary: return L10n.t("bot.intent.usage.overviewTitle")
    }
  }

  var slashCommand: String {
    switch self {
    case .providerSetup: return "/provider"
    case .modelSwitcher: return "/model"
    case .appearanceAndButtonColor: return "/theme"
    case .credentialVault: return "/vault"
    case .autopilotControl: return "/autopilot"
    case .scheduleOverview: return "/schedule"
    case .workflowCatalog: return "/workflow"
    case .extensionCatalog: return "/extensions"
    case .usageSummary: return "/usage"
    }
  }
}

/// Built-in `/` instruction descriptor surfaced in `BotComposerPanel`.
struct BotSlashCommandSpec: Identifiable, Equatable, Sendable {
  let command: String
  let title: String
  let description: String
  let kind: BotInlineCardKind

  var id: String { command }
}

struct BotLocalIntentMatch: Equatable, Sendable {
  let kind: BotInlineCardKind
  let confidence: Double
  let matchedRule: String
  let isExplicitSlashCommand: Bool
}

/// Zero-latency local intent router for Bot mode.
/// HL-03: Only explicit `/instructions` (and explicit UI button actions) route deterministically
/// to local inline cards. Natural-language prompts are always passed to the model so analytical
/// or compound instructions are never swallowed by substring or length heuristics.
enum BotLocalIntentRouter {
  static let builtInCommands: [BotSlashCommandSpec] = [
    BotSlashCommandSpec(
      command: "/autopilot",
      title: L10n.t("bot.intent.autopilot.title"),
      description: L10n.t("bot.intent.autopilot.description"),
      kind: .autopilotControl
    ),
    BotSlashCommandSpec(
      command: "/model",
      title: L10n.t("bot.intent.switchModel.title"),
      description: L10n.t("bot.intent.switchModel.description"),
      kind: .modelSwitcher
    ),
    BotSlashCommandSpec(
      command: "/theme",
      title: L10n.t("bot.intent.appearance.title"),
      description: L10n.t("bot.intent.appearance.description"),
      kind: .appearanceAndButtonColor
    ),
    BotSlashCommandSpec(
      command: "/vault",
      title: L10n.t("bot.intent.credentials.title"),
      description: L10n.t("bot.intent.credentials.description"),
      kind: .credentialVault
    ),
    BotSlashCommandSpec(
      command: "/schedule",
      title: L10n.t("enum.automationTab.schedules"),
      description: L10n.t("bot.intent.schedule.description"),
      kind: .scheduleOverview
    ),
    BotSlashCommandSpec(
      command: "/workflow",
      title: L10n.t("shell.context.workflow"),
      description: L10n.t("bot.intent.workflows.description"),
      kind: .workflowCatalog
    ),
    BotSlashCommandSpec(
      command: "/provider",
      title: L10n.t("bot.intent.configureProvider.title"),
      description: L10n.t("bot.intent.configureProvider.description"),
      kind: .providerSetup
    ),
    BotSlashCommandSpec(
      command: "/browser", title: L10n.t("shell.context.builtinBrowser"),
      description: L10n.t("bot.intent.browser.description"), kind: .extensionCatalog),
    BotSlashCommandSpec(
      command: "/subs", title: L10n.t("bot.intent.subsystems.title"),
      description: L10n.t("bot.intent.subsystems.description"),
      kind: .extensionCatalog),
    BotSlashCommandSpec(
      command: "/extensions",
      title: L10n.t("bot.intent.extensions.title"),
      description: L10n.t("bot.intent.extensions.description"),
      kind: .extensionCatalog
    ),
    BotSlashCommandSpec(
      command: "/usage",
      title: L10n.t("bot.intent.usage.title"),
      description: L10n.t("bot.intent.usage.description"),
      kind: .usageSummary
    ),
  ]

  static func matchingSlashCommands(for draft: String) -> [BotSlashCommandSpec] {
    let trimmed = draft.trimmingCharacters(in: .whitespacesAndNewlines)
    guard trimmed.hasPrefix("/"), !trimmed.contains(" "), !trimmed.contains("\n") else {
      return []
    }
    let lower = trimmed.lowercased()
    if lower == "/" {
      return builtInCommands
    }
    return builtInCommands.filter {
      $0.command.lowercased().hasPrefix(lower)
        || $0.title.localizedCaseInsensitiveContains(String(lower.dropFirst()))
    }
  }

  static func match(
    _ input: String,
    habitStore: BotLocalIntentHabitStore = .shared
  ) -> BotLocalIntentMatch? {
    guard let candidate = rawMatch(input) else { return nil }
    if !candidate.isExplicitSlashCommand,
      habitStore.isSuppressed(prompt: input, matchedRule: candidate.matchedRule)
    {
      return nil
    }
    return candidate
  }

  private static func rawMatch(_ input: String) -> BotLocalIntentMatch? {
    let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    let lower = trimmed.lowercased()

    // Explicit slash commands only; natural language is always handled by the model (HL-03).
    guard lower.hasPrefix("/") else { return nil }
    let token = String(lower.split(whereSeparator: { $0.isWhitespace }).first ?? "")
    guard let spec = builtInCommands.first(where: { $0.command == token }) else {
      return nil
    }
    return BotLocalIntentMatch(
      kind: spec.kind,
      confidence: 1.0,
      matchedRule: "slash:\(spec.command)",
      isExplicitSlashCommand: true
    )
  }
}

/// Interactive system card item anchored into a specific Bot conversation thread.
struct BotInlineSystemItem: Identifiable, Codable, Equatable, Sendable {
  let id: String
  let threadId: String
  let afterMessageId: String?
  let userPrompt: String
  let kind: BotInlineCardKind
  let matchedRule: String
  let isExplicitSlashCommand: Bool
  let createdAt: Date
  var isBypassedToLLM: Bool = false
  var isCollapsed: Bool = false
  var resolvedSummary: String? = nil
  var retryPromptOnResolve: String? = nil
  var autoExpandForm: Bool = false
  var prefillOrigin: String? = nil
  var prefillAccount: String? = nil
}

extension NativeWorkspace {
  var hasConfiguredModelProvider: Bool {
    if codexChatgptStatus?.signedIn == true { return true }
    if selectedProvider == "codex_chatgpt" || localApiSettings?.defaultProvider == "codex_chatgpt" {
      return true
    }
    if localApiSettings?.profiles.contains(where: { $0.endpointReady }) == true { return true }
    return false
  }

  func ensureActiveThreadForBotInlineCard() -> String? {
    if let id = selectedThreadId, threads.contains(where: { $0.id == id }) {
      return id
    }
    newThread(botId: selectedBotId, switchToAgentPage: false)
    return selectedThreadId
  }

  func openInlineModelSwitcher(
    afterMessageId: String? = nil,
    retryPrompt: String? = nil
  ) {
    guard let id = ensureActiveThreadForBotInlineCard() else {
      ForgeWindowRouter.shared.openSettings(SettingsTab.models)
      return
    }
    _ = BotStreamStore.shared.appendLocalCard(
      threadId: id,
      afterMessageId: afterMessageId,
      userPrompt: "/model",
      match: BotLocalIntentMatch(
        kind: .modelSwitcher,
        confidence: 1.0,
        matchedRule: "action:modelSwitcher",
        isExplicitSlashCommand: true
      ),
      retryPromptOnResolve: retryPrompt
    )
  }

  func sendOrAppendInBot(modelOverride: String? = nil) async {
    let rawTrimmed = draft.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !rawTrimmed.isEmpty || !pendingImageURLs.isEmpty else { return }
    let quoted = composerState.quotedDecision
    let threadBusy = isSelectedThreadBusy
    if quoted == nil, pendingImageURLs.isEmpty, pendingContextPaths.isEmpty {
      if handleBrowserSlashCommand(rawTrimmed) { return }
      if !threadBusy, handleSubsSlashCommand(rawTrimmed) { return }
    }
    if !threadBusy {
      if quoted == nil,
        pendingImageURLs.isEmpty,
        pendingContextPaths.isEmpty,
        let localMatch = BotLocalIntentRouter.match(rawTrimmed),
        let id = selectedThreadId,
        let index = threads.firstIndex(where: { $0.id == id })
      {
        let afterMessageId = threads[index].messages.last?.id
        draft = ""
        BotStreamStore.shared.appendLocalCard(
          threadId: id,
          afterMessageId: afterMessageId,
          userPrompt: rawTrimmed,
          match: localMatch
        )
        return
      }
      if let quoted {
        composerState.clearQuotedDecision()
        draft = quoted.formattedPromptPrefix + rawTrimmed
      }
      await send(modelOverride: modelOverride)
      return
    }
    guard !rawTrimmed.isEmpty, let activeThreadId = selectedThreadId else {
      return
    }
    let targetBotId = threads.first(where: { $0.id == activeThreadId })?.botId ?? selectedBotId
    let composedFollowUp: String
    if let quoted {
      composerState.clearQuotedDecision()
      composedFollowUp = quoted.formattedPromptPrefix + rawTrimmed
    } else {
      composedFollowUp = rawTrimmed
    }
    draft = ""
    pendingBotFollowUps.append(
      BotFollowUpItem(botId: targetBotId, threadId: activeThreadId, text: composedFollowUp))
  }

  nonisolated static func shouldStartProjectlessThreadForQuickPrompt(
    thread: ChatThread?,
    checkoutIsAvailable: Bool,
    repoId: String?,
    checkoutId: String?,
    projectId: String?
  ) -> Bool {
    guard let thread else { return true }
    if thread.readOnly == true { return true }
    if !agentThreadMatchesContext(
      thread, repoId: repoId, checkoutId: checkoutId, projectId: projectId)
    {
      return true
    }
    if thread.repoId != nil && (thread.checkoutId == nil || !checkoutIsAvailable) {
      return true
    }
    return false
  }

  private func startProjectlessQuickThread(botId: String) {
    let item = ChatThread(
      botId: botId,
      repoId: nil,
      checkoutId: nil,
      projectId: nil,
      provider: selectedProvider,
      model: selectedApiModel.isEmpty ? nil : selectedApiModel
    )
    threads.insert(item, at: 0)
    loadedThreadIds.insert(item.id)
    dirtyThreadIds.insert(item.id)
    activateThreadContext(item, refreshProjectContext: false)
    error = nil
    persist()
  }

  private func createBackgroundProjectlessQuickThread(botId: String) -> String {
    let item = ChatThread(
      botId: botId,
      repoId: nil,
      checkoutId: nil,
      projectId: nil,
      provider: selectedProvider,
      model: selectedApiModel.isEmpty ? nil : selectedApiModel
    )
    threads.insert(item, at: 0)
    loadedThreadIds.insert(item.id)
    dirtyThreadIds.insert(item.id)
    error = nil
    persist()
    return item.id
  }

  /// Sends or appends a prompt directly into a Bot without overwriting the main composer draft.
  /// When `switchSelection` is false (e.g. pinned Spotlight), targets `botId`/`threadId` without
  /// mutating `selectedBotId` or `selectedThreadId` in the main window.
  /// Returns a user-visible block reason if sending could not start.
  @discardableResult
  func sendPromptInBot(
    _ rawPrompt: String,
    botId: String? = nil,
    threadId: String? = nil,
    switchSelection: Bool = true
  ) async -> String? {
    let trimmed = rawPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    let resolvedBotId = botId ?? selectedBotId
    if switchSelection && resolvedBotId != selectedBotId {
      selectBot(resolvedBotId)
    }
    let explicitThread =
      threadId.flatMap { id in
        threads.first(where: {
          $0.id == id && ($0.botId ?? ForgeBotProfile.defaultId) == resolvedBotId
        })
      }
    let targetThreadId: String? =
      switchSelection
      ? selectedThreadId
      : (explicitThread?.id
        ?? threads.first(where: {
          ($0.botId ?? ForgeBotProfile.defaultId) == resolvedBotId && $0.readOnly != true
        })?.id)
    let threadBusy = executionRegistry.isRunning(threadId: targetThreadId)
    if switchSelection && handleBrowserSlashCommand(trimmed) { return nil }
    if switchSelection && !threadBusy && handleSubsSlashCommand(trimmed) { return nil }
    if !threadBusy {
      let resolvedThreadId: String?
      if switchSelection {
        if Self.shouldStartProjectlessThreadForQuickPrompt(
          thread: thread,
          checkoutIsAvailable: checkoutIsAvailable,
          repoId: repoId,
          checkoutId: checkoutId,
          projectId: selectedProjectId
        ) {
          startProjectlessQuickThread(botId: resolvedBotId)
        }
        resolvedThreadId = selectedThreadId
      } else if let existingId = targetThreadId,
        let existing = threads.first(where: { $0.id == existingId }),
        existing.readOnly != true
      {
        resolvedThreadId = existingId
      } else {
        resolvedThreadId = createBackgroundProjectlessQuickThread(botId: resolvedBotId)
      }
      if let localMatch = BotLocalIntentRouter.match(trimmed),
        let id = resolvedThreadId,
        let index = threads.firstIndex(where: { $0.id == id })
      {
        let afterMessageId = threads[index].messages.last?.id
        BotStreamStore.shared.appendLocalCard(
          threadId: id,
          afterMessageId: afterMessageId,
          userPrompt: trimmed,
          match: localMatch
        )
        return nil
      }
      if let reason = agentSendBlockReason {
        self.error = reason
        if switchSelection && draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
          draft = trimmed
        }
        return reason
      }
      await send(
        promptOverride: trimmed,
        threadIdOverride: switchSelection ? nil : resolvedThreadId
      )
      return nil
    }
    guard let activeThreadId = targetThreadId else { return nil }
    let targetBotId = threads.first(where: { $0.id == activeThreadId })?.botId ?? resolvedBotId
    pendingBotFollowUps.append(
      BotFollowUpItem(botId: targetBotId, threadId: activeThreadId, text: trimmed))
    return nil
  }

  func bypassLocalIntentAndSend(_ item: BotInlineSystemItem) async {
    guard !isSelectedThreadBusy else { return }
    BotLocalIntentHabitStore.shared.recordBypass(
      prompt: item.userPrompt,
      matchedRule: item.matchedRule,
      isExplicitSlashCommand: item.isExplicitSlashCommand
    )
    BotStreamStore.shared.markBypassed(itemId: item.id, threadId: item.threadId)
    draft = item.userPrompt
    await send()
  }

  func drainNextBotFollowUpIfReady() async {
    guard !isSelectedThreadBusy,
      let threadId = selectedThreadId,
      let matchIndex = pendingBotFollowUps.firstIndex(where: {
        $0.botId == selectedBotId && $0.threadId == threadId
      })
    else { return }
    let next = pendingBotFollowUps.remove(at: matchIndex)
    let existing = draft.trimmingCharacters(in: .whitespacesAndNewlines)
    draft = existing.isEmpty ? next.text : "\(next.text)\n\(existing)"
    await send()
  }

  /// Drains the next queued follow-up for a specific `(botId, threadId)` pair (e.g. from pinned
  /// Spotlight or background surfaces) without mutating the main window's active selection.
  func drainNextBotFollowUpIfReady(
    botId: String,
    threadId: String?,
    switchSelection: Bool = false
  ) async {
    guard let next = executionRegistry.dequeueNextFollowUpIfIdle(botId: botId, threadId: threadId)
    else { return }
    await sendPromptInBot(
      next.text,
      botId: next.botId,
      threadId: next.threadId,
      switchSelection: switchSelection
    )
  }
}
