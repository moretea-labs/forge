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
      ui: ForgeSubsystemUISpec(mode: .sdui, entry: "view.json"),
      actions: [
        ForgeSubsystemActionSpec(
          name: "fetch_snapshot",
          description: "Read state",
          readOnly: true,
          capabilityId: "bot.control",
          capabilityAction: "orchestration_snapshot"
        ),
        ForgeSubsystemActionSpec(
          name: "run_flow",
          description: "Run workflow",
          readOnly: false,
          workflowId: "wf.release.verify"
        ),
      ],
      updatedAt: "2026-12-10T00:00:00.000Z"
    )
    XCTAssertEqual(subsystem.actions.map(\.backendKind), ["capability", "workflow"])
    coordinator.applyCatalog(entries: [entry], components: [], subsystems: [subsystem])

    let legacyNativeJSON = #"{"mode":"native_bundle","entry":"main"}"#.data(using: .utf8)!
    XCTAssertThrowsError(
      try JSONDecoder().decode(ForgeSubsystemUISpec.self, from: legacyNativeJSON))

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
    XCTAssertNil(ForgeComponentPayload.parse(#"{"componentId":"card","payload":"hello"}"#))
    XCTAssertNil(ForgeComponentPayload.parse(#"{"componentId":"card","payload":123}"#))
    XCTAssertNil(ForgeComponentPayload.parse(#"{"componentId":"card","payload":true}"#))
    XCTAssertNil(ForgeComponentPayload.parse(#"{"componentId":"card","payload":null}"#))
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
      manifestTemplate:
        #"{"title":"{{symbol}} 快照","blocks":[{"type":"key_value","items":[{"label":"金额","value":"{{amount}}"}]}]}"#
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
    XCTAssertTrue(html.contains("FORGE_EXTENSION_INVOKE_TIMEOUT"))
    XCTAssertTrue(html.contains("clearTimeout(entry.timer)"))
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

  func testExtensionContractsDecodeWithOmittedOptionalMetadata() throws {
    let entryJSON =
      #"{"kind":"component","id":"subscription_renewal_reminders","title":"订阅续费提醒","activeVersion":1,"enabled":true,"pendingRestart":false}"#
    let entry = try JSONDecoder().decode(
      ForgeExtensionRegistryEntry.self, from: Data(entryJSON.utf8))
    XCTAssertEqual(entry.tier, .tier1Hot)
    XCTAssertEqual(entry.updatedAt, "")

    let componentJSON =
      #"{"id":"subscription_renewal_reminders","version":1,"enabled":true,"title":"订阅续费提醒","renderer":"declarative_json","template":"{}"}"#
    let comp = try JSONDecoder().decode(ForgeComponentManifest.self, from: Data(componentJSON.utf8))
    XCTAssertEqual(comp.schemaVersion, 1)
    XCTAssertEqual(comp.tier, .tier1Hot)
    XCTAssertEqual(comp.styleTokens, [:])
    XCTAssertEqual(comp.updatedAt, "")
  }

  func testSDUIParsesInteractiveTabsDataTableFormAndChartNodes() {
    let json = #"""
      {
        "title": "ASO & 推广运营子系统",
        "badge": "原生 SDUI",
        "tone": "positive",
        "sections": [
          {
            "type": "tabs",
            "items": [
              {
                "id": "ranks",
                "label": "搜索排名",
                "icon": "magnifyingglass",
                "children": [
                  {
                    "type": "data_table",
                    "title": "App Store 关键词排名",
                    "actionName": "list_keyword_ranks",
                    "columns": [
                      { "key": "keyword", "label": "关键词" },
                      { "key": "rank_position", "label": "排名", "mono": true }
                    ],
                    "searchable": true
                  },
                  {
                    "type": "form",
                    "title": "录入新排名",
                    "actionName": "record_keyword_rank",
                    "submitLabel": "保存排名",
                    "fields": [
                      { "name": "country", "label": "地区", "kind": "select", "options": ["CN", "US"] },
                      { "name": "keyword", "label": "关键词", "kind": "text", "required": true },
                      { "name": "rank_position", "label": "位次", "kind": "number" },
                      { "name": "checked_at", "label": "时间", "kind": "timestamp" }
                    ]
                  }
                ]
              },
              {
                "id": "chart",
                "label": "趋势",
                "children": [
                  {
                    "type": "bar_chart",
                    "title": "渠道线索对比",
                    "points": [
                      { "label": "小红书", "value": 42, "tone": "positive" },
                      { "label": "V2EX", "value": 18, "tone": "accent" }
                    ]
                  }
                ]
              }
            ]
          }
        ]
      }
      """#
    guard let doc = ForgeSDUIDocument.parse(payloadJSON: json) else {
      return XCTFail("Expected SDUI document to parse")
    }
    XCTAssertEqual(doc.title, "ASO & 推广运营子系统")
    XCTAssertEqual(doc.nodes.count, 1)
    guard case .tabs(let tabs) = doc.nodes[0] else {
      return XCTFail("Expected tabs node")
    }
    XCTAssertEqual(tabs.count, 2)
    XCTAssertEqual(tabs[0].children.count, 2)
    guard case .dataTable(let dt) = tabs[0].children[0] else {
      return XCTFail("Expected dataTable node")
    }
    XCTAssertEqual(dt.actionName, "list_keyword_ranks")
    XCTAssertEqual(dt.columns.count, 2)
    XCTAssertTrue(dt.columns[1].monospace)
    guard case .form(let form) = tabs[0].children[1] else {
      return XCTFail("Expected form node")
    }
    XCTAssertEqual(form.actionName, "record_keyword_rank")
    XCTAssertEqual(form.fields.count, 4)
    XCTAssertEqual(form.fields[0].options.count, 2)
    guard case .chart(let chart) = tabs[1].children[0] else {
      return XCTFail("Expected chart node")
    }
    XCTAssertEqual(chart.points.count, 2)

    let extracted = ForgeSDUIDocument.extractRows(from: [
      "data": [["keyword": "肾宝保", "rank_position": 1]]
    ])
    XCTAssertEqual(extracted.count, 1)
    XCTAssertEqual(extracted[0]["keyword"] as? String, "肾宝保")
  }

  func testSDUIEscapeJSONStringContentEscapesControlCharacters() {
    let raw = "a\\b\"c\n\r\t\u{08}\u{0C}\u{00}\u{1F}"
    let escaped = ForgeSDUIDocument.escapeJSONStringContent(raw)
    XCTAssertEqual(escaped, "a\\\\b\\\"c\\n\\r\\t\\b\\f\\u0000\\u001f")
    let json = "{\"v\":\"" + escaped + "\"}"
    let obj = try? JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: String]
    XCTAssertEqual(obj?["v"], raw)
  }

  func testExtensionContractsDecodePluginKindAlongsideComponentAndSubsystem() throws {
    let json = #"""
      [
        {"kind":"component","id":"c1","title":"Card","activeVersion":1,"enabled":true,"tier":"tier1_hot","pendingRestart":false,"updatedAt":""},
        {"kind":"subsystem","id":"s1","title":"Sub","activeVersion":1,"enabled":true,"tier":"tier1_hot","pendingRestart":false,"updatedAt":""},
        {"kind":"plugin","id":"p1","title":"Plug","activeVersion":1,"enabled":true,"tier":"tier1_hot","pendingRestart":false,"updatedAt":""}
      ]
      """#
    let entries = try JSONDecoder().decode(
      [ForgeExtensionRegistryEntry].self, from: Data(json.utf8))
    XCTAssertEqual(entries.count, 3)
    XCTAssertEqual(entries.map(\.kind), [.component, .subsystem, .plugin])
  }
  func testThemeUpdateScriptUpdatesSchemeTokensAndRemovesStaleKeys() {
    let script = ForgeSandboxedWebPolicy.themeUpdateScript(
      styleTokens: ["accent": "#22c55e", "bad;key": "red", "safe": "1px solid #000"],
      previousStyleTokens: ["accent": "#000000", "old-token": "#ffffff"],
      isDark: false
    )
    XCTAssertTrue(script.contains("root.style.colorScheme = 'light';"))
    XCTAssertTrue(script.contains("document.body.style.color = '#111827';"))
    XCTAssertTrue(script.contains("root.style.removeProperty('--forge-old-token');"))
    XCTAssertTrue(script.contains("root.style.setProperty('--forge-accent', \"#22c55e\");"))
    XCTAssertTrue(script.contains("root.style.setProperty('--forge-safe', \"1px solid #000\");"))
    XCTAssertFalse(script.contains("bad;key"))
  }

  func testInlineDiffHelperDetectsClassifiesAndSummarizesUnifiedDiff() {
    let diff = [
      "diff --git a/Sources/App.swift b/Sources/App.swift",
      "index 1111111..2222222 100644",
      "--- a/Sources/App.swift",
      "+++ b/Sources/App.swift",
      "@@ -1,3 +1,4 @@",
      " import Foundation",
      "-let old = true",
      "+let old = false",
      "+let added = 1",
    ].joined(separator: "\n")

    XCTAssertTrue(ForgeInlineDiffHelper.isDiffBlock(language: "diff", code: "x"))
    XCTAssertTrue(ForgeInlineDiffHelper.isDiffBlock(language: "patch", code: "x"))
    XCTAssertTrue(ForgeInlineDiffHelper.isDiffBlock(language: nil, code: diff))
    XCTAssertFalse(ForgeInlineDiffHelper.isDiffBlock(language: "swift", code: diff))
    XCTAssertFalse(
      ForgeInlineDiffHelper.isDiffBlock(language: nil, code: "let a = 1 + 2\nlet b = 3 - 1"))

    XCTAssertEqual(ForgeInlineDiffHelper.classifyLine("diff --git a/x b/x"), .metaHeader)
    XCTAssertEqual(ForgeInlineDiffHelper.classifyLine("--- a/x"), .metaHeader)
    XCTAssertEqual(ForgeInlineDiffHelper.classifyLine("+++ b/x"), .metaHeader)
    XCTAssertEqual(ForgeInlineDiffHelper.classifyLine("@@ -1,2 +1,3 @@"), .hunkHeader)
    XCTAssertEqual(ForgeInlineDiffHelper.classifyLine("+added"), .added)
    XCTAssertEqual(ForgeInlineDiffHelper.classifyLine("-removed"), .removed)
    XCTAssertEqual(ForgeInlineDiffHelper.classifyLine(" context"), .context)

    let summary = ForgeInlineDiffHelper.summarize(diff)
    XCTAssertEqual(summary.additions, 2)
    XCTAssertEqual(summary.deletions, 1)
    XCTAssertEqual(summary.filePaths, ["Sources/App.swift"])

    let deletedDiff = [
      "--- a/Sources/Legacy.swift",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-let gone = true",
    ].joined(separator: "\n")
    let deletedSummary = ForgeInlineDiffHelper.summarize(deletedDiff)
    XCTAssertEqual(deletedSummary.additions, 0)
    XCTAssertEqual(deletedSummary.deletions, 1)
    XCTAssertEqual(deletedSummary.filePaths, ["Sources/Legacy.swift"])
  }

  func testSyntaxHighlighterDetectsLanguagesAndFilePaths() {
    XCTAssertEqual(ForgeSyntaxHighlighter.detectLanguage(hint: "swift"), .swift)
    XCTAssertEqual(ForgeSyntaxHighlighter.detectLanguage(hint: "tsx"), .typescript)
    XCTAssertEqual(ForgeSyntaxHighlighter.detectLanguage(hint: "py"), .python)
    XCTAssertEqual(ForgeSyntaxHighlighter.detectLanguage(filePath: "src/app/index.ts"), .typescript)
    XCTAssertEqual(
      ForgeSyntaxHighlighter.detectLanguage(filePath: "apps/Native/Main.swift"), .swift)
    XCTAssertNil(ForgeSyntaxHighlighter.detectLanguage(hint: "unknownlang"))
    XCTAssertEqual(
      ForgeSyntaxHighlighter.updatedFilePath(
        fromDiffHeaderLine: "+++ b/Sources/App.swift", current: nil),
      "Sources/App.swift"
    )
    XCTAssertEqual(
      ForgeSyntaxHighlighter.updatedFilePath(
        fromDiffHeaderLine: "+++ /dev/null", current: "Sources/Old.swift"),
      "Sources/Old.swift"
    )
  }

  func testSyntaxHighlighterTokenizesSwiftAndDiffLines() {
    let tokens = ForgeSyntaxHighlighter.tokenize(
      "public func greet() { let msg = \"hi\" // note", language: .swift)
    XCTAssertTrue(tokens.contains(ForgeSyntaxHighlighter.Token(kind: .keyword, text: "public")))
    XCTAssertTrue(tokens.contains(ForgeSyntaxHighlighter.Token(kind: .keyword, text: "func")))
    XCTAssertTrue(tokens.contains(ForgeSyntaxHighlighter.Token(kind: .string, text: "\"hi\"")))
    XCTAssertTrue(tokens.contains(ForgeSyntaxHighlighter.Token(kind: .comment, text: "// note")))

    let attrTokens = ForgeSyntaxHighlighter.tokenize(
      "@MainActor final class ViewModel { var count = 42 }", language: .swift)
    XCTAssertTrue(
      attrTokens.contains(ForgeSyntaxHighlighter.Token(kind: .directive, text: "@MainActor")))
    XCTAssertTrue(attrTokens.contains(ForgeSyntaxHighlighter.Token(kind: .type, text: "ViewModel")))
    XCTAssertTrue(attrTokens.contains(ForgeSyntaxHighlighter.Token(kind: .number, text: "42")))

    let rendered = ForgeSyntaxHighlighter.diffAttributedLine(
      "+let x = \"ok\"",
      kind: .added,
      language: .swift,
      isDark: true,
      baseColor: .primary,
      prefixColor: .green
    )
    XCTAssertEqual(String(rendered.characters), "+let x = \"ok\"")
  }
}
