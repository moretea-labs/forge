import ForgeBrowserHost
import ForgeLocalization
import Foundation

/// Exposes all Forge Desktop client & system settings to Bots and the Controller
/// over the authenticated loopback JSON-RPC 2.0 server (`client-browser-host.json`),
/// so users can inspect or modify any setting via natural-language instructions.
@MainActor
final class ForgeClientSettingsRpcController {
  private weak var workspace: NativeWorkspace?
  private let appearanceStore: ForgeAppearanceStore

  init(workspace: NativeWorkspace, appearanceStore: ForgeAppearanceStore) {
    self.workspace = workspace
    self.appearanceStore = appearanceStore
  }

  func handle(method: String, params: [String: Any]) async throws -> Any? {
    switch method {
    case "settings.get_all":
      return await readAllSettings()
    case "settings.update":
      return try await applySettingsUpdate(params)
    case "settings.navigate":
      return applyNavigation(params)
    case "bot.open_inline_card":
      return applyOpenInlineCard(params)
    default:
      return nil
    }
  }

  func readAllSettings() async -> [String: Any] {
    let clientMode =
      UserDefaults.standard.string(forKey: "forge.v3.clientMode") ?? ForgeClientMode.bot.rawValue
    let showProjectsInSidebar = UserDefaults.standard.bool(forKey: "forge.v4.showProjectsInSidebar")
    let preferEmbeddedBrowser = UserDefaults.standard.bool(forKey: "forge.browser.preferClientWebView")
    let mascotStyle = ForgeMascotStore.shared.style.rawValue
    let routing = DetaillessRoutingPolicyStore.shared.policy

    var workspaceInfo: [String: Any] = [:]
    var accessMode = workspace?.repositoryAccessMode ?? "request"
    if let ws = workspace {
      if let repoId = ws.repoId, !repoId.isEmpty {
        workspaceInfo["repoId"] = repoId
        if let checkoutId = ws.checkoutId, !checkoutId.isEmpty {
          workspaceInfo["checkoutId"] = checkoutId
        }
        if let name = ws.semanticProject?.displayName ?? ws.project?.displayName {
          workspaceInfo["projectName"] = name
        }
        if let repoPayload = try? await ForgeBridge.request(
          "read_project_repository",
          ["repoId": repoId],
          bypassCache: true
        ) {
          workspaceInfo["isolationPolicy"] =
            ProjectCheckoutPolicyStrip.extractPolicyMode(from: repoPayload) ?? "current"
        }
        if let accessPayload = try? await ForgeBridge.request(
          "read_repository_access",
          ["repoId": repoId],
          bypassCache: true
        ), let mode = NativeWorkspace.repositoryAccessMode(accessPayload, repoId: repoId) {
          accessMode = mode
        }
      }
    }

    var routingDict: [String: Any] = [
      "selectionMode": routing.selectionMode.rawValue,
      "optimizeFor": routing.optimizeFor.rawValue,
      "selectedProvider": workspace?.selectedProvider ?? NSNull(),
    ]
    if let preferred = routing.preferredModelId { routingDict["preferredModelId"] = preferred }
    if let fallback = routing.fallbackModelId { routingDict["fallbackModelId"] = fallback }

    return [
      "ok": true,
      "clientMode": clientMode,
      "appearance": appearanceStore.mode.rawValue,
      "buttonColorPreset": appearanceStore.buttonColorPreset.rawValue,
      "language": ForgeLanguageStore.shared.language.rawValue,
      "showProjectsInSidebar": showProjectsInSidebar,
      "preferEmbeddedBrowser": preferEmbeddedBrowser,
      "mascotStyle": mascotStyle,
      "routing": routingDict,
      "activeWorkspace": workspaceInfo,
      "permissions": [
        "accessMode": accessMode
      ],
      "supportedMethods": [
        "settings.get_all", "settings.update", "settings.navigate", "bot.open_inline_card",
      ],
    ]
  }

  func applySettingsUpdate(_ params: [String: Any]) async throws -> [String: Any] {
    var updated: [String] = []

    if let rawMode = params["clientMode"] as? String,
      let mode = ForgeClientMode.allCases.first(where: {
        $0.rawValue.caseInsensitiveCompare(rawMode) == .orderedSame
      })
    {
      UserDefaults.standard.set(mode.rawValue, forKey: "forge.v3.clientMode")
      updated.append("clientMode")
    }

    if let rawAppearance = params["appearance"] as? String,
      let mode = ForgeAppearanceMode.allCases.first(where: {
        $0.rawValue.caseInsensitiveCompare(rawAppearance) == .orderedSame
      })
    {
      appearanceStore.mode = mode
      updated.append("appearance")
    }

    if let rawPreset = params["buttonColorPreset"] as? String,
      let preset = ForgeButtonColorPreset.allCases.first(where: {
        $0.rawValue.caseInsensitiveCompare(rawPreset) == .orderedSame
      })
    {
      appearanceStore.buttonColorPreset = preset
      updated.append("buttonColorPreset")
    }

    if let rawLang = params["language"] as? String,
      let lang = ForgeAppLanguage.allCases.first(where: {
        $0.rawValue.caseInsensitiveCompare(rawLang) == .orderedSame
      })
    {
      ForgeLanguageStore.shared.language = lang
      updated.append("language")
    }

    if let showProjects = params["showProjectsInSidebar"] as? Bool {
      UserDefaults.standard.set(showProjects, forKey: "forge.v4.showProjectsInSidebar")
      updated.append("showProjectsInSidebar")
    }

    if let preferEmbedded = params["preferEmbeddedBrowser"] as? Bool {
      UserDefaults.standard.set(preferEmbedded, forKey: "forge.browser.preferClientWebView")
      Self.persistEmbeddedBrowserPreference(preferEmbedded)
      updated.append("preferEmbeddedBrowser")
    }

    if let rawMascot = params["mascotStyle"] as? String,
      let style = ForgeBotMascotStyle.allCases.first(where: {
        $0.rawValue.caseInsensitiveCompare(rawMascot) == .orderedSame
          || $0.title.caseInsensitiveCompare(rawMascot) == .orderedSame
      })
    {
      ForgeMascotStore.shared.style = style
      updated.append("mascotStyle")
    }

    var policy = DetaillessRoutingPolicyStore.shared.policy
    var routingChanged = false
    if let rawSelection = params["routingSelectionMode"] as? String,
      let mode = DetaillessRoutingSelectionMode(rawValue: rawSelection.lowercased())
    {
      policy.selectionMode = mode
      routingChanged = true
      updated.append("routingSelectionMode")
    }
    if let rawOptimize = params["routingOptimizeFor"] as? String,
      let target = DetaillessAutoOptimizeTarget(rawValue: rawOptimize.lowercased())
    {
      policy.optimizeFor = target
      routingChanged = true
      updated.append("routingOptimizeFor")
    }
    if let preferred = params["preferredModelId"] as? String {
      policy.preferredModelId = preferred.isEmpty ? nil : preferred
      routingChanged = true
      updated.append("preferredModelId")
    }
    if let fallback = params["fallbackModelId"] as? String {
      policy.fallbackModelId = fallback.isEmpty ? nil : fallback
      routingChanged = true
      updated.append("fallbackModelId")
    }
    if routingChanged {
      DetaillessRoutingPolicyStore.shared.policy = policy
    }

    if let provider = params["provider"] as? String, !provider.isEmpty, let ws = workspace {
      ws.selectThreadProvider(provider)
      updated.append("provider")
    }

    if let rawIsolation = params["isolationPolicy"] as? String {
      let normalized = rawIsolation.lowercased() == "canonical" ? "current" : rawIsolation.lowercased()
      guard ["current", "adaptive", "isolated"].contains(normalized) else {
        throw ForgeBrowserError.unsupportedAction("Invalid isolationPolicy: \(rawIsolation)")
      }
      let targetRepoId = (params["repoId"] as? String) ?? workspace?.repoId
      let targetCheckoutId = (params["checkoutId"] as? String) ?? workspace?.checkoutId
      guard let repoId = targetRepoId, !repoId.isEmpty,
        let checkoutId = targetCheckoutId, !checkoutId.isEmpty
      else {
        throw ForgeBrowserError.unsupportedAction("No active repository checkout for isolationPolicy")
      }
      _ = try await ForgeBridge.request(
        "set_repository_checkout_policy",
        [
          "repoId": repoId,
          "checkoutId": checkoutId,
          "checkoutPolicy": normalized,
        ]
      )
      updated.append("isolationPolicy")
    }

    if let rawAccess = params["accessMode"] as? String {
      guard let normalized = Self.normalizeAccessMode(rawAccess) else {
        throw ForgeBrowserError.unsupportedAction("Invalid accessMode: \(rawAccess)")
      }
      let targetRepoId = (params["repoId"] as? String) ?? workspace?.repoId
      guard let repoId = targetRepoId, !repoId.isEmpty else {
        throw ForgeBrowserError.unsupportedAction("No active repository for accessMode")
      }
      if let ws = workspace, ws.repoId == repoId {
        let applied = await ws.setRepositoryAccessMode(normalized)
        guard applied else {
          throw ForgeBrowserError.unsupportedAction(
            ws.error ?? "Failed to update repository accessMode"
          )
        }
      } else {
        _ = try await ForgeBridge.request(
          "set_repository_access",
          [
            "repoId": repoId,
            "mode": normalized,
          ]
        )
      }
      updated.append("accessMode")
    }

    var snapshot = await readAllSettings()
    snapshot["updated"] = updated
    return snapshot
  }

  nonisolated static func normalizeAccessMode(_ raw: String) -> String? {
    switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
    case "ask", "request":
      return "request"
    case "full_access":
      return "full_access"
    default:
      return nil
    }
  }

  private static func persistEmbeddedBrowserPreference(_ enabled: Bool) {
    Task.detached(priority: .utility) {
      let url = FileManager.default.homeDirectoryForCurrentUser
        .appendingPathComponent(".forge/runtime/client-browser-preference.json")
      try? FileManager.default.createDirectory(
        at: url.deletingLastPathComponent(),
        withIntermediateDirectories: true
      )
      if let data = try? JSONSerialization.data(withJSONObject: ["preferClientWebView": enabled]) {
        try? data.write(to: url, options: .atomic)
      }
    }
  }

  private func applyNavigation(_ params: [String: Any]) -> [String: Any] {
    if let rawSettingsTab = params["settingsTab"] as? String,
      let tab = SettingsTab(rawValue: rawSettingsTab)
    {
      ForgeWindowRouter.shared.openSettings(tab)
      return ["ok": true, "navigated": "settings:\(tab.rawValue)"]
    }
    if let rawDest = params["destination"] as? String,
      let dest = DetaillessDestination(rawValue: rawDest)
    {
      ForgeWindowRouter.shared.navigate(to: dest)
      return ["ok": true, "navigated": dest.rawValue]
    }
    if let browserAction = params["browserAction"] as? String {
      switch browserAction.lowercased() {
      case "toggle":
        ForgeWindowRouter.shared.send(.toggleBrowserSplit)
      case "full":
        ForgeWindowRouter.shared.navigate(to: .browser)
      case "open":
        ForgeWindowRouter.shared.openBrowserPane(
          ForgeBrowserPaneRequest(action: .open, url: params["url"] as? String)
        )
      case "close":
        ForgeWindowRouter.shared.openBrowserPane(ForgeBrowserPaneRequest(action: .close))
      default:
        return ["ok": false, "error": "UNKNOWN_BROWSER_ACTION"]
      }
      return ["ok": true, "navigated": "browser:\(browserAction)"]
    }
    return ["ok": false, "error": "MISSING_NAVIGATION_TARGET"]
  }

  private func applyOpenInlineCard(_ params: [String: Any]) -> [String: Any] {
    guard let ws = workspace else {
      return ["ok": false, "error": "WORKSPACE_UNAVAILABLE"]
    }
    let rawKind = (params["kind"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let kind: BotInlineCardKind?
    if let exact = BotInlineCardKind(rawValue: rawKind) {
      kind = exact
    } else {
      switch rawKind.lowercased() {
      case "vault", "credential", "credentials", "password", "local_vault":
        kind = .credentialVault
      case "autopilot", "auto", "autopilotcontrol":
        kind = .autopilotControl
      case "model", "models":
        kind = .modelSwitcher
      case "provider":
        kind = .providerSetup
      case "theme", "appearance":
        kind = .appearanceAndButtonColor
      case "schedule", "schedules":
        kind = .scheduleOverview
      case "workflow", "workflows":
        kind = .workflowCatalog
      case "extension", "extensions", "plugins":
        kind = .extensionCatalog
      case "usage":
        kind = .usageSummary
      default:
        kind = nil
      }
    }
    guard let resolvedKind = kind else {
      return ["ok": false, "error": "INVALID_INLINE_CARD_KIND"]
    }
    guard let threadId = ws.ensureActiveThreadForBotInlineCard() else {
      return ["ok": false, "error": "NO_ACTIVE_THREAD"]
    }
    let autoExpand = params["autoExpandForm"] as? Bool ?? (resolvedKind == .credentialVault)
    let origin = (params["origin"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
    let account = (params["account"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
    let afterMessageId = ws.thread?.messages.last?.id
    let card = BotStreamStore.shared.appendLocalCard(
      threadId: threadId,
      afterMessageId: afterMessageId,
      userPrompt: resolvedKind.slashCommand,
      match: BotLocalIntentMatch(
        kind: resolvedKind,
        confidence: 1.0,
        matchedRule: "rpc:bot.open_inline_card",
        isExplicitSlashCommand: false
      ),
      autoExpandForm: autoExpand,
      prefillOrigin: (origin?.isEmpty == false) ? origin : nil,
      prefillAccount: (account?.isEmpty == false) ? account : nil
    )
    return [
      "ok": true,
      "cardId": card.id,
      "kind": resolvedKind.rawValue,
      "autoExpandForm": autoExpand,
    ]
  }

  /// Concise runtime capability hint injected into Bot turns so natural-language
  /// instructions can inspect or modify any Forge system setting via loopback JSON-RPC.
  static func runtimeCapabilityHint() -> String? {
    guard ForgeBrowserStore.shared.rpcPort != nil else { return nil }
    return """
    [Forge Client Settings RPC]
    You can read or modify any Forge desktop setting, open native inline cards in the Bot stream, or navigate pages directly via the local authenticated JSON-RPC 2.0 server. Read JSON keys "endpoint" and "token" from ~/.forge/runtime/client-browser-host.json and POST JSON-RPC 2.0 to <endpoint> with header "Authorization: Bearer <token>":
    - settings.get_all: returns current clientMode, appearance, buttonColorPreset, language, showProjectsInSidebar, preferEmbeddedBrowser, mascotStyle, routing, activeWorkspace (including isolationPolicy), and permissions (accessMode: "request"|"full_access").
    - settings.update: accepts any subset of { clientMode: "bot"|"agent", appearance: "system"|"light"|"dark", buttonColorPreset: "monochrome"|"cobalt"|"emerald"|"violet"|"amber"|"rose"|"custom", language: "system"|"zh-Hans"|"en", showProjectsInSidebar: bool, preferEmbeddedBrowser: bool, mascotStyle: string, routingSelectionMode: "auto"|"preference"|"strict_pin", routingOptimizeFor: "balanced"|"quality"|"speed"|"cost", preferredModelId: string, fallbackModelId: string, provider: string, isolationPolicy: "current"|"adaptive"|"isolated", accessMode: "request"|"full_access" }.
    - settings.navigate: accepts { destination: "bot"|"requirements"|"workflows"|"project"|"browser"|"knowledge"|"plugins"|"settings", settingsTab?: string, browserAction?: "toggle"|"full"|"open"|"close", url?: string }.
    - bot.open_inline_card: opens a native interactive card directly inside the current Bot chat stream. Accepts { kind: "autopilotControl"|"credentialVault"|"modelSwitcher"|"providerSetup"|"appearanceAndButtonColor"|"scheduleOverview"|"workflowCatalog"|"extensionCatalog"|"usageSummary", autoExpandForm?: bool, origin?: string, account?: string }.
    SECURITY RULE: Whenever the user asks in natural language to save, update, or enter a website account/password or API secret, NEVER ask them to type plaintext passwords into chat — call bot.open_inline_card with { "kind": "credentialVault", "autoExpandForm": true, "origin": <site if known>, "account": <account if known> } so the native macOS Keychain SecureField form appears inline in the Bot stream, and tell them to enter the password directly inside that card.
    VAULT UNLOCK RULE: Whenever a browser autofill or login tool returns FORGE_VAULT_LOCAL_UNLOCK_REQUIRED, call bot.open_inline_card with { "kind": "credentialVault", "autoExpandForm": false } so the user can unlock the Local Encrypted Vault inline in one click without leaving chat, then continue once unlocked.
    When the user asks in natural language to inspect or change any Forge setting (including workspace isolation policy, theme, language, mode, model routing, or permissions), call this RPC directly and report the confirmed result.
    """
  }
}
