import ForgeBrowserHost
import ForgeLocalization
import Foundation
import XCTest

@testable import ForgeNative

final class WaveMProductUpgradeTests: XCTestCase {
  @MainActor
  func testClientSettingsRpcReadUpdateAndNavigate() async throws {
    let defaults = UserDefaults.standard
    let origClientMode = defaults.object(forKey: "forge.v3.clientMode")
    let origShowProjects = defaults.object(forKey: "forge.v4.showProjectsInSidebar")
    let appearanceStore = ForgeAppearanceStore()
    let origAppearance = appearanceStore.mode
    let origPreset = appearanceStore.buttonColorPreset
    let origLang = ForgeLanguageStore.shared.language
    let origPolicy = DetaillessRoutingPolicyStore.shared.policy

    defer {
      if let origClientMode {
        defaults.set(origClientMode, forKey: "forge.v3.clientMode")
      } else {
        defaults.removeObject(forKey: "forge.v3.clientMode")
      }
      if let origShowProjects {
        defaults.set(origShowProjects, forKey: "forge.v4.showProjectsInSidebar")
      } else {
        defaults.removeObject(forKey: "forge.v4.showProjectsInSidebar")
      }
      appearanceStore.mode = origAppearance
      appearanceStore.buttonColorPreset = origPreset
      ForgeLanguageStore.shared.language = origLang
      DetaillessRoutingPolicyStore.shared.policy = origPolicy
    }

    let workspace = NativeWorkspace()
    let controller = ForgeClientSettingsRpcController(
      workspace: workspace,
      appearanceStore: appearanceStore
    )

    let initial = try await controller.handle(method: "settings.get_all", params: [:]) as? [String: Any]
    XCTAssertEqual(initial?["ok"] as? Bool, true)
    XCTAssertNotNil(initial?["supportedMethods"])

    let updated = try await controller.handle(
      method: "settings.update",
      params: [
        "clientMode": "agent",
        "appearance": "dark",
        "buttonColorPreset": "cobalt",
        "language": "en",
        "showProjectsInSidebar": true,
        "routingSelectionMode": "preference",
        "routingOptimizeFor": "quality",
      ]
    ) as? [String: Any]

    XCTAssertEqual(updated?["ok"] as? Bool, true)
    XCTAssertEqual(updated?["clientMode"] as? String, ForgeClientMode.agent.rawValue)
    XCTAssertEqual(updated?["appearance"] as? String, "dark")
    XCTAssertEqual(updated?["buttonColorPreset"] as? String, "cobalt")
    XCTAssertEqual(updated?["language"] as? String, "en")
    XCTAssertEqual(updated?["showProjectsInSidebar"] as? Bool, true)
    let routing = updated?["routing"] as? [String: Any]
    XCTAssertEqual(routing?["selectionMode"] as? String, "preference")
    XCTAssertEqual(routing?["optimizeFor"] as? String, "quality")

    let nav = try await controller.handle(
      method: "settings.navigate",
      params: ["destination": "knowledge"]
    ) as? [String: Any]
    XCTAssertEqual(nav?["ok"] as? Bool, true)
    XCTAssertEqual(nav?["navigated"] as? String, "knowledge")

    let invalidBrowserNav = try await controller.handle(
      method: "settings.navigate",
      params: ["browserAction": "nonexistent"]
    ) as? [String: Any]
    XCTAssertEqual(invalidBrowserNav?["ok"] as? Bool, false)
    XCTAssertEqual(invalidBrowserNav?["error"] as? String, "UNKNOWN_BROWSER_ACTION")

    let validBrowserNav = try await controller.handle(
      method: "settings.navigate",
      params: ["browserAction": "close"]
    ) as? [String: Any]
    XCTAssertEqual(validBrowserNav?["ok"] as? Bool, true)
    XCTAssertEqual(validBrowserNav?["navigated"] as? String, "browser:close")

    let invalidSettingsTab = try await controller.handle(
      method: "settings.navigate",
      params: ["settingsTab": "nonexistent"]
    ) as? [String: Any]
    XCTAssertEqual(invalidSettingsTab?["ok"] as? Bool, false)
    XCTAssertEqual(invalidSettingsTab?["error"] as? String, "UNKNOWN_SETTINGS_TAB")

    let invalidDest = try await controller.handle(
      method: "settings.navigate",
      params: ["destination": "nonexistent"]
    ) as? [String: Any]
    XCTAssertEqual(invalidDest?["ok"] as? Bool, false)
    XCTAssertEqual(invalidDest?["error"] as? String, "UNKNOWN_DESTINATION")

    let trimmedBrowserNav = try await controller.handle(
      method: "settings.navigate",
      params: ["browserAction": "  CLOSE  "]
    ) as? [String: Any]
    XCTAssertEqual(trimmedBrowserNav?["ok"] as? Bool, true)
    XCTAssertEqual(trimmedBrowserNav?["navigated"] as? String, "browser:close")

    let invalidUpdateCases: [[String: Any]] = [
      ["clientMode": "nonexistent"],
      ["appearance": "neon"],
      ["buttonColorPreset": "rainbow"],
      ["language": "klingon"],
      ["mascotStyle": "dragon"],
      ["routingSelectionMode": "magic"],
      ["routingOptimizeFor": "vibes"],
      ["isolationPolicy": "chaos"],
    ]
    for params in invalidUpdateCases {
      do {
        _ = try await controller.handle(method: "settings.update", params: params)
        XCTFail("Expected settings.update to fail closed for \(params)")
      } catch {
        // Expected fail-closed validation error
      }
    }

    // Mixed valid + invalid payload must fail closed without partially mutating earlier fields.
    do {
      _ = try await controller.handle(
        method: "settings.update",
        params: ["clientMode": "bot", "appearance": "neon"]
      )
      XCTFail("Expected mixed settings.update to fail closed")
    } catch {
      // Expected fail-closed validation error
    }
    let afterFailedMixed = try await controller.handle(method: "settings.get_all", params: [:]) as? [String: Any]
    XCTAssertEqual(afterFailedMixed?["clientMode"] as? String, ForgeClientMode.agent.rawValue)

    let unknown = try await controller.handle(method: "settings.unknown", params: [:])
    XCTAssertNil(unknown)
  }

  @MainActor
  func testClientSettingsRpcFailsClosedOnWrongTypesWhitespaceProviderAndRemoteErrors() async throws {
    let defaults = UserDefaults.standard
    let origClientMode = defaults.object(forKey: "forge.v3.clientMode")
    let origShowProjects = defaults.object(forKey: "forge.v4.showProjectsInSidebar")
    let origPreferEmbedded = defaults.object(forKey: "forge.browser.preferClientWebView")
    let appearanceStore = ForgeAppearanceStore()
    let origAppearance = appearanceStore.mode
    let origPreset = appearanceStore.buttonColorPreset
    let origLang = ForgeLanguageStore.shared.language
    let origPolicy = DetaillessRoutingPolicyStore.shared.policy

    defer {
      if let origClientMode {
        defaults.set(origClientMode, forKey: "forge.v3.clientMode")
      } else {
        defaults.removeObject(forKey: "forge.v3.clientMode")
      }
      if let origShowProjects {
        defaults.set(origShowProjects, forKey: "forge.v4.showProjectsInSidebar")
      } else {
        defaults.removeObject(forKey: "forge.v4.showProjectsInSidebar")
      }
      if let origPreferEmbedded {
        defaults.set(origPreferEmbedded, forKey: "forge.browser.preferClientWebView")
      } else {
        defaults.removeObject(forKey: "forge.browser.preferClientWebView")
      }
      appearanceStore.mode = origAppearance
      appearanceStore.buttonColorPreset = origPreset
      ForgeLanguageStore.shared.language = origLang
      DetaillessRoutingPolicyStore.shared.policy = origPolicy
    }

    defaults.set(ForgeClientMode.agent.rawValue, forKey: "forge.v3.clientMode")
    defaults.set(false, forKey: "forge.v4.showProjectsInSidebar")

    let workspace = NativeWorkspace()
    let controller = ForgeClientSettingsRpcController(
      workspace: workspace,
      appearanceStore: appearanceStore
    )

    // 1. Non-String / non-Bool payloads must fail closed rather than being silently ignored.
    let wrongTypeCases: [[String: Any]] = [
      ["clientMode": 123],
      ["appearance": true],
      ["buttonColorPreset": 42],
      ["language": ["en"]],
      ["showProjectsInSidebar": "yes"],
      ["showProjectsInSidebar": NSNumber(value: 1)],
      ["preferEmbeddedBrowser": "true"],
      ["preferEmbeddedBrowser": 0],
      ["mascotStyle": 99],
      ["routingSelectionMode": false],
      ["routingOptimizeFor": 7],
      ["preferredModelId": 123],
      ["fallbackModelId": true],
      ["provider": 123],
      ["isolationPolicy": 1],
      ["accessMode": true],
      ["repoId": 123],
      ["checkoutId": 456],
    ]
    for params in wrongTypeCases {
      do {
        _ = try await controller.handle(method: "settings.update", params: params)
        XCTFail("Expected settings.update to fail closed for wrong-typed payload: \(params)")
      } catch {
        // Expected
      }
    }

    // 2. Whitespace-only repoId / checkoutId must fail closed (never treated as non-empty).
    let whitespaceRepoCases: [[String: Any]] = [
      ["repoId": "   ", "accessMode": "request"],
      ["repoId": "repo_1", "checkoutId": " \n\t ", "isolationPolicy": "adaptive"],
      ["repoId": "   ", "checkoutId": "chk_1", "isolationPolicy": "isolated"],
    ]
    for params in whitespaceRepoCases {
      do {
        _ = try await controller.handle(method: "settings.update", params: params)
        XCTFail("Expected settings.update to fail closed for whitespace repo/checkout: \(params)")
      } catch {
        // Expected
      }
    }

    // 3. Empty/whitespace provider or nil workspace must fail closed.
    do {
      _ = try await controller.handle(method: "settings.update", params: ["provider": "   "])
      XCTFail("Expected empty provider to fail closed")
    } catch {
      // Expected
    }

    let detachedController = ForgeClientSettingsRpcController(
      workspace: nil,
      appearanceStore: appearanceStore
    )
    do {
      _ = try await detachedController.handle(method: "settings.update", params: ["provider": "openai"])
      XCTFail("Expected provider update with nil workspace to fail closed")
    } catch {
      // Expected
    }

    // 4. settings.navigate browserAction="open" must trim & validate url and fail closed on bad/non-string urls.
    let invalidBrowserURLCases: [[String: Any]] = [
      ["browserAction": "open", "url": "   "],
      ["browserAction": "open", "url": "javascript:alert(1)"],
      ["browserAction": "open", "url": "file:///etc/passwd"],
      ["browserAction": "open", "url": 12345],
    ]
    for params in invalidBrowserURLCases {
      let res = try await controller.handle(method: "settings.navigate", params: params) as? [String: Any]
      XCTAssertEqual(res?["ok"] as? Bool, false, "Expected invalid browser url to fail closed: \(params)")
      XCTAssertEqual(res?["error"] as? String, "INVALID_BROWSER_URL")
    }
    let validTrimmedURL = try await controller.handle(
      method: "settings.navigate",
      params: ["browserAction": "open", "url": "  https://example.com/docs  "]
    ) as? [String: Any]
    XCTAssertEqual(validTrimmedURL?["ok"] as? Bool, true)
    XCTAssertEqual(validTrimmedURL?["navigated"] as? String, "browser:open")

    let invalidNavTypes: [([String: Any], String)] = [
      (["settingsTab": 123], "INVALID_SETTINGS_TAB"),
      (["destination": true], "INVALID_DESTINATION"),
      (["browserAction": 99], "INVALID_BROWSER_ACTION"),
    ]
    for (params, expectedError) in invalidNavTypes {
      let res = try await controller.handle(method: "settings.navigate", params: params) as? [String: Any]
      XCTAssertEqual(res?["ok"] as? Bool, false)
      XCTAssertEqual(res?["error"] as? String, expectedError)
    }

    // 5. Remote isolationPolicy succeeds + remote accessMode fails -> local settings untouched AND isolationPolicy rolled back.
    var isolationCalls: [(repoId: String, checkoutId: String, policy: String)] = []
    var accessCalls: [(repoId: String, mode: String)] = []
    let atomicController = ForgeClientSettingsRpcController(
      workspace: workspace,
      appearanceStore: appearanceStore,
      readIsolationPolicy: { _ in "current" },
      updateIsolationPolicy: { repoId, checkoutId, policy in
        isolationCalls.append((repoId, checkoutId, policy))
      },
      updateAccessMode: { repoId, mode in
        accessCalls.append((repoId, mode))
        throw ForgeBrowserError.unsupportedAction("Simulated remote accessMode failure")
      }
    )

    do {
      _ = try await atomicController.handle(
        method: "settings.update",
        params: [
          "clientMode": "bot",
          "showProjectsInSidebar": true,
          "repoId": "  repo_abc  ",
          "checkoutId": "  chk_xyz  ",
          "isolationPolicy": "isolated",
          "accessMode": "full_access",
        ]
      )
      XCTFail("Expected settings.update to fail when remote accessMode fails")
    } catch {
      // Expected remote failure
    }

    // Local settings must remain untouched.
    XCTAssertEqual(defaults.string(forKey: "forge.v3.clientMode"), ForgeClientMode.agent.rawValue)
    XCTAssertEqual(defaults.bool(forKey: "forge.v4.showProjectsInSidebar"), false)
    // Trimmed repoId/checkoutId were forwarded and isolationPolicy was rolled back to "current".
    XCTAssertEqual(accessCalls.count, 1)
    XCTAssertEqual(accessCalls.first?.repoId, "repo_abc")
    XCTAssertEqual(isolationCalls.count, 2)
    XCTAssertEqual(isolationCalls[0].repoId, "repo_abc")
    XCTAssertEqual(isolationCalls[0].checkoutId, "chk_xyz")
    XCTAssertEqual(isolationCalls[0].policy, "isolated")
    XCTAssertEqual(isolationCalls[1].policy, "current")
  }

  @MainActor
  func testNavigationAmbiguityUnexpectedUrlAndInlineCardStrictTypes() async throws {
    let appearanceStore = ForgeAppearanceStore()
    let controller = ForgeClientSettingsRpcController(
      workspace: nil,
      appearanceStore: appearanceStore
    )

    let ambiguous1 = try await controller.handle(
      method: "settings.navigate",
      params: ["settingsTab": "appearance", "destination": "knowledge"]
    ) as? [String: Any]
    XCTAssertEqual(ambiguous1?["ok"] as? Bool, false)
    XCTAssertEqual(ambiguous1?["error"] as? String, "AMBIGUOUS_NAVIGATION_TARGET")

    let ambiguous2 = try await controller.handle(
      method: "settings.navigate",
      params: ["destination": "knowledge", "browserAction": "close"]
    ) as? [String: Any]
    XCTAssertEqual(ambiguous2?["ok"] as? Bool, false)
    XCTAssertEqual(ambiguous2?["error"] as? String, "AMBIGUOUS_NAVIGATION_TARGET")

    let strayUrlOnClose = try await controller.handle(
      method: "settings.navigate",
      params: ["browserAction": "close", "url": "https://example.com"]
    ) as? [String: Any]
    XCTAssertEqual(strayUrlOnClose?["ok"] as? Bool, false)
    XCTAssertEqual(strayUrlOnClose?["error"] as? String, "UNEXPECTED_URL_PARAMETER")

    let strayUrlOnDest = try await controller.handle(
      method: "settings.navigate",
      params: ["destination": "knowledge", "url": "https://example.com"]
    ) as? [String: Any]
    XCTAssertEqual(strayUrlOnDest?["ok"] as? Bool, false)
    XCTAssertEqual(strayUrlOnDest?["error"] as? String, "UNEXPECTED_URL_PARAMETER")

    let badKind = try await controller.handle(
      method: "bot.open_inline_card",
      params: ["kind": 123]
    ) as? [String: Any]
    XCTAssertEqual(badKind?["ok"] as? Bool, false)
    XCTAssertEqual(badKind?["error"] as? String, "INVALID_INLINE_CARD_KIND")

    let badAutoExpandStr = try await controller.handle(
      method: "bot.open_inline_card",
      params: ["kind": "credentialVault", "autoExpandForm": "yes"]
    ) as? [String: Any]
    XCTAssertEqual(badAutoExpandStr?["ok"] as? Bool, false)
    XCTAssertEqual(badAutoExpandStr?["error"] as? String, "INVALID_AUTO_EXPAND_FORM")

    let badAutoExpandNum = try await controller.handle(
      method: "bot.open_inline_card",
      params: ["kind": "credentialVault", "autoExpandForm": 1]
    ) as? [String: Any]
    XCTAssertEqual(badAutoExpandNum?["ok"] as? Bool, false)
    XCTAssertEqual(badAutoExpandNum?["error"] as? String, "INVALID_AUTO_EXPAND_FORM")

    let badOrigin = try await controller.handle(
      method: "bot.open_inline_card",
      params: ["kind": "credentialVault", "origin": 456]
    ) as? [String: Any]
    XCTAssertEqual(badOrigin?["ok"] as? Bool, false)
    XCTAssertEqual(badOrigin?["error"] as? String, "INVALID_ORIGIN")

    let badAccount = try await controller.handle(
      method: "bot.open_inline_card",
      params: ["kind": "credentialVault", "account": true]
    ) as? [String: Any]
    XCTAssertEqual(badAccount?["ok"] as? Bool, false)
    XCTAssertEqual(badAccount?["error"] as? String, "INVALID_ACCOUNT")
  }

  @MainActor
  func testRemoteRollbackFailureSurfacesClearDiagnostic() async throws {
    let appearanceStore = ForgeAppearanceStore()
    let unknownPrevController = ForgeClientSettingsRpcController(
      workspace: nil,
      appearanceStore: appearanceStore,
      readIsolationPolicy: { _ in nil },
      updateIsolationPolicy: { _, _, _ in },
      updateAccessMode: { _, _ in
        throw ForgeBrowserError.unsupportedAction("access denied")
      }
    )

    do {
      _ = try await unknownPrevController.handle(
        method: "settings.update",
        params: [
          "repoId": "repo_abc",
          "checkoutId": "chk_xyz",
          "isolationPolicy": "isolated",
          "accessMode": "full_access",
        ]
      )
      XCTFail("Expected settings.update to throw when accessMode fails")
    } catch {
      XCTAssertTrue(error.localizedDescription.contains("previous policy was unavailable"))
    }

    var isoCount = 0
    let rollbackFailController = ForgeClientSettingsRpcController(
      workspace: nil,
      appearanceStore: appearanceStore,
      readIsolationPolicy: { _ in "current" },
      updateIsolationPolicy: { _, _, _ in
        isoCount += 1
        if isoCount == 2 {
          throw ForgeBrowserError.unsupportedAction("rollback timeout")
        }
      },
      updateAccessMode: { _, _ in
        throw ForgeBrowserError.unsupportedAction("access denied")
      }
    )

    do {
      _ = try await rollbackFailController.handle(
        method: "settings.update",
        params: [
          "repoId": "repo_abc",
          "checkoutId": "chk_xyz",
          "isolationPolicy": "isolated",
          "accessMode": "full_access",
        ]
      )
      XCTFail("Expected settings.update to throw when rollback fails")
    } catch {
      XCTAssertTrue(error.localizedDescription.contains("rollback failed"))
      XCTAssertTrue(error.localizedDescription.contains("rollback timeout"))
    }
  }

  func testKnowledgeHeadlineAndBodySplitting() {
    let md = KnowledgeWorkspaceView.splitHeadlineAndBody("### 架构原则\n所有状态以控制面为准。")
    XCTAssertEqual(md.headline, "架构原则")
    XCTAssertEqual(md.preview, "所有状态以控制面为准。")

    let chineseSentence = KnowledgeWorkspaceView.splitHeadlineAndBody(
      "工作区隔离策略仅在 Agent 模式展示；Bot 模式默认由助手按需调整。"
    )
    XCTAssertEqual(chineseSentence.headline, "工作区隔离策略仅在 Agent 模式展示")
    XCTAssertEqual(chineseSentence.preview, "Bot 模式默认由助手按需调整。")

    let colonPrefix = KnowledgeWorkspaceView.splitHeadlineAndBody(
      "用户明确全局工作流规则：所有接入 Forge MCP 的开发会话，开工前必须检查活跃 BotRun。"
    )
    XCTAssertEqual(colonPrefix.headline, "用户明确全局工作流规则")
    XCTAssertEqual(colonPrefix.preview, "所有接入 Forge MCP 的开发会话，开工前必须检查活跃 BotRun。")

    let shortSingle = KnowledgeWorkspaceView.splitHeadlineAndBody("简短备忘")
    XCTAssertEqual(shortSingle.headline, "简短备忘")
    XCTAssertEqual(shortSingle.preview, "")
  }

  func testPromotedWorkflowsByMemoryIdMappingAndDeduplication() {
    func makeWorkflow(_ id: String, originMemoryId: String?) -> WorkflowCatalogItem {
      WorkflowCatalogItem(
        workflowId: id, version: "1.0.0", engine: "declarative",
        title: id, description: nil, scopeKind: "controller", scopeProjectId: nil,
        status: "active", packageStatus: nil, tags: [], publisherKind: nil,
        riskLevel: nil, requiresApproval: false, capabilityDependencies: [],
        childWorkflowDependencies: [], missingCapabilityBindings: [],
        missingChildWorkflows: [], revision: 1, inputContract: [],
        configSchema: [], configUiJSON: nil, bindingsContract: [],
        permissions: [], config: nil, graph: nil,
        originMemoryId: originMemoryId, originRunId: nil
      )
    }

    let catalog = [
      makeWorkflow("wf-release", originMemoryId: "MEM-Release-01"),
      makeWorkflow("wf-release-dup", originMemoryId: "mem-release-01"),
      makeWorkflow("wf-release", originMemoryId: "mem-release-01"),
      makeWorkflow("wf-orphan", originMemoryId: "   "),
      makeWorkflow("wf-no-origin", originMemoryId: nil),
    ]
    let map = KnowledgeWorkspaceDetailPane.promotedWorkflowsByMemoryId(from: catalog)
    XCTAssertEqual(map.keys.count, 1)
    XCTAssertEqual(map["mem-release-01"]?.map(\.workflowId), ["wf-release", "wf-release-dup"])
  }

  func testTaskEvidenceHumanization() {
    let obs = TaskAcceptanceSectionView.humanizedEvidenceLabel(
      for: "PLG-OBS-9672494d7838070206a4bacf"
    )
    XCTAssertTrue(obs.contains("#967249"))
    XCTAssertFalse(obs.contains("PLG-OBS-"))

    let ev = TaskAcceptanceSectionView.humanizedEvidenceLabel(for: "EV-abcdef123456")
    XCTAssertTrue(ev.contains("#abcdef"))
    XCTAssertFalse(ev.contains("EV-"))

    let run = TaskAcceptanceSectionView.humanizedEvidenceLabel(for: "RUN-1234567890")
    XCTAssertTrue(run.contains("#123456"))

    let plain = TaskAcceptanceSectionView.humanizedEvidenceLabel(for: "swift test passed (416/416)")
    XCTAssertEqual(plain, "swift test passed (416/416)")
  }

  func testAccessModeNormalizationSupportsAskAliasAndCanonicalModes() {
    XCTAssertEqual(ForgeClientSettingsRpcController.normalizeAccessMode("request"), "request")
    XCTAssertEqual(ForgeClientSettingsRpcController.normalizeAccessMode("ask"), "request")
    XCTAssertEqual(ForgeClientSettingsRpcController.normalizeAccessMode("FULL_ACCESS"), "full_access")
    XCTAssertNil(ForgeClientSettingsRpcController.normalizeAccessMode("invalid"))
  }

  func testRuntimeConnectionTitleLocalizesConnectPrefixVariant() {
    let localized = SettingsRuntimeSection.localizedConnectionTitle("Connect OpenAI Secure MCP Tunnel")
    XCTAssertFalse(localized.lowercased().contains("openai"))
    XCTAssertFalse(localized.lowercased().contains("tunnel"))
  }
}
