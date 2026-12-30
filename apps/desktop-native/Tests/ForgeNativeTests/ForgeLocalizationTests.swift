import XCTest

@testable import ForgeNative

final class ForgeLocalizationTests: XCTestCase {
  private var resourcesRoot: URL {
    URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent("Sources/ForgeLocalization/Resources")
  }

  private func parseStringsFile(at url: URL) throws -> (
    dict: [String: String], duplicates: [String]
  ) {
    let text = try String(contentsOf: url, encoding: .utf8)
    let regex = try NSRegularExpression(
      pattern: #"^\s*"((?:[^"\\]|\\.)*)"\s*=\s*"((?:[^"\\]|\\.)*)"\s*;\s*$"#,
      options: [.anchorsMatchLines]
    )
    let nsText = text as NSString
    let matches = regex.matches(in: text, range: NSRange(location: 0, length: nsText.length))
    var dict: [String: String] = [:]
    var duplicates: [String] = []
    for match in matches {
      let key = nsText.substring(with: match.range(at: 1))
      let val = nsText.substring(with: match.range(at: 2))
      if dict[key] != nil {
        duplicates.append(key)
      }
      dict[key] = val
    }
    return (dict, duplicates)
  }

  func testChineseAndEnglishStringTablesHaveFullKeyParityAndNonEmptyValues() throws {
    let zhURL = resourcesRoot.appendingPathComponent("zh-Hans.lproj/Localizable.strings")
    let enURL = resourcesRoot.appendingPathComponent("en.lproj/Localizable.strings")
    XCTAssertTrue(FileManager.default.fileExists(atPath: zhURL.path))
    XCTAssertTrue(FileManager.default.fileExists(atPath: enURL.path))

    let zh = try parseStringsFile(at: zhURL)
    let en = try parseStringsFile(at: enURL)

    XCTAssertGreaterThanOrEqual(zh.dict.count, 100, "Expected populated zh-Hans string table")
    XCTAssertTrue(zh.duplicates.isEmpty, "Duplicate zh-Hans keys: \(zh.duplicates)")
    XCTAssertTrue(en.duplicates.isEmpty, "Duplicate en keys: \(en.duplicates)")

    let zhKeys = Set(zh.dict.keys)
    let enKeys = Set(en.dict.keys)
    let missingInEn = zhKeys.subtracting(enKeys).sorted()
    let missingInZh = enKeys.subtracting(zhKeys).sorted()

    XCTAssertTrue(missingInEn.isEmpty, "Keys missing in en.lproj: \(missingInEn)")
    XCTAssertTrue(missingInZh.isEmpty, "Keys missing in zh-Hans.lproj: \(missingInZh)")

    for (k, v) in zh.dict {
      XCTAssertFalse(
        v.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, "Empty zh-Hans value for \(k)")
    }
    for (k, v) in en.dict {
      XCTAssertFalse(
        v.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, "Empty en value for \(k)")
    }
  }

  func testRuntimeLookupResolvesChineseEnglishAndFormattedStrings() {
    XCTAssertEqual(L10n.t("settings.backToApp", language: .zhHans), "返回应用")
    XCTAssertEqual(L10n.t("settings.backToApp", language: .en), "Back to App")

    XCTAssertEqual(L10n.t("nav.bot", language: .zhHans), "指挥台")
    XCTAssertEqual(L10n.t("nav.bot", language: .en), "Mission")

    XCTAssertEqual(L10n.t("sidebar.pinned", language: .zhHans), "已置顶")
    XCTAssertEqual(L10n.t("sidebar.pinned", language: .en), "Pinned")

    XCTAssertEqual(
      L10n.t("shell.returnToBot", language: .zhHans, "Forge Bot"),
      "返回 Forge Bot"
    )
    XCTAssertEqual(
      L10n.t("shell.returnToBot", language: .en, "Forge Bot"),
      "Back to Forge Bot"
    )

    XCTAssertEqual(
      L10n.t("menubar.activeTasks", language: .en, 3),
      "Active Tasks (3)"
    )
  }

  @MainActor
  func testLanguageStoreLiveSwitchingUpdatesResolvedTitles() {
    let store = ForgeLanguageStore.shared
    let original = store.language
    defer { store.language = original }

    store.language = .en
    XCTAssertEqual(DetaillessDestination.settings.title, "Settings")
    XCTAssertEqual(SettingsTab.general.title, "Appearance & General")
    XCTAssertEqual(ForgeAppearanceMode.dark.title, "Dark")

    store.language = .zhHans
    XCTAssertEqual(DetaillessDestination.settings.title, "设置")
    XCTAssertEqual(SettingsTab.general.title, "外观与通用")
    XCTAssertEqual(ForgeAppearanceMode.dark.title, "暗色")
  }

  @MainActor
  func testLocalAgentToolCatalogDisplayTitlesAreLocalizedInBothLanguages() {
    let store = ForgeLanguageStore.shared
    let original = store.language
    defer { store.language = original }

    let localTools = [
      "read_file", "search_code", "git_status", "git_diff", "git_commit",
      "run_command", "patch_plan", "apply_patch", "process_status", "process_cancel",
      "recall_knowledge", "record_learning", "memory_feedback", "forge_extensions",
      "forge_task_list", "forge_task_admit", "forge_task_revise", "forge_project",
      "forge_context", "forge_status", "forge_capability_execute",
    ]

    for language in [ForgeAppLanguage.zhHans, ForgeAppLanguage.en] {
      store.language = language
      for tool in localTools {
        let title = AgentLiveActivityEvent.displayTitle(for: tool)
        XCTAssertNotEqual(
          title, tool,
          "Expected localized display title for \(tool) in \(language.rawValue), got raw tool name"
        )
        XCTAssertFalse(
          title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
          "Expected non-empty display title for \(tool) in \(language.rawValue)"
        )
      }
    }
  }

  @MainActor
  func testRuntimeConnectionTitlesLocalizeKnownBridgeLabels() {
    let store = ForgeLanguageStore.shared
    let original = store.language
    defer { store.language = original }

    store.language = .zhHans
    XCTAssertEqual(
      SettingsRuntimeSection.localizedConnectionTitle("Forge controller configured"),
      "本地服务配置"
    )
    XCTAssertEqual(
      SettingsRuntimeSection.localizedConnectionTitle("OpenAI Secure MCP Tunnel"),
      "安全连接通道"
    )
    XCTAssertEqual(
      SettingsRuntimeSection.localizedConnectionTitle("Custom Endpoint"),
      "Custom Endpoint"
    )

    store.language = .en
    XCTAssertEqual(
      SettingsRuntimeSection.localizedConnectionTitle("Forge controller configured"),
      "Local Service Setup"
    )
    XCTAssertEqual(
      SettingsRuntimeSection.localizedConnectionTitle("OpenAI Secure MCP Tunnel"),
      "Secure Connection Channel"
    )
  }

  @MainActor
  func testRuntimeCleanupKindsAndArtifactLiveBadgeLocalizeInBothLanguages() {
    let store = ForgeLanguageStore.shared
    let original = store.language
    defer { store.language = original }

    store.language = .zhHans
    XCTAssertEqual(SettingsRuntimeSection.localizedCleanupKind("local_job"), "本地任务")
    XCTAssertEqual(SettingsRuntimeSection.localizedCleanupKind("legacy_run"), "历史运行")
    XCTAssertEqual(L10n.t("artifacts.badge.live"), "实时")

    store.language = .en
    XCTAssertEqual(SettingsRuntimeSection.localizedCleanupKind("local_job"), "Local Job")
    XCTAssertEqual(SettingsRuntimeSection.localizedCleanupKind("legacy_run"), "Legacy Run")
    XCTAssertEqual(L10n.t("artifacts.badge.live"), "Live")
  }

  func testSecurityScanFindingLocalizesByKeyAndFallsBackForUnknownRule() {
    let known = LocalSecurityFindingItem(
      id: "apple-script-exec:/tmp/hooks.json:0",
      ruleId: "apple-script-exec",
      titleKey: "securityScan.rule.apple-script-exec.title",
      detailKey: "securityScan.rule.apple-script-exec.detail",
      severity: "medium",
      sourceId: "repo-codex-hooks",
      filePath: "/tmp/hooks.json",
      title: "AppleScript automation execution",
      detail: "Detected osascript invocation.",
      snippet: "osascript -e 'beep'",
      reviewed: false
    )
    XCTAssertEqual(known.localizedTitle(language: .zhHans), "AppleScript 自动执行")
    XCTAssertEqual(known.localizedTitle(language: .en), "AppleScript automation execution")
    XCTAssertTrue(known.localizedDetail(language: .zhHans).contains("osascript"))
    XCTAssertTrue(known.localizedDetail(language: .en).contains("osascript"))

    let sizeLimit = LocalSecurityFindingItem(
      id: "invalid-json-config:/tmp/big.json:1",
      ruleId: "invalid-json-config",
      titleKey: "securityScan.rule.config-size-limit.title",
      detailKey: "securityScan.rule.config-size-limit.detail",
      severity: "medium",
      sourceId: "repo-claude-settings",
      filePath: "/tmp/big.json",
      title: "Config file exceeds security scan size limit",
      detail: "Config file exceeds 512 KB and could not be fully audited statically.",
      snippet: "size=999999 bytes",
      reviewed: false
    )
    XCTAssertEqual(sizeLimit.localizedTitle(language: .zhHans), "配置文件体积超过安全扫描上限")
    XCTAssertEqual(
      sizeLimit.localizedTitle(language: .en), "Config file exceeds security scan size limit")

    let unknown = LocalSecurityFindingItem(
      id: "future-rule:/tmp/a:2",
      ruleId: "future-rule",
      severity: "low",
      sourceId: "repo-codex-hooks",
      filePath: "/tmp/a",
      title: "Fallback English Title",
      detail: "Fallback English Detail",
      snippet: "",
      reviewed: false
    )
    XCTAssertEqual(unknown.localizedTitle(language: .zhHans), "Fallback English Title")
    XCTAssertEqual(unknown.localizedDetail(language: .en), "Fallback English Detail")
    XCTAssertNil(L10n.tIfExists("nonexistent.localization.key.xyz", language: .zhHans))
  }

  func testLocalizedTurnOutputRendersPauseCodesInBothLanguages() {
    let budgetResponse: [String: Any] = [
      "output": "Fallback English output",
      "pauseCode": "tool_call_budget_limit",
      "pauseParams": ["totalCalls": 40],
      "toolActivityCount": 40,
      "toolEvents": [
        ["name": "apply_patch", "ok": true, "requestId": "effect-123"]
      ],
    ]
    let zhBudget = NativeWorkspace.localizedTurnOutput(from: budgetResponse, language: .zhHans)
    XCTAssertTrue(zhBudget.contains("工具调用预算上限"))
    XCTAssertTrue(zhBudget.contains("40"))
    XCTAssertTrue(zhBudget.contains("成功回执"))

    let enBudget = NativeWorkspace.localizedTurnOutput(from: budgetResponse, language: .en)
    XCTAssertTrue(enBudget.contains("tool call budget limit"))
    XCTAssertTrue(enBudget.contains("40"))
    XCTAssertTrue(enBudget.contains("ok"))

    let processResponse: [String: Any] = [
      "output": "Fallback process pause",
      "pauseCode": "process_terminal_unconfirmed",
      "pauseParams": ["processId": "proc_xyz_99", "totalCalls": 2],
    ]
    let zhProc = NativeWorkspace.localizedTurnOutput(from: processResponse, language: .zhHans)
    XCTAssertTrue(zhProc.contains("proc_xyz_99"))
    XCTAssertTrue(zhProc.contains("尚未确认终态"))

    let enProc = NativeWorkspace.localizedTurnOutput(from: processResponse, language: .en)
    XCTAssertTrue(enProc.contains("proc_xyz_99"))
    XCTAssertTrue(enProc.contains("terminal state is not confirmed yet"))
  }

  @MainActor
  func testCodexErrorCodesLocalizeInBothLanguages() {
    let store = ForgeLanguageStore.shared
    let original = store.language
    defer { store.language = original }

    store.language = .zhHans
    let zhLimit = NativeWorkspace.agentTurnFailure(
      "FORGE_DESKTOP_CODEX_USAGE_LIMIT_EXCEEDED: quota", toolName: nil)
    XCTAssertEqual(zhLimit.message, "ChatGPT Codex 额度已达上限：quota")
    XCTAssertFalse(zhLimit.effectReviewRequired)

    store.language = .en
    let enLimit = NativeWorkspace.agentTurnFailure(
      "FORGE_DESKTOP_CODEX_USAGE_LIMIT_EXCEEDED: quota", toolName: nil)
    XCTAssertEqual(enLimit.message, "ChatGPT Codex usage limit reached: quota")
    XCTAssertFalse(enLimit.effectReviewRequired)
  }

  @MainActor
  func testBridgeErrorLocalizerHandlesHttpStatusesAndCategoryPrefixes() {
    let store = ForgeLanguageStore.shared
    let original = store.language
    defer { store.language = original }

    store.language = .zhHans
    XCTAssertEqual(
      ForgeBridgeErrorLocalizer.localize("FORGE_DESKTOP_API_HTTP_503"),
      "API 请求失败（HTTP 503）。"
    )
    XCTAssertEqual(
      ForgeBridgeErrorLocalizer.localize("FORGE_DESKTOP_API_MODELS_HTTP_401"),
      "获取模型列表失败（HTTP 401）。"
    )
    let zhEndpoint = NativeWorkspace.agentTurnFailure("FORGE_DESKTOP_API_ENDPOINT_UNSAFE")
    XCTAssertTrue(zhEndpoint.message.contains("API 接口地址无效或已被拦截"))
    XCTAssertFalse(zhEndpoint.message.contains("FORGE_DESKTOP_"))

    let zhUnknown = ForgeBridgeErrorLocalizer.localizeWithDiagnostics(
      "FORGE_DESKTOP_FUTURE_INTERNAL_CODE"
    )
    XCTAssertNotNil(zhUnknown)
    XCTAssertFalse(zhUnknown?.message.contains("FORGE_DESKTOP_") ?? true)
    XCTAssertEqual(zhUnknown?.diagnosticDetail, "FORGE_DESKTOP_FUTURE_INTERNAL_CODE")

    let zhNotice = ForgeBridgeErrorLocalizer.presentableNotice(
      "保存失败：FORGE_DESKTOP_LOCAL_VAULT_LOCKED"
    )
    XCTAssertFalse(zhNotice.message.contains("FORGE_DESKTOP_"))
    XCTAssertEqual(zhNotice.diagnosticDetail, "保存失败：FORGE_DESKTOP_LOCAL_VAULT_LOCKED")

    let zhPlain = ForgeBridgeErrorLocalizer.presentableNotice("操作已完成")
    XCTAssertEqual(zhPlain.message, "操作已完成")
    XCTAssertNil(zhPlain.diagnosticDetail)

    let zhProc = NativeWorkspace.localizedTurnOutput(
      from: [
        "output": "Fallback",
        "pauseCode": "process_terminal_unconfirmed",
        "pauseParams": ["processId": "proc_abc_123"],
      ],
      language: .zhHans
    )
    XCTAssertFalse(zhProc.contains("process_status"))
    XCTAssertFalse(zhProc.contains("process_cancel"))

    store.language = .en
    XCTAssertEqual(
      ForgeBridgeErrorLocalizer.localize("FORGE_DESKTOP_API_HTTP_503"),
      "API request failed with HTTP 503."
    )
    let enVault = NativeWorkspace.agentTurnFailure("FORGE_DESKTOP_LOCAL_VAULT_LOCKED")
    XCTAssertTrue(enVault.message.contains("Local secure vault operation failed"))
    XCTAssertFalse(enVault.message.contains("FORGE_DESKTOP_"))
    XCTAssertNil(ForgeBridgeErrorLocalizer.localize("plain non-bridge error"))

    let enUnknown = ForgeBridgeErrorLocalizer.localizeWithDiagnostics(
      "FORGE_DESKTOP_FUTURE_INTERNAL_CODE"
    )
    XCTAssertNotNil(enUnknown)
    XCTAssertFalse(enUnknown?.message.contains("FORGE_DESKTOP_") ?? true)
    XCTAssertEqual(enUnknown?.diagnosticDetail, "FORGE_DESKTOP_FUTURE_INTERNAL_CODE")

    let enProc = NativeWorkspace.localizedTurnOutput(
      from: [
        "output": "Fallback",
        "pauseCode": "process_terminal_unconfirmed",
        "pauseParams": ["processId": "proc_abc_123"],
      ],
      language: .en
    )
    XCTAssertFalse(enProc.contains("process_status"))
    XCTAssertFalse(enProc.contains("process_cancel"))
  }

  func testContextualNoticeAndWorkflowErrorDekernelization() {
    let zhRaw = ForgeBridgeErrorLocalizer.contextualNotice(
      "NSURLErrorDomain Code=-1004 Could not connect",
      fallbackKey: "settings.runtime.mcp.loadFailed",
      language: .zhHans
    )
    XCTAssertEqual(zhRaw.message, "无法读取 MCP 服务状态，请重试或展开技术详情。")
    XCTAssertEqual(zhRaw.diagnosticDetail, "NSURLErrorDomain Code=-1004 Could not connect")

    let enBridge = ForgeBridgeErrorLocalizer.contextualNotice(
      "FORGE_DESKTOP_LOCAL_VAULT_LOCKED",
      fallbackKey: "settings.runtime.mcp.loadFailed",
      language: .en
    )
    XCTAssertTrue(enBridge.message.contains("Local secure vault operation failed"))
    XCTAssertFalse(enBridge.message.contains("FORGE_DESKTOP_"))
    XCTAssertEqual(enBridge.diagnosticDetail, "FORGE_DESKTOP_LOCAL_VAULT_LOCKED")

    struct DummyBridgeError: LocalizedError {
      let errorDescription: String?
    }
    let wfZh = WorkflowGovernanceStore.localizedOperationError(
      DummyBridgeError(errorDescription: "FORGE_DESKTOP_WORKFLOW_POLICIES_DENIED"),
      templateKey: "workflow.governance.saveConfigFailed",
      language: .zhHans
    )
    XCTAssertFalse(wfZh.contains("FORGE_DESKTOP_"))
    XCTAssertTrue(wfZh.contains("保存工作流配置失败"))

    let wfEn = WorkflowGovernanceStore.localizedOperationError(
      DummyBridgeError(errorDescription: "raw stacktrace line 42"),
      templateKey: "workflow.governance.executionFailed",
      language: .en
    )
    XCTAssertFalse(wfEn.contains("stacktrace"))
    XCTAssertTrue(wfEn.contains("Execution failed:"))
  }

  func testExtendedPosixSocketAndAppleDomainDekernelizationAndWordBoundaries() {
    let extendedSamples = [
      "EPIPE: broken pipe",
      "ENETUNREACH: network is unreachable",
      "ECONNABORTED: software caused connection abort",
      "EWOULDBLOCK: operation would block",
      "EADDRNOTAVAIL: can't assign requested address",
      "NSOSStatusErrorDomain Code=-50",
      "kCFErrorDomainCFNetwork Code=-1009",
      "WKErrorDomain error 4",
    ]
    for sample in extendedSamples {
      for language in [ForgeAppLanguage.en, ForgeAppLanguage.zhHans] {
        let presentable = ForgeBridgeErrorLocalizer.presentableNotice(sample, language: language)
        XCTAssertEqual(
          presentable.message,
          L10n.t("bridge.error.generic", language: language),
          "Expected dekernelized generic message for \(sample) (\(language))"
        )
        XCTAssertEqual(presentable.diagnosticDetail, sample)

        let contextual = ForgeBridgeErrorLocalizer.contextualNotice(
          sample,
          fallbackKey: "settings.runtime.mcp.loadFailed",
          language: language
        )
        XCTAssertEqual(
          contextual.message,
          L10n.t("settings.runtime.mcp.loadFailed", language: language),
          "Expected contextual fallback for \(sample) (\(language))"
        )
        XCTAssertEqual(contextual.diagnosticDetail, sample)
      }
    }

    let safeIdentifiers = [
      "PREPIPE validation completed.",
      "MEIO configuration saved.",
      "MYEEXIST record preserved.",
    ]
    for message in safeIdentifiers {
      for language in [ForgeAppLanguage.en, ForgeAppLanguage.zhHans] {
        let presentable = ForgeBridgeErrorLocalizer.presentableNotice(message, language: language)
        XCTAssertEqual(presentable.message, message)
        XCTAssertNil(presentable.diagnosticDetail)

        let contextual = ForgeBridgeErrorLocalizer.contextualNotice(
          message,
          fallbackKey: "settings.runtime.mcp.loadFailed",
          language: language
        )
        XCTAssertEqual(
          contextual.message,
          L10n.t("settings.runtime.mcp.loadFailed", language: language)
        )
        XCTAssertEqual(contextual.diagnosticDetail, message)
      }
    }
  }

  @MainActor
  func testPersistenceErrorInterpolationDekernelizesBridgeCodes() {
    let store = ForgeLanguageStore.shared
    let original = store.language
    defer { store.language = original }

    store.language = .zhHans
    let zhPersistence = L10n.t(
      "workspace.persistence.saveThreadFailed",
      ForgeBridgeErrorLocalizer.presentableNotice("FORGE_DESKTOP_API_HTTP_503").message
    )
    XCTAssertFalse(zhPersistence.contains("FORGE_DESKTOP_"))
    XCTAssertTrue(zhPersistence.contains("HTTP 503"))

    store.language = .en
    let enPersistence = L10n.t(
      "workspace.persistence.saveThreadFailed",
      ForgeBridgeErrorLocalizer.presentableNotice("FORGE_DESKTOP_API_HTTP_503").message
    )
    XCTAssertFalse(enPersistence.contains("FORGE_DESKTOP_"))
    XCTAssertTrue(enPersistence.contains("HTTP 503"))
  }
}
