import XCTest
@testable import ForgeNative

final class BotMessagePresentationTests: XCTestCase {
  func testShortStructuredRepliesDoNotPromoteToMarkdownDocumentCard() {
    let shortHeading = "## 更新说明\n\n- 修复了按钮对齐\n- 优化了响应速度"
    let shortCode = "改一下这里就行：\n```swift\nlet count = 1\n```"
    let shortQuote = "确认好了。\n\n> 已按最新配置生效。"
    XCTAssertFalse(BotMarkdownReaderSheet.shouldPromoteToDocumentCard(shortHeading))
    XCTAssertFalse(BotMarkdownReaderSheet.shouldPromoteToDocumentCard(shortCode))
    XCTAssertFalse(BotMarkdownReaderSheet.shouldPromoteToDocumentCard(shortQuote))
  }

  func testLongMultiSectionDocumentPromotesToMarkdownDocumentCard() {
    let section = String(repeating: "这是一段结构化的方案说明与验收细节。", count: 16)
    // Ordinary multi-section chat replies stay inline without an explicit doc fence.
    let ordinaryLongReply = "## 背景\n\n\(section)\n\n## 方案\n\n\(section)\n\n## 验收\n\n\(section)"
    XCTAssertFalse(BotMarkdownReaderSheet.shouldPromoteToDocumentCard(ordinaryLongReply))

    // Explicit standalone Markdown document fences promote to a document card.
    let explicitDoc = "```markdown\n# 方案说明\n\n## 背景\n\n\(section)\n\n## 方案\n\n\(section)\n```"
    XCTAssertTrue(BotMarkdownReaderSheet.shouldPromoteToDocumentCard(explicitDoc))
  }

  func testSplitIntoBubblesSplitsSectionsAndPreservesCodeFences() {
    let text = """
    ## 第一部分

    \(String(repeating: "这是一段第一部分的进展反馈。", count: 14))

    ## 第二部分

    ```swift
    func hello() {
      print("a")

      print("b")
    }
    ```

    ## 第三部分

    \(String(repeating: "这是第三部分的后续建议。", count: 14))
    """
    let bubbles = BotMarkdownReaderSheet.splitIntoBubbles(text)
    XCTAssertEqual(bubbles.count, 3)
    XCTAssertTrue(bubbles[0].contains("## 第一部分"))
    XCTAssertTrue(bubbles[1].contains("print(\"a\")"))
    XCTAssertTrue(bubbles[1].contains("print(\"b\")"))
    XCTAssertTrue(bubbles[2].contains("## 第三部分"))
  }

  func testFenceParsingRejectsMdxPrefixAndNestedDocumentFences() {
    let mdxSnippet = """
      ```mdx
      # Not A Forge Doc

      Body text
      ```
      """
    let nestedDoc = """
      ````text
      Example:
      ```markdown
      # Nested Example

      Should not trigger outer doc detection.
      ```
      ````
      """
    let tildeDoc = """
      ~~~forge-doc
      # Tilde Report

      ## Summary

      Clean extracted body.
      ~~~
      """
    XCTAssertFalse(BotMarkdownReaderSheet.hasRichMarkdown(mdxSnippet))
    XCTAssertFalse(BotMarkdownReaderSheet.shouldPromoteToDocumentCard(mdxSnippet))
    XCTAssertFalse(BotMarkdownReaderSheet.hasRichMarkdown(nestedDoc))
    XCTAssertTrue(BotMarkdownReaderSheet.hasRichMarkdown(tildeDoc))
    XCTAssertEqual(BotMarkdownReaderSheet.suggestedTitle(from: tildeDoc), "Tilde Report")
    let extracted = BotMarkdownReaderSheet.extractPrimaryMarkdownDocument(from: "Here is the doc:\n\n" + tildeDoc)
    XCTAssertNotNil(extracted)
    XCTAssertTrue(extracted?.hasPrefix("# Tilde Report") == true)
    XCTAssertFalse(extracted?.contains("Here is the doc:") == true)
    XCTAssertFalse(extracted?.contains("~~~forge-doc") == true)
  }

  func testSplitIntoBubblesRespectsFenceMarkerAndLength() {
    let text = """
      ## Intro

      \(String(repeating: "Lead paragraph text. ", count: 14))

      ````markdown
      # Outer Doc

      ```swift
      let x = 1
      ```

      ~~~
      nested tilde inside backtick fence
      ~~~

      After nested fence.
      ````

      ## Outro

      \(String(repeating: "Closing paragraph text. ", count: 14))
      """
    let bubbles = BotMarkdownReaderSheet.splitIntoBubbles(text)
    XCTAssertEqual(bubbles.count, 3)
    XCTAssertTrue(bubbles[1].contains("After nested fence."))
    XCTAssertTrue(bubbles[1].contains("nested tilde inside backtick fence"))
  }

  func testInlineDocumentActionOnlyShowsForSubstantiveDocumentsOrHTMLDesigns() {
    let shortReply = "已帮你处理好，按钮对齐和图标都已经更新。"
    XCTAssertFalse(BotAssistantMessageRow.shouldShowInlineDocumentAction(for: shortReply))

    let section = String(repeating: "这是一段结构化的方案说明与验收细节。", count: 16)
    let explicitDoc = "```markdown\n# 方案说明\n\n## 背景\n\n\(section)\n\n## 方案\n\n\(section)\n```"
    XCTAssertTrue(BotAssistantMessageRow.shouldShowInlineDocumentAction(for: explicitDoc))

    let htmlDraft = "```html\n<!DOCTYPE html><html><head><title>Demo</title></head><body><h1>Hi</h1></body></html>\n```"
    XCTAssertTrue(BotAssistantMessageRow.shouldShowInlineDocumentAction(for: htmlDraft))
  }

  func testPromotedMarkdownDocumentMatchesPromotionPredicate() {
    let shortSnippet = "```markdown\n# Brief\n\nShort note only.\n```"
    XCTAssertNil(BotMarkdownReaderSheet.promotedMarkdownDocument(from: shortSnippet))
    XCTAssertFalse(BotMarkdownReaderSheet.shouldPromoteToDocumentCard(shortSnippet))

    let section = String(repeating: "Detailed multi-section content for promotion check. ", count: 14)
    let promoted = "```markdown\n# Full Spec\n\n## Part 1\n\n\(section)\n\n## Part 2\n\nDone.\n```"
    let body = BotMarkdownReaderSheet.promotedMarkdownDocument(from: promoted)
    XCTAssertNotNil(body)
    XCTAssertTrue(body?.hasPrefix("# Full Spec") == true)
    XCTAssertTrue(BotMarkdownReaderSheet.shouldPromoteToDocumentCard(promoted))
  }

  func testCrossSurfacePromotedMarkdownDocumentCardAndActionFeedbackParity() throws {
    let uiDir = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent("Sources/ForgeNative/UI")

    let spotlightRow = try String(
      contentsOf: uiDir.appendingPathComponent("BotSpotlightStreamingRow.swift"), encoding: .utf8
    )
    XCTAssertTrue(spotlightRow.contains("BotMarkdownReaderSheet.promotedMarkdownDocument(from: text)"))
    XCTAssertTrue(spotlightRow.contains("BotMarkdownDocumentCard("))

    let spotlightView = try String(
      contentsOf: uiDir.appendingPathComponent("BotSpotlightView.swift"), encoding: .utf8
    )
    XCTAssertTrue(spotlightView.contains("onOpenDocumentWorkspace:"))
    XCTAssertTrue(spotlightView.contains(".openDocumentWorkspace("))

    let dockView = try String(
      contentsOf: uiDir.appendingPathComponent("SubsystemFloatingBotDock.swift"), encoding: .utf8
    )
    XCTAssertTrue(dockView.contains("BotMarkdownReaderSheet.promotedMarkdownDocument(from: reply)"))
    XCTAssertTrue(dockView.contains("BotMarkdownDocumentCard("))

    let assistantRow = try String(
      contentsOf: uiDir.appendingPathComponent("BotAssistantMessageRow.swift"), encoding: .utf8
    )
    XCTAssertFalse(assistantRow.contains("_ = try? await ForgeBridge.request"))

    let coldStart = try String(
      contentsOf: uiDir.appendingPathComponent("BotChatView+ColdStart.swift"), encoding: .utf8
    )
    XCTAssertFalse(coldStart.contains("try? await model.loginCodexChatgpt()"))
    XCTAssertTrue(coldStart.contains("botSystemCard.loginFailed"))
  }
}
