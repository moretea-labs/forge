import XCTest
@testable import ForgeExtensionHost

private struct MockSVGExtractor: ForgeArtifactExtractor {
  let id = "test.svg"
  let priority = 5

  func extract(
    from context: ForgeArtifactMessageContext,
    seenURLs: inout Set<String>,
    hostRules: [ForgeExternalHostRule]
  ) -> [ForgeArtifactDescriptor] {
    context.blocks.compactMap { block in
      guard case .code(let lang, let body) = block, lang?.lowercased() == "svg" else { return nil }
      return ForgeArtifactDescriptor(
        id: "svg-\(context.messageId)",
        kindId: "svg",
        category: "designs",
        iconName: "scribble",
        title: "SVG Mock",
        subtitle: "\(body.count) chars",
        messageId: context.messageId,
        content: body,
        botName: context.botName,
        badge: "SVG"
      )
    }
  }
}

final class ForgeArtifactRegistryTests: XCTestCase {
  func testDefaultExtractorsUseUnifiedContentBlocksAndHostRules() {
    let registry = ForgeArtifactRegistry(registerDefaults: true)
    var seen: Set<String> = []
    let figmaURL = ["https:", "", "www.figma.com", "file", "abc123", "Design-System"].joined(separator: "/")
    let text = """
      ```html
      <html><head><title>Pricing Mock</title></head><body>Hi</body></html>
      ```

      ```mermaid
      graph TD
        A --> B
      ```

      Check \(figmaURL)
      """

    let items = registry.extractArtifacts(
      messageId: "m1",
      text: text,
      botName: "Architect",
      seenURLs: &seen
    )

    XCTAssertEqual(items.count, 3)
    XCTAssertEqual(items.map(\.kindId), ["htmlDesign", "mermaid", "externalDesign"])
    XCTAssertEqual(items[0].title, "Pricing Mock")
    XCTAssertEqual(items[2].badge, "Figma")
    XCTAssertTrue(items[2].title.contains("Design-System"))
  }

  func testCustomExtractorAndHostRuleRegistration() {
    let registry = ForgeArtifactRegistry(registerDefaults: true)
    registry.register(MockSVGExtractor())
    registry.registerHostRule(
      ForgeExternalHostRule(id: "custom", pattern: "board.example", badge: "Board", titlePrefix: "Board")
    )

    var seen: Set<String> = []
    let boardURL = ["https:", "", "board.example", "team", "spec-42"].joined(separator: "/")
    let items = registry.extractArtifacts(
      messageId: "m2",
      text: "```svg\n<svg></svg>\n```\n\(boardURL)",
      botName: "Builder",
      seenURLs: &seen
    )

    XCTAssertEqual(items.first?.kindId, "svg")
    XCTAssertEqual(items.last?.badge, "Board")
  }

  func testExtractFirstHTMLDesignHelper() {
    let found = ForgeArtifactRegistry.extractFirstHTMLDesign(
      from: "Intro\n```html\n<title>Hero</title><div>ok</div>\n```"
    )
    XCTAssertEqual(found?.title, "Hero")
    XCTAssertEqual(found?.html, "<title>Hero</title><div>ok</div>")
  }

  func testExternalHostRuleEnforcesDomainBoundary() {
    let figmaRule = ForgeExternalHostRule(id: "figma", pattern: "figma.com", badge: "Figma", titlePrefix: "Figma")
    XCTAssertTrue(figmaRule.matches(host: "figma.com"))
    XCTAssertTrue(figmaRule.matches(host: "www.figma.com"))
    XCTAssertTrue(figmaRule.matches(host: "app.staging.FIGMA.COM"))
    XCTAssertFalse(figmaRule.matches(host: "notfigma.com"))
    XCTAssertFalse(figmaRule.matches(host: "evil-figma.com"))
    XCTAssertFalse(figmaRule.matches(host: "figma.com.attacker.example"))
    XCTAssertFalse(figmaRule.matches(host: ".figma.com"))
    XCTAssertFalse(figmaRule.matches(host: "..figma.com"))
    XCTAssertFalse(figmaRule.matches(host: "a..figma.com"))
    XCTAssertFalse(figmaRule.matches(host: ""))

    let emptyRule = ForgeExternalHostRule(id: "empty", pattern: "", badge: "Empty")
    XCTAssertFalse(emptyRule.matches(host: "figma.com"))

    let exactRule = ForgeExternalHostRule(id: "localhost", pattern: "localhost", isExactHost: true, badge: "Local")
    XCTAssertTrue(exactRule.matches(host: "LOCALHOST"))
    XCTAssertFalse(exactRule.matches(host: "sub.localhost"))
    XCTAssertFalse(exactRule.matches(host: "notlocalhost"))
  }

  func testExternalURLExtractorRejectsSpoofedSubstrings() {
    let registry = ForgeArtifactRegistry(registerDefaults: true)
    var seen: Set<String> = []
    let spoofedURL = ["https:", "", "figma.com.attacker.example", "file", "123"].joined(separator: "/")
    let prefixSpoofURL = ["https:", "", "notfigma.com", "file", "456"].joined(separator: "/")
    let validURL = ["https:", "", "www.figma.com", "file", "789", "Spec"].joined(separator: "/")

    let items = registry.extractArtifacts(
      messageId: "m-spoof",
      text: "Check \(spoofedURL) and \(prefixSpoofURL) and \(validURL)",
      botName: "Architect",
      seenURLs: &seen
    )

    let extractedURLs = items.compactMap(\.url)
    XCTAssertEqual(extractedURLs, [validURL])
  }
}
