import ForgeBrowserHost
import ForgeLocalization
import Foundation

/// Exposes all Forge Desktop client & system settings to Bots and the Controller
/// over the authenticated loopback JSON-RPC 2.0 server (`client-browser-host.json`),
/// so users can inspect or modify any setting via natural-language instructions.
@MainActor
final class ForgeClientSettingsRpcController {
  typealias IsolationPolicyReader = @MainActor (_ repoId: String) async -> String?
  typealias IsolationPolicyUpdater =
    @MainActor (_ repoId: String, _ checkoutId: String, _ policy: String) async throws -> Void
  typealias AccessModeUpdater = @MainActor (_ repoId: String, _ mode: String) async throws -> Void

  private weak var workspace: NativeWorkspace?
  private let appearanceStore: ForgeAppearanceStore
  private let userDefaults: UserDefaults
  private let readIsolationPolicy: IsolationPolicyReader
  private let updateIsolationPolicy: IsolationPolicyUpdater
  private let updateAccessMode: AccessModeUpdater

  init(
    workspace: NativeWorkspace?,
    appearanceStore: ForgeAppearanceStore,
    userDefaults: UserDefaults = .standard,
    readIsolationPolicy: IsolationPolicyReader? = nil,
    updateIsolationPolicy: IsolationPolicyUpdater? = nil,
    updateAccessMode: AccessModeUpdater? = nil
  ) {
    self.workspace = workspace
    self.appearanceStore = appearanceStore
    self.userDefaults = userDefaults
    self.readIsolationPolicy =
      readIsolationPolicy ?? { repoId in
        guard
          let repoPayload = try? await ForgeBridge.request(
            "read_project_repository",
            ["repoId": repoId],
            bypassCache: true
          )
        else {
          return nil
        }
        return ProjectCheckoutPolicyStrip.extractPolicyMode(from: repoPayload)
      }
    self.updateIsolationPolicy =
      updateIsolationPolicy ?? { repoId, checkoutId, policy in
        _ = try await ForgeBridge.request(
          "set_repository_checkout_policy",
          [
            "repoId": repoId,
            "checkoutId": checkoutId,
            "checkoutPolicy": policy,
          ]
        )
      }
    self.updateAccessMode =
      updateAccessMode ?? { [weak workspace] repoId, mode in
        if let ws = workspace, ws.repoId == repoId {
          let applied = await ws.setRepositoryAccessMode(mode)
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
              "mode": mode,
            ]
          )
        }
      }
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
    let clientMode = "bot"
    let showProjectsInSidebar = userDefaults.bool(forKey: "forge.v4.showProjectsInSidebar")
    let preferEmbeddedBrowser = userDefaults.bool(forKey: "forge.browser.preferClientWebView")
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

  private static func optionalStringParam(
    _ params: [String: Any],
    key: String
  ) throws -> String? {
    guard let raw = params[key] else { return nil }
    guard let stringValue = raw as? String else {
      throw ForgeBrowserError.unsupportedAction("Invalid \(key): expected string")
    }
    return stringValue
  }

  private static func optionalBoolParam(
    _ params: [String: Any],
    key: String
  ) throws -> Bool? {
    guard let raw = params[key] else { return nil }
    if let boolValue = raw as? Bool {
      if let num = raw as? NSNumber {
        guard CFGetTypeID(num) == CFBooleanGetTypeID() else {
          throw ForgeBrowserError.unsupportedAction("Invalid \(key): expected boolean")
        }
      }
      return boolValue
    }
    throw ForgeBrowserError.unsupportedAction("Invalid \(key): expected boolean")
  }

  func applySettingsUpdate(_ params: [String: Any]) async throws -> [String: Any] {
    // Validate all supplied fields before mutating any state so invalid payloads fail closed atomically.
    // Legacy dual-mode `.agent` is retired; keep clientMode strictly unified to "bot".
    var validatedClientMode: String?
    if let rawMode = try Self.optionalStringParam(params, key: "clientMode") {
      let trimmed = rawMode.trimmingCharacters(in: .whitespacesAndNewlines)
      guard trimmed.caseInsensitiveCompare("bot") == .orderedSame else {
        throw ForgeBrowserError.unsupportedAction("Invalid clientMode: \(rawMode)")
      }
      validatedClientMode = "bot"
    }

    var validatedAppearance: ForgeAppearanceMode?
    if let rawAppearance = try Self.optionalStringParam(params, key: "appearance") {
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
    if let rawPreset = try Self.optionalStringParam(params, key: "buttonColorPreset") {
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
    if let rawLang = try Self.optionalStringParam(params, key: "language") {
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

    let validatedShowProjects = try Self.optionalBoolParam(params, key: "showProjectsInSidebar")
    let validatedPreferEmbedded = try Self.optionalBoolParam(params, key: "preferEmbeddedBrowser")

    var validatedMascot: ForgeBotMascotStyle?
    if let rawMascot = try Self.optionalStringParam(params, key: "mascotStyle") {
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
    if let rawSelection = try Self.optionalStringParam(params, key: "routingSelectionMode") {
      let trimmed = rawSelection.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      guard let mode = DetaillessRoutingSelectionMode(rawValue: trimmed) else {
        throw ForgeBrowserError.unsupportedAction("Invalid routingSelectionMode: \(rawSelection)")
      }
      validatedRoutingSelection = mode
    }

    var validatedRoutingOptimize: DetaillessAutoOptimizeTarget?
    if let rawOptimize = try Self.optionalStringParam(params, key: "routingOptimizeFor") {
      let trimmed = rawOptimize.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      guard let target = DetaillessAutoOptimizeTarget(rawValue: trimmed) else {
        throw ForgeBrowserError.unsupportedAction("Invalid routingOptimizeFor: \(rawOptimize)")
      }
      validatedRoutingOptimize = target
    }

    let validatedPreferredModelId: String??
    if let rawPreferred = try Self.optionalStringParam(params, key: "preferredModelId") {
      let trimmed = rawPreferred.trimmingCharacters(in: .whitespacesAndNewlines)
      validatedPreferredModelId = .some(trimmed.isEmpty ? nil : trimmed)
    } else {
      validatedPreferredModelId = nil
    }

    let validatedFallbackModelId: String??
    if let rawFallback = try Self.optionalStringParam(params, key: "fallbackModelId") {
      let trimmed = rawFallback.trimmingCharacters(in: .whitespacesAndNewlines)
      validatedFallbackModelId = .some(trimmed.isEmpty ? nil : trimmed)
    } else {
      validatedFallbackModelId = nil
    }

    var validatedProvider: String?
    if let rawProvider = try Self.optionalStringParam(params, key: "provider") {
      let trimmed = rawProvider.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmed.isEmpty else {
        throw ForgeBrowserError.unsupportedAction("Invalid provider: cannot be empty")
      }
      guard workspace != nil else {
        throw ForgeBrowserError.unsupportedAction("Workspace unavailable for provider")
      }
      validatedProvider = trimmed
    }

    let explicitRepoId: String?
    if let rawRepoId = try Self.optionalStringParam(params, key: "repoId") {
      let trimmed = rawRepoId.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmed.isEmpty else {
        throw ForgeBrowserError.unsupportedAction("Invalid repoId: cannot be empty")
      }
      explicitRepoId = trimmed
    } else {
      explicitRepoId = nil
    }

    let explicitCheckoutId: String?
    if let rawCheckoutId = try Self.optionalStringParam(params, key: "checkoutId") {
      let trimmed = rawCheckoutId.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmed.isEmpty else {
        throw ForgeBrowserError.unsupportedAction("Invalid checkoutId: cannot be empty")
      }
      explicitCheckoutId = trimmed
    } else {
      explicitCheckoutId = nil
    }

    let workspaceRepoId = workspace?.repoId?.trimmingCharacters(in: .whitespacesAndNewlines)
    let workspaceCheckoutId = workspace?.checkoutId?.trimmingCharacters(in: .whitespacesAndNewlines)
    let resolvedRepoId =
      explicitRepoId ?? ((workspaceRepoId?.isEmpty == false) ? workspaceRepoId : nil)
    let resolvedCheckoutId =
      explicitCheckoutId ?? ((workspaceCheckoutId?.isEmpty == false) ? workspaceCheckoutId : nil)

    var validatedIsolation: (repoId: String, checkoutId: String, policy: String)?
    if let rawIsolation = try Self.optionalStringParam(params, key: "isolationPolicy") {
      let trimmed = rawIsolation.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      let normalized = trimmed == "canonical" ? "current" : trimmed
      guard ["current", "adaptive", "isolated"].contains(normalized) else {
        throw ForgeBrowserError.unsupportedAction("Invalid isolationPolicy: \(rawIsolation)")
      }
      guard let repoId = resolvedRepoId, let checkoutId = resolvedCheckoutId else {
        throw ForgeBrowserError.unsupportedAction(
          "No active repository checkout for isolationPolicy")
      }
      validatedIsolation = (repoId, checkoutId, normalized)
    }

    var validatedAccess: (repoId: String, mode: String)?
    if let rawAccess = try Self.optionalStringParam(params, key: "accessMode") {
      guard let normalized = Self.normalizeAccessMode(rawAccess) else {
        throw ForgeBrowserError.unsupportedAction("Invalid accessMode: \(rawAccess)")
      }
      guard let repoId = resolvedRepoId else {
        throw ForgeBrowserError.unsupportedAction("No active repository for accessMode")
      }
      validatedAccess = (repoId, normalized)
    }

    // Apply fallible remote mutations before mutating any local settings so a remote failure
    // never leaves earlier local mutations partially applied.
    var previousIsolationPolicy: String?
    if let isolation = validatedIsolation {
      if validatedAccess != nil {
        previousIsolationPolicy = await readIsolationPolicy(isolation.repoId)
      }
      try await updateIsolationPolicy(isolation.repoId, isolation.checkoutId, isolation.policy)
    }

    if let access = validatedAccess {
      do {
        try await updateAccessMode(access.repoId, access.mode)
      } catch {
        if let isolation = validatedIsolation {
          guard let prev = previousIsolationPolicy else {
            throw ForgeBrowserError.unsupportedAction(
              "\(error.localizedDescription) (isolationPolicy could not be rolled back because previous policy was unavailable)"
            )
          }
          if prev != isolation.policy {
            do {
              try await updateIsolationPolicy(isolation.repoId, isolation.checkoutId, prev)
            } catch let rollbackError {
              throw ForgeBrowserError.unsupportedAction(
                "\(error.localizedDescription) (isolationPolicy rollback failed: \(rollbackError.localizedDescription))"
              )
            }
          }
        }
        throw error
      }
    }

    var updated: [String] = []

    if let mode = validatedClientMode {
      userDefaults.set(mode, forKey: "forge.v3.clientMode")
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

    if let showProjects = validatedShowProjects {
      userDefaults.set(showProjects, forKey: "forge.v4.showProjectsInSidebar")
      updated.append("showProjectsInSidebar")
    }

    if let preferEmbedded = validatedPreferEmbedded {
      userDefaults.set(preferEmbedded, forKey: "forge.browser.preferClientWebView")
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
    if let preferred = validatedPreferredModelId {
      policy.preferredModelId = preferred
      routingChanged = true
      updated.append("preferredModelId")
    }
    if let fallback = validatedFallbackModelId {
      policy.fallbackModelId = fallback
      routingChanged = true
      updated.append("fallbackModelId")
    }
    if routingChanged {
      DetaillessRoutingPolicyStore.shared.policy = policy
    }

    if let provider = validatedProvider, let ws = workspace {
      ws.selectThreadProvider(provider)
      updated.append("provider")
    }

    if validatedIsolation != nil {
      updated.append("isolationPolicy")
    }

    if validatedAccess != nil {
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
      do {
        try ForgeClientBrowserPreferenceStore.write(enabled)
      } catch {
        NSLog(
          "[ForgeNative] Failed to persist client browser preference: %@",
          error.localizedDescription)
      }
    }
  }

  private func applyNavigation(_ params: [String: Any]) -> [String: Any] {
    let targetCount =
      (params["settingsTab"] != nil ? 1 : 0)
      + (params["destination"] != nil ? 1 : 0)
      + (params["browserAction"] != nil ? 1 : 0)
    if targetCount > 1 {
      return ["ok": false, "error": "AMBIGUOUS_NAVIGATION_TARGET"]
    }
    if params["url"] != nil {
      let action = (params["browserAction"] as? String)?
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .lowercased()
      if action != "open" {
        return ["ok": false, "error": "UNEXPECTED_URL_PARAMETER"]
      }
    }
    if let rawSettingsTabObj = params["settingsTab"] {
      guard let rawSettingsTab = rawSettingsTabObj as? String else {
        return ["ok": false, "error": "INVALID_SETTINGS_TAB"]
      }
      let trimmed = rawSettingsTab.trimmingCharacters(in: .whitespacesAndNewlines)
      guard let tab = SettingsTab(rawValue: trimmed) else {
        return ["ok": false, "error": "UNKNOWN_SETTINGS_TAB"]
      }
      ForgeWindowRouter.shared.openSettings(tab)
      return ["ok": true, "navigated": "settings:\(tab.rawValue)"]
    }
    if let rawDestObj = params["destination"] {
      guard let rawDest = rawDestObj as? String else {
        return ["ok": false, "error": "INVALID_DESTINATION"]
      }
      let trimmed = rawDest.trimmingCharacters(in: .whitespacesAndNewlines)
      guard let dest = DetaillessDestination(rawValue: trimmed) else {
        return ["ok": false, "error": "UNKNOWN_DESTINATION"]
      }
      ForgeWindowRouter.shared.navigate(to: dest)
      return ["ok": true, "navigated": dest.rawValue]
    }
    if let rawBrowserActionObj = params["browserAction"] {
      guard let rawBrowserAction = rawBrowserActionObj as? String else {
        return ["ok": false, "error": "INVALID_BROWSER_ACTION"]
      }
      let browserAction = rawBrowserAction.trimmingCharacters(in: .whitespacesAndNewlines)
        .lowercased()
      switch browserAction {
      case "toggle":
        ForgeWindowRouter.shared.send(.toggleBrowserSplit)
      case "full":
        ForgeWindowRouter.shared.navigate(to: .browser)
      case "open":
        var normalizedURL: String?
        if let rawURLObj = params["url"] {
          guard let rawURL = rawURLObj as? String else {
            return ["ok": false, "error": "INVALID_BROWSER_URL"]
          }
          let trimmed = rawURL.trimmingCharacters(in: .whitespacesAndNewlines)
          guard !trimmed.isEmpty,
            let validURL = ForgeBrowserURLPolicy.normalizeAndValidate(trimmed)
          else {
            return ["ok": false, "error": "INVALID_BROWSER_URL"]
          }
          normalizedURL = validURL.absoluteString
        }
        ForgeWindowRouter.shared.openBrowserPane(
          ForgeBrowserPaneRequest(action: .open, url: normalizedURL)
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
    guard let rawKindUnwrapped = try? Self.optionalStringParam(params, key: "kind") else {
      return ["ok": false, "error": "INVALID_INLINE_CARD_KIND"]
    }
    let rawKind = rawKindUnwrapped.trimmingCharacters(in: .whitespacesAndNewlines)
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
    let validatedAutoExpand: Bool?
    do {
      validatedAutoExpand = try Self.optionalBoolParam(params, key: "autoExpandForm")
    } catch {
      return ["ok": false, "error": "INVALID_AUTO_EXPAND_FORM"]
    }
    let origin: String?
    do {
      origin = try Self.optionalStringParam(params, key: "origin")?
        .trimmingCharacters(in: .whitespacesAndNewlines)
    } catch {
      return ["ok": false, "error": "INVALID_ORIGIN"]
    }
    let account: String?
    do {
      account = try Self.optionalStringParam(params, key: "account")?
        .trimmingCharacters(in: .whitespacesAndNewlines)
    } catch {
      return ["ok": false, "error": "INVALID_ACCOUNT"]
    }
    guard let ws = workspace else {
      return ["ok": false, "error": "WORKSPACE_UNAVAILABLE"]
    }
    guard let threadId = ws.ensureActiveThreadForBotInlineCard() else {
      return ["ok": false, "error": "NO_ACTIVE_THREAD"]
    }
    let autoExpand = validatedAutoExpand ?? (resolvedKind == .credentialVault)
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
      - settings.update: accepts any subset of { clientMode: "bot", appearance: "system"|"light"|"dark", buttonColorPreset: "monochrome"|"cobalt"|"emerald"|"violet"|"amber"|"rose"|"custom", language: "system"|"zh-Hans"|"en", showProjectsInSidebar: bool, preferEmbeddedBrowser: bool, mascotStyle: string, routingSelectionMode: "auto"|"preference"|"strict_pin", routingOptimizeFor: "balanced"|"quality"|"speed"|"cost", preferredModelId: string, fallbackModelId: string, provider: string, isolationPolicy: "current"|"adaptive"|"isolated", accessMode: "request"|"full_access" }.
      - settings.navigate: accepts { destination: "bot"|"requirements"|"workflows"|"project"|"browser"|"knowledge"|"plugins"|"settings", settingsTab?: string, browserAction?: "toggle"|"full"|"open"|"close", url?: string }.
      - bot.open_inline_card: opens a native interactive card directly inside the current Bot chat stream. Accepts { kind: "autopilotControl"|"credentialVault"|"modelSwitcher"|"providerSetup"|"appearanceAndButtonColor"|"scheduleOverview"|"workflowCatalog"|"extensionCatalog"|"usageSummary", autoExpandForm?: bool, origin?: string, account?: string }.
      SECURITY RULE: Whenever the user asks in natural language to save, update, or enter a website account/password or API secret, NEVER ask them to type plaintext passwords into chat — call bot.open_inline_card with { "kind": "credentialVault", "autoExpandForm": true, "origin": <site if known>, "account": <account if known> } so the native macOS Keychain SecureField form appears inline in the Bot stream, and tell them to enter the password directly inside that card.
      VAULT UNLOCK RULE: Whenever a browser autofill or login tool returns FORGE_VAULT_LOCAL_UNLOCK_REQUIRED, call bot.open_inline_card with { "kind": "credentialVault", "autoExpandForm": false } so the user can unlock the Local Encrypted Vault inline in one click without leaving chat, then continue once unlocked.
      When the user asks in natural language to inspect or change any Forge setting (including workspace isolation policy, theme, language, mode, model routing, or permissions), call this RPC directly and report the confirmed result.
      """
  }
}

enum ForgeClientBrowserPreferenceStore {
  static var defaultURL: URL {
    FileManager.default.homeDirectoryForCurrentUser
      .appendingPathComponent(".forge/runtime/client-browser-preference.json")
  }

  static func write(
    _ enabled: Bool,
    to url: URL = defaultURL,
    fileManager: FileManager = .default
  ) throws {
    try fileManager.createDirectory(
      at: url.deletingLastPathComponent(),
      withIntermediateDirectories: true
    )
    let data = try JSONSerialization.data(withJSONObject: ["preferClientWebView": enabled])
    try data.write(to: url, options: .atomic)
  }
}
