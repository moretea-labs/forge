import ForgeBrowserHost
import XCTest
@testable import ForgeNative

final class BotArtifactsCollectorTests: XCTestCase {
  func testCollectsMarkdownHTMLMermaidAndComponentArtifacts() {
    let assistantText = """
      # Forge Design Spec

      Summary paragraph describing the interactive layout and artifact workflow.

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
}
