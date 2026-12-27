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
    // Validate all supplied fields before mutating any state so invalid payloads fail closed atomically.
    var validatedClientMode: ForgeClientMode?
    if let rawMode = params["clientMode"] as? String {
      let trimmed = rawMode.trimmingCharacters(in: .whitespacesAndNewlines)
      guard
        let mode = ForgeClientMode.allCases.first(where: {
          $0.rawValue.caseInsensitiveCompare(trimmed) == .orderedSame
        })
      else {
        throw ForgeBrowserError.unsupportedAction("Invalid clientMode: \(rawMode)")
      }
      validatedClientMode = mode
    }

    var validatedAppearance: ForgeAppearanceMode?
    if let rawAppearance = params["appearance"] as? String {
      let trimmed = rawAppearance.trimmingCharacters(in: .whitespacesAndNewlines)
      guard
        let mode = ForgeAppearanceMode.allCases.first(where: {
          $0.rawValue.caseInsensitiveCompare(trimmed) == .orderedSame
        })
      else {
        throw ForgeBrowserError.unsupportedAction("Invalid appearance: \(rawAppearance)")
      }
      validatedAppearance = mode
    }

    var validatedPreset: ForgeButtonColorPreset?
    if let rawPreset = params["buttonColorPreset"] as? String {
      let trimmed = rawPreset.trimmingCharacters(in: .whitespacesAndNewlines)
      guard
        let preset = ForgeButtonColorPreset.allCases.first(where: {
          $0.rawValue.caseInsensitiveCompare(trimmed) == .orderedSame
        })
      else {
        throw ForgeBrowserError.unsupportedAction("Invalid buttonColorPreset: \(rawPreset)")
      }
      validatedPreset = preset
    }

    var validatedLanguage: ForgeAppLanguage?
    if let rawLang = params["language"] as? String {
      let trimmed = rawLang.trimmingCharacters(in: .whitespacesAndNewlines)
      guard
        let lang = ForgeAppLanguage.allCases.first(where: {
          $0.rawValue.caseInsensitiveCompare(trimmed) == .orderedSame
        })
      else {
        throw ForgeBrowserError.unsupportedAction("Invalid language: \(rawLang)")
      }
      validatedLanguage = lang
    }

    var validatedMascot: ForgeBotMascotStyle?
    if let rawMascot = params["mascotStyle"] as? String {
      let trimmed = rawMascot.trimmingCharacters(in: .whitespacesAndNewlines)
      guard
        let style = ForgeBotMascotStyle.allCases.first(where: {
          $0.rawValue.caseInsensitiveCompare(trimmed) == .orderedSame
            || $0.title.caseInsensitiveCompare(trimmed) == .orderedSame
        })
      else {
        throw ForgeBrowserError.unsupportedAction("Invalid mascotStyle: \(rawMascot)")
      }
      validatedMascot = style
    }

    var validatedRoutingSelection: DetaillessRoutingSelectionMode?
    if let rawSelection = params["routingSelectionMode"] as? String {
      let trimmed = rawSelection.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      guard let mode = DetaillessRoutingSelectionMode(rawValue: trimmed) else {
        throw ForgeBrowserError.unsupportedAction("Invalid routingSelectionMode: \(rawSelection)")
      }
      validatedRoutingSelection = mode
    }

    var validatedRoutingOptimize: DetaillessAutoOptimizeTarget?
    if let rawOptimize = params["routingOptimizeFor"] as? String {
      let trimmed = rawOptimize.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      guard let target = DetaillessAutoOptimizeTarget(rawValue: trimmed) else {
        throw ForgeBrowserError.unsupportedAction("Invalid routingOptimizeFor: \(rawOptimize)")
      }
      validatedRoutingOptimize = target
    }

    var validatedIsolation: (repoId: String, checkoutId: String, policy: String)?
    if let rawIsolation = params["isolationPolicy"] as? String {
      let trimmed = rawIsolation.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      let normalized = trimmed == "canonical" ? "current" : trimmed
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
      validatedIsolation = (repoId, checkoutId, normalized)
    }

    var validatedAccess: (repoId: String, mode: String)?
    if let rawAccess = params["accessMode"] as? String {
      guard let normalized = Self.normalizeAccessMode(rawAccess) else {
        throw ForgeBrowserError.unsupportedAction("Invalid accessMode: \(rawAccess)")
      }
      let targetRepoId = (params["repoId"] as? String) ?? workspace?.repoId
      guard let repoId = targetRepoId, !repoId.isEmpty else {
        throw ForgeBrowserError.unsupportedAction("No active repository for accessMode")
      }
      validatedAccess = (repoId, normalized)
    }

    var updated: [String] = []

    if let mode = validatedClientMode {
      UserDefaults.standard.set(mode.rawValue, forKey: "forge.v3.clientMode")
      updated.append("clientMode")
    }

    if let mode = validatedAppearance {
      appearanceStore.mode = mode
      updated.append("appearance")
    }

    if let preset = validatedPreset {
      appearanceStore.buttonColorPreset = preset
      updated.append("buttonColorPreset")
    }

    if let lang = validatedLanguage {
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

    if let style = validatedMascot {
      ForgeMascotStore.shared.style = style
      updated.append("mascotStyle")
    }

    var policy = DetaillessRoutingPolicyStore.shared.policy
    var routingChanged = false
    if let mode = validatedRoutingSelection {
      policy.selectionMode = mode
      routingChanged = true
      updated.append("routingSelectionMode")
    }
    if let target = validatedRoutingOptimize {
      policy.optimizeFor = target
      routingChanged = true
      updated.append("routingOptimizeFor")
    }
    if let preferred = params["preferredModelId"] as? String {
      let trimmed = preferred.trimmingCharacters(in: .whitespacesAndNewlines)
      policy.preferredModelId = trimmed.isEmpty ? nil : trimmed
      routingChanged = true
      updated.append("preferredModelId")
    }
    if let fallback = params["fallbackModelId"] as? String {
      let trimmed = fallback.trimmingCharacters(in: .whitespacesAndNewlines)
      policy.fallbackModelId = trimmed.isEmpty ? nil : trimmed
      routingChanged = true
      updated.append("fallbackModelId")
    }
    if routingChanged {
      DetaillessRoutingPolicyStore.shared.policy = policy
    }

    if let rawProvider = params["provider"] as? String {
      let provider = rawProvider.trimmingCharacters(in: .whitespacesAndNewlines)
      if !provider.isEmpty, let ws = workspace {
        ws.selectThreadProvider(provider)
        updated.append("provider")
      }
    }

    if let isolation = validatedIsolation {
      _ = try await ForgeBridge.request(
        "set_repository_checkout_policy",
        [
          "repoId": isolation.repoId,
          "checkoutId": isolation.checkoutId,
          "checkoutPolicy": isolation.policy,
        ]
      )
      updated.append("isolationPolicy")
    }

    if let access = validatedAccess {
      if let ws = workspace, ws.repoId == access.repoId {
        let applied = await ws.setRepositoryAccessMode(access.mode)
        guard applied else {
          throw ForgeBrowserError.unsupportedAction(
            ws.error ?? "Failed to update repository accessMode"
          )
        }
      } else {
        _ = try await ForgeBridge.request(
          "set_repository_access",
          [
            "repoId": access.repoId,
            "mode": access.mode,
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
    if let rawSettingsTab = params["settingsTab"] as? String {
      let trimmed = rawSettingsTab.trimmingCharacters(in: .whitespacesAndNewlines)
      guard let tab = SettingsTab(rawValue: trimmed) else {
        return ["ok": false, "error": "UNKNOWN_SETTINGS_TAB"]
      }
      ForgeWindowRouter.shared.openSettings(tab)
      return ["ok": true, "navigated": "settings:\(tab.rawValue)"]
    }
    if let rawDest = params["destination"] as? String {
      let trimmed = rawDest.trimmingCharacters(in: .whitespacesAndNewlines)
      guard let dest = DetaillessDestination(rawValue: trimmed) else {
        return ["ok": false, "error": "UNKNOWN_DESTINATION"]
      }
      ForgeWindowRouter.shared.navigate(to: dest)
      return ["ok": true, "navigated": dest.rawValue]
    }
    if let rawBrowserAction = params["browserAction"] as? String {
      let browserAction = rawBrowserAction.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      switch browserAction {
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
