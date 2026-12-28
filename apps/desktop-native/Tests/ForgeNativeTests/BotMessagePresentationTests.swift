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
}
