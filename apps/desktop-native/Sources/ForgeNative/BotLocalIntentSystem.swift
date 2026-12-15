import Foundation

/// Extensible registry of system-owned interactive cards rendered directly inside the Bot chat stream.
enum BotInlineCardKind: String, CaseIterable, Codable, Sendable {
  case providerSetup
  case modelSwitcher
  case appearanceAndButtonColor
  case credentialVault
  case scheduleOverview
  case workflowCatalog
  case extensionCatalog
  case usageSummary

  var displayTitle: String {
    switch self {
    case .providerSetup: return "配置模型 Provider"
    case .modelSwitcher: return "切换当前模型"
    case .appearanceAndButtonColor: return "外观与主按钮配色"
    case .credentialVault: return "凭据管理"
    case .scheduleOverview: return "定时任务 (Schedule)"
    case .workflowCatalog: return "工作流画布与目录"
    case .extensionCatalog: return "扩展与组件库"
    case .usageSummary: return "用量与路由概览"
    }
  }

  var slashCommand: String {
    switch self {
    case .providerSetup: return "/provider"
    case .modelSwitcher: return "/model"
    case .appearanceAndButtonColor: return "/theme"
    case .credentialVault: return "/vault"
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
/// Intercepts explicit `/instructions` and high-confidence natural language system requests
/// before hitting remote LLM APIs, while preserving an explicit bypass path for misrecognitions.
enum BotLocalIntentRouter {
  static let builtInCommands: [BotSlashCommandSpec] = [
    BotSlashCommandSpec(
      command: "/model",
      title: "切换模型",
      description: "在消息流中直接切换当前会话模型或 Provider",
      kind: .modelSwitcher
    ),
    BotSlashCommandSpec(
      command: "/theme",
      title: "外观与按钮配色",
      description: "调整全局主按钮颜色与明暗外观",
      kind: .appearanceAndButtonColor
    ),
    BotSlashCommandSpec(
      command: "/vault",
      title: "凭据管理",
      description: "查看、登记或管理受管凭据连接",
      kind: .credentialVault
    ),
    BotSlashCommandSpec(
      command: "/schedule",
      title: "定时任务",
      description: "查看或管理 Schedule 定时自动化任务",
      kind: .scheduleOverview
    ),
    BotSlashCommandSpec(
      command: "/workflow",
      title: "工作流",
      description: "查看工作流列表或打开画布流程图",
      kind: .workflowCatalog
    ),
    BotSlashCommandSpec(
      command: "/provider",
      title: "配置 Provider",
      description: "在消息流中直接配置 API 或 Codex 模型连接",
      kind: .providerSetup
    ),
    BotSlashCommandSpec(
      command: "/browser", title: "内置浏览器",
      description: "右侧打开浏览器，支持 /browser <网址|搜索|new|close|full|read>", kind: .extensionCatalog),
    BotSlashCommandSpec(
      command: "/subs", title: "打开子系统", description: "输入 /subs 或 /subs(名称) 快速打开已启用子系统",
      kind: .extensionCatalog),
    BotSlashCommandSpec(
      command: "/extensions",
      title: "扩展与组件库",
      description: "查看已安装组件与子系统，并支持快捷启停",
      kind: .extensionCatalog
    ),
    BotSlashCommandSpec(
      command: "/usage",
      title: "用量与路由",
      description: "查看当前会话模型路由与近期用量概况",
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

    // 1. Explicit slash commands
    if lower.hasPrefix("/") {
      let token = String(lower.split(whereSeparator: { $0.isWhitespace }).first ?? "")
      if let spec = builtInCommands.first(where: { $0.command == token }) {
        return BotLocalIntentMatch(
          kind: spec.kind,
          confidence: 1.0,
          matchedRule: "slash:\(spec.command)",
          isExplicitSlashCommand: true
        )
      }
      return nil
    }

    // 2. Natural-language local intent patterns (keep concise & high-precision)
    // Skip very long multi-sentence prompts to avoid intercepting complex coding/writing requests.
    guard trimmed.count <= 48 else { return nil }

    let modelPatterns = [
      "切换模型", "换个模型", "换模型", "改模型", "选择模型", "用哪个模型",
      "switch model", "change model", "select model",
    ]
    if let hit = modelPatterns.first(where: { lower.contains($0) }) {
      return BotLocalIntentMatch(
        kind: .modelSwitcher,
        confidence: 0.92,
        matchedRule: "nl:\(hit)",
        isExplicitSlashCommand: false
      )
    }

    let providerPatterns = [
      "配置provider", "配置 provider", "设置provider", "连接模型", "配置api", "配置 api",
      "配置模型", "设置模型", "添加模型", "添加provider", "新增模型",
      "setup provider", "configure provider", "configure model", "setup model",
    ]
    if let hit = providerPatterns.first(where: { lower.contains($0) }) {
      return BotLocalIntentMatch(
        kind: .providerSetup,
        confidence: 0.90,
        matchedRule: "nl:\(hit)",
        isExplicitSlashCommand: false
      )
    }

    let themePatterns = [
      "按钮颜色", "换个颜色", "主题颜色", "改按钮", "切换主题", "外观设置",
      "button color", "change theme",
    ]
    if let hit = themePatterns.first(where: { lower.contains($0) }) {
      return BotLocalIntentMatch(
        kind: .appearanceAndButtonColor,
        confidence: 0.88,
        matchedRule: "nl:\(hit)",
        isExplicitSlashCommand: false
      )
    }

    let vaultPatterns = [
      "打开凭据", "凭据管理", "管理凭据", "查看密钥", "管理密钥", "credential vault",
    ]
    if let hit = vaultPatterns.first(where: { lower.contains($0) }) {
      return BotLocalIntentMatch(
        kind: .credentialVault,
        confidence: 0.90,
        matchedRule: "nl:\(hit)",
        isExplicitSlashCommand: false
      )
    }

    let schedulePatterns = [
      "查看定时任务", "看定时任务", "打开定时任务", "查看schedule", "看下schedule", "定时任务列表",
    ]
    if let hit = schedulePatterns.first(where: { lower.contains($0) }) {
      return BotLocalIntentMatch(
        kind: .scheduleOverview,
        confidence: 0.88,
        matchedRule: "nl:\(hit)",
        isExplicitSlashCommand: false
      )
    }

    let workflowPatterns = [
      "查看工作流", "打开工作流", "看工作流", "工作流画布", "工作流流程图",
    ]
    if let hit = workflowPatterns.first(where: { lower.contains($0) }) {
      return BotLocalIntentMatch(
        kind: .workflowCatalog,
        confidence: 0.86,
        matchedRule: "nl:\(hit)",
        isExplicitSlashCommand: false
      )
    }

    let extensionPatterns = [
      "查看组件", "组件库", "查看扩展", "扩展库", "查看子系统", "已安装组件",
    ]
    if let hit = extensionPatterns.first(where: { lower.contains($0) }) {
      return BotLocalIntentMatch(
        kind: .extensionCatalog,
        confidence: 0.86,
        matchedRule: "nl:\(hit)",
        isExplicitSlashCommand: false
      )
    }

    let usagePatterns = [
      "查看用量", "用量统计", "token用量", "消费统计", "花了多少",
    ]
    if let hit = usagePatterns.first(where: { lower.contains($0) }) {
      return BotLocalIntentMatch(
        kind: .usageSummary,
        confidence: 0.85,
        matchedRule: "nl:\(hit)",
        isExplicitSlashCommand: false
      )
    }

    return nil
  }
}

/// Interactive system card item anchored into a specific Bot conversation thread.
struct BotInlineSystemItem: Identifiable, Equatable, Sendable {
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
}

extension NativeWorkspace {
  var hasConfiguredModelProvider: Bool {
    if codexChatgptStatus?.signedIn == true { return true }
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
      NotificationCenter.default.post(name: .forgeOpenSettingsTab, object: SettingsTab.models)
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

  func sendOrAppendInBot() async {
    let trimmed = draft.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty || !pendingImageURLs.isEmpty else { return }
    if pendingImageURLs.isEmpty, pendingContextPaths.isEmpty {
      if handleBrowserSlashCommand(trimmed) { return }
      if !busy, handleSubsSlashCommand(trimmed) { return }
    }
    if !busy {
      if pendingImageURLs.isEmpty,
        pendingContextPaths.isEmpty,
        let localMatch = BotLocalIntentRouter.match(trimmed),
        let id = selectedThreadId,
        let index = threads.firstIndex(where: { $0.id == id })
      {
        let userMessage = ChatMessage(role: "user", text: trimmed)
        threads[index].messages.append(userMessage)
        if threads[index].title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
          threads[index].title = String(trimmed.prefix(32))
        }
        persist()
        draft = ""
        BotStreamStore.shared.appendLocalCard(
          threadId: id,
          afterMessageId: userMessage.id,
          userPrompt: trimmed,
          match: localMatch
        )
        return
      }
      await send()
      return
    }
    guard !trimmed.isEmpty, let activeThreadId = activeConversationId ?? selectedThreadId else {
      return
    }
    let targetBotId = threads.first(where: { $0.id == activeThreadId })?.botId ?? selectedBotId
    draft = ""
    pendingBotFollowUps.append(
      BotFollowUpItem(botId: targetBotId, threadId: activeThreadId, text: trimmed))
  }

  func bypassLocalIntentAndSend(_ item: BotInlineSystemItem) async {
    guard !busy else { return }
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
    guard !busy,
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
}
