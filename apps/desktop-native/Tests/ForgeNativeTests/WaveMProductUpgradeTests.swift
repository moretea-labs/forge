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
