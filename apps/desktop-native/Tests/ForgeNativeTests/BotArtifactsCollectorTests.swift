import ForgeBrowserHost
import ForgeExtensionHost
import XCTest
@testable import ForgeNative

final class BotArtifactsCollectorTests: XCTestCase {
  func testCollectsMarkdownHTMLMermaidAndComponentArtifacts() {
    let specBody = String(repeating: "Detailed layout, component hierarchy, and artifact workflow specification. ", count: 12)
    let assistantText = """
      ```markdown
      # Forge Design Spec

      ## Overview

      \(specBody)

      ## Verification

      All interactive flows verified end-to-end.
      ```

      ```html
      <!doctype html>
      <html><head><title>Landing Hero</title></head><body><h1>Hello</h1></body></html>
      ```

      ```mermaid
      flowchart LR
        A[Chat] --> B[Artifacts]
      ```

      ```forge-component
      {"componentId":"release_card","payload":{"title":"v0.1.61"}}
      ```
      """

    let thread = ChatThread(
      id: "t-1",
      title: "Artifact Test",
      messages: [
        ChatMessage(id: "m-1", role: "assistant", text: assistantText)
      ]
    )

    let collected = BotArtifactsCollector.collect(
      thread: thread,
      botName: "Architect",
      browserTabs: []
    )

    XCTAssertTrue(collected.contains(where: { $0.kindId == "htmlDesign" && $0.title == "Landing Hero" }))
    XCTAssertTrue(collected.contains(where: { $0.kindId == "mermaid" }))
    XCTAssertTrue(collected.contains(where: { $0.kindId == "component" && $0.title == "release_card" }))
    XCTAssertTrue(collected.contains(where: { $0.kindId == "markdown" && $0.title == "Forge Design Spec" }))
  }

  func testPlainConversationalReplyOver180CharsDoesNotTriggerMarkdownCard() {
    let conversationalReply = """
      你说得对：制品交互应统一为点击后在右侧打开，客户端提供支持的文件类型列表，不需要让用户选择 render 或 raw。

      关于持续执行，当前能确认的是：
      - 这项客户端任务虽然标记为 active，但 Autopilot 返回 runtimeActive: false，且没有计划。
      - Forge 源码里有 autopilot_start 操作，但当前会话没有开放可调用的启动入口。
      - 本轮未完成客户端修改、截图验收或 Runtime 切换，需要在具备源码写入和 Autopilot 启动能力的会话中继续推进。
      """

    XCTAssertGreaterThanOrEqual(conversationalReply.count, 180)
    XCTAssertFalse(BotMarkdownReaderSheet.hasRichMarkdown(conversationalReply))

    let thread = ChatThread(
      id: "t-2",
      title: "Conversational Reply",
      messages: [
        ChatMessage(id: "m-2", role: "assistant", text: conversationalReply)
      ]
    )
    let collected = BotArtifactsCollector.collect(
      thread: thread,
      botName: "Architect",
      browserTabs: []
    )
    XCTAssertFalse(collected.contains(where: { $0.kindId == "markdown" }))
  }

  func testSupportedArtifactTypesCatalogIsPopulated() {
    let ids = Set(ForgeArtifactRegistry.supportedTypes.map(\.id))
    XCTAssertTrue(ids.contains("markdown"))
    XCTAssertTrue(ids.contains("htmlDesign"))
    XCTAssertTrue(ids.contains("mermaid"))
    XCTAssertTrue(ids.contains("component"))
    XCTAssertTrue(ids.contains("externalDesign"))
  }
  func testExternalURLExtractorPreservesBalancedParentheses() {
    let figmaURL = "https://www.figma.com/file/abc123/Design-Spec-(v2)"
    let assistantText = """
      Updated mockups: [Design Spec](\(figmaURL)).
      Also check (see https://www.figma.com/file/def456/Overview).
      """
    let thread = ChatThread(
      id: "t-3",
      title: "External URL Parens",
      messages: [
        ChatMessage(id: "m-3", role: "assistant", text: assistantText)
      ]
    )
    let collected = BotArtifactsCollector.collect(
      thread: thread,
      botName: "Architect",
      browserTabs: []
    )
    let urls = collected.compactMap(\.url)
    XCTAssertTrue(urls.contains(figmaURL), "Expected balanced-paren URL, got \(urls)")
    XCTAssertTrue(
      urls.contains("https://www.figma.com/file/def456/Overview"),
      "Expected trailing unbalanced paren to be trimmed, got \(urls)"
    )
  }

  func testCollectorExtractsCleanMarkdownBodyAndIgnoresMdxOrNestedFences() {
    let specDetails = String(repeating: "Detailed specification content for artifact extraction verification. ", count: 12)
    let assistantText = """
      Here is your requested spec:

      ```markdown
      # Clean Spec

      \(specDetails)

      ## Rollout

      Section two details.
      ```

      ```mdx
      # Ignored MDX
      ```

      ````text
      ```md
      # Ignored Nested
      ```
      ````
      """
    let thread = ChatThread(
      id: "t-4",
      title: "Clean Markdown Extraction",
      messages: [
        ChatMessage(id: "m-4", role: "assistant", text: assistantText)
      ]
    )
    let collected = BotArtifactsCollector.collect(
      thread: thread,
      botName: "Architect",
      browserTabs: []
    )
    let docs = collected.filter { $0.kindId == "markdown" }
    XCTAssertEqual(docs.count, 1)
    XCTAssertEqual(docs.first?.title, "Clean Spec")
    XCTAssertFalse(docs.first?.content?.contains("Here is your requested spec:") ?? true)
    XCTAssertFalse(docs.first?.content?.contains("```markdown") ?? true)
  }

  func testArtifactSearchMatchesURLAndContentAndBotName() {
    let artifact = ForgeCollectedArtifact(
      id: "art-1",
      kindId: "externalDesign",
      category: "designs",
      iconName: "globe",
      title: "Landing Mockup",
      subtitle: "Preview",
      content: "Includes interactive timeline drawer spec.",
      url: "https://www.figma.com/file/xyz987/Forge-V4",
      botName: "Designer",
      badge: "Figma",
      actions: []
    )
    XCTAssertTrue(BotArtifactsPanelContent.matchesQuery(artifact, query: "xyz987"))
    XCTAssertTrue(BotArtifactsPanelContent.matchesQuery(artifact, query: "timeline drawer"))
    XCTAssertTrue(BotArtifactsPanelContent.matchesQuery(artifact, query: "designer"))
    XCTAssertFalse(BotArtifactsPanelContent.matchesQuery(artifact, query: "nonexistent-token"))
  }

  func testAssistantInlineDocumentActionGatingMatchesPromotionRule() {
    XCTAssertFalse(
      BotAssistantMessageRow.shouldShowInlineDocumentAction(
        for: "Sure, I updated the build script and verified the output."
      )
    )
    let htmlReply = """
    Here is the mockup:
    ```html
    <!DOCTYPE html>
    <html><head><title>Preview</title></head><body><h1>Hello</h1></body></html>
    ```
    """
    XCTAssertTrue(BotAssistantMessageRow.shouldShowInlineDocumentAction(for: htmlReply))
  }

  func testShortMarkdownFenceDoesNotCreateDocumentArtifactCard() {
    let shortFencedReply = """
      Here is a quick snippet:

      ```markdown
      # Quick Note

      - Fixed button alignment
      - Updated copy
      ```
      """
    XCTAssertNil(BotMarkdownReaderSheet.promotedMarkdownDocument(from: shortFencedReply))
    XCTAssertFalse(BotMarkdownReaderSheet.shouldPromoteToDocumentCard(shortFencedReply))

    let thread = ChatThread(
      id: "t-5",
      title: "Short MD Fence",
      messages: [
        ChatMessage(id: "m-5", role: "assistant", text: shortFencedReply)
      ]
    )
    let collected = BotArtifactsCollector.collect(
      thread: thread,
      botName: "Architect",
      browserTabs: []
    )
    XCTAssertFalse(collected.contains(where: { $0.kindId == "markdown" }))
  }
}
