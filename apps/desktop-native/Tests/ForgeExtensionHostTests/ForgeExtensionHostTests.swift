import XCTest

@testable import ForgeExtensionHost

final class ForgeExtensionHostTests: XCTestCase {
  func testCoordinatorTracksTier2PendingRestartAndFallback() {
    let coordinator = ForgeExtensionHostCoordinator()
    let entry = ForgeExtensionRegistryEntry(
      kind: .subsystem,
      id: "investment-tracker",
      title: "Investment Tracker",
      activeVersion: 2,
      enabled: true,
      tier: .tier2Restart,
      pendingRestart: true,
      updatedAt: "2026-12-10T00:00:00.000Z"
    )
    let subsystem = ForgeSubsystemManifest(
      id: "investment-tracker",
      version: 2,
      enabled: true,
      tier: .tier2Restart,
      title: "Investment Tracker",
      description: "Portfolio subsystem",
      ui: ForgeSubsystemUISpec(
        mode: .nativeBundle, entry: "main", nativeBundleId: "com.forge.invest"),
      updatedAt: "2026-12-10T00:00:00.000Z"
    )
    coordinator.applyCatalog(entries: [entry], components: [], subsystems: [subsystem])

    XCTAssertEqual(coordinator.pendingRestartIDs, ["investment-tracker"])
    XCTAssertThrowsError(try coordinator.resolveSubsystemForDisplay(id: "investment-tracker")) {
      error in
      XCTAssertEqual(
        error as? ForgeExtensionDispatchError, .pendingRestartRequired("investment-tracker"))
    }

    XCTAssertEqual(coordinator.recordRenderFailure(id: "mail-summary", failedVersion: 2), 1)
    XCTAssertEqual(coordinator.failedVersionFallbacks["mail-summary"], 1)
  }

  func testSandboxedWebPolicyBlocksFileAndHttpNavigations() {
    XCTAssertTrue(ForgeSandboxedWebPolicy.isAllowedNavigationURL(URL(string: "about:blank")))
    XCTAssertFalse(
      ForgeSandboxedWebPolicy.isAllowedNavigationURL(URL(string: "file:///etc/passwd")))
    XCTAssertFalse(
      ForgeSandboxedWebPolicy.isAllowedNavigationURL(URL(string: "https://example.com")))
    let html = ForgeSandboxedWebPolicy.wrapHTMLDocument(
      body: "<p>OK</p>", styleTokens: ["accent": "#6366f1"])
    XCTAssertTrue(html.contains("--forge-accent: #6366f1;"))
    XCTAssertTrue(html.contains("Content-Security-Policy"))
  }

  func testComponentPayloadParserHandlesValidAndInvalidInputs() {
    let parsed = ForgeComponentPayload.parse(
      #"{"componentId":"mail-summary-card","payload":{"count":12}}"#)
    XCTAssertEqual(parsed?.componentId, "mail-summary-card")
    XCTAssertEqual(parsed?.payloadJSON, #"{"count":12}"#)
    XCTAssertNil(ForgeComponentPayload.parse("not json"))
    XCTAssertNil(ForgeComponentPayload.parse(#"{"componentId":""}"#))
  }

  func testSandboxedWebPolicySanitizesTokensAndEscapesPayloadXSS() {
    let html = ForgeSandboxedWebPolicy.wrapHTMLDocument(
      body: "<div id='root'></div>",
      styleTokens: [
        "accent": "#6366f1",
        "bad;key": "red",
        "evil": "red; }</style><script>alert(1)</script>",
        "bg": "url(https://evil.example/a.png)",
      ],
      payloadJSON: #"{"html":"</script><script>alert(1)</script>"}"#,
      isDark: false
    )
    XCTAssertTrue(html.contains("--forge-accent: #6366f1;"))
    XCTAssertFalse(html.contains("bad;key"))
    XCTAssertFalse(html.contains("alert(1)</script>"))
    XCTAssertFalse(html.contains("url(https://evil.example"))
    XCTAssertTrue(html.contains("color-scheme: light;"))
    XCTAssertTrue(html.contains("window.forge ="))
    XCTAssertTrue(html.contains("\\u003c/script\\u003e"))
  }

  func testSDUIDocumentParsesAllPrimitivesAndTemplates() {
    let raw = #"""
    {
      "title": "投资组合概览",
      "badge": "实时",
      "tone": "positive",
      "blocks": [
        { "type": "kpi_row", "items": [{ "label": "总市值", "value": "$128,400", "delta": "+3.2%", "tone": "positive" }] },
        { "type": "key_value", "items": [{ "label": "基准", "value": "SPY", "mono": true }] },
        { "type": "progress", "label": "年度目标", "value": 72, "max": 100 },
        { "type": "table", "headers": ["标的", "净额"], "rows": [["AAPL", "$42,000"]] },
        { "type": "actions", "items": [{ "label": "深入分析", "actionType": "ask_bot", "prompt": "分析持仓风险" }] }
      ]
    }
    """#
    let payload = ForgeComponentPayload.parse(raw)
    XCTAssertEqual(payload?.componentId, "declarative_json")

    let doc = ForgeSDUIDocument.parse(payloadJSON: payload?.payloadJSON ?? "")
    XCTAssertEqual(doc?.title, "投资组合概览")
    XCTAssertEqual(doc?.badge, "实时")
    XCTAssertEqual(doc?.tone, .positive)
    XCTAssertEqual(doc?.nodes.count, 5)

    let templated = ForgeSDUIDocument.parse(
      payloadJSON: #"{"symbol":"NVDA","amount":"15000"}"#,
      manifestTemplate: #"{"title":"{{symbol}} 快照","blocks":[{"type":"key_value","items":[{"label":"金额","value":"{{amount}}"}]}]}"#
    )
    XCTAssertEqual(templated?.title, "NVDA 快照")
    XCTAssertEqual(templated?.nodes.count, 1)
  }

  func testSandboxedWebPolicyIncludesSyscallAndEventBusAPIs() {
    let html = ForgeSandboxedWebPolicy.wrapHTMLDocument(body: "<p>bus</p>")
    XCTAssertTrue(html.contains("syscall:"))
    XCTAssertTrue(html.contains("askBot:"))
    XCTAssertTrue(html.contains("emitDecision:"))
    XCTAssertTrue(html.contains("openSubsystem:"))
    XCTAssertTrue(html.contains("onEvent:"))
    XCTAssertTrue(html.contains("__forgeDispatchEvent"))
  }

  func testContentBlockParsesMarkdownChecklistWithMinimalMetadata() {
    let md = """
      ## Plan
      - [ ] 收敛渲染子系统 [status: running] [ref: #649] [detail: 共享 ForgeContentRenderView]
        - [x] 提取解析器 [ref: #751]
      """
    let blocks = ForgeContentBlock.parse(md)
    XCTAssertEqual(blocks.count, 2)
    guard case .list(let items) = blocks[1] else {
      return XCTFail("Expected list block")
    }
    XCTAssertEqual(items.count, 2)
    XCTAssertEqual(items[0].checked, false)
    XCTAssertEqual(items[0].text, "收敛渲染子系统")
    XCTAssertEqual(items[0].status, "running")
    XCTAssertEqual(items[0].ref, "#649")
    XCTAssertEqual(items[0].detail, "共享 ForgeContentRenderView")
    XCTAssertEqual(items[1].checked, true)
    XCTAssertEqual(items[1].indent, 1)
    XCTAssertEqual(items[1].ref, "#751")
  }
}
