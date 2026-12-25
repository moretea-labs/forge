import XCTest

@testable import ForgeNative

final class BrowserSlashCommandTests: XCTestCase {
  func testBareBrowserAndWebCommandsOpenRightPane() {
    XCTAssertEqual(ForgeBrowserSlashCommandParser.parse("/browser"), .open(url: nil, newTab: false))
    XCTAssertEqual(ForgeBrowserSlashCommandParser.parse("/web"), .open(url: nil, newTab: false))
    XCTAssertEqual(ForgeBrowserSlashCommandParser.parse("打开浏览器"), .open(url: nil, newTab: false))
    XCTAssertEqual(ForgeBrowserSlashCommandParser.parse("关闭浏览器"), .close)
  }

  func testSubcommandsAndUrlArguments() {
    XCTAssertEqual(
      ForgeBrowserSlashCommandParser.parse("/browser github.com"),
      .open(url: "github.com", newTab: false))
    XCTAssertEqual(
      ForgeBrowserSlashCommandParser.parse("/web https://example.com"),
      .open(url: "https://example.com", newTab: false))
    XCTAssertEqual(
      ForgeBrowserSlashCommandParser.parse("/browser new"), .open(url: nil, newTab: true))
    XCTAssertEqual(
      ForgeBrowserSlashCommandParser.parse("/browser new docs.swift.org"),
      .open(url: "docs.swift.org", newTab: true))
    XCTAssertEqual(ForgeBrowserSlashCommandParser.parse("/browser close"), .close)
    XCTAssertEqual(ForgeBrowserSlashCommandParser.parse("/browser full"), .expandFull)
    XCTAssertEqual(ForgeBrowserSlashCommandParser.parse("/browser dock"), .dockRight)
    XCTAssertEqual(ForgeBrowserSlashCommandParser.parse("/browser back"), .back)
    XCTAssertEqual(ForgeBrowserSlashCommandParser.parse("/browser forward"), .forward)
    XCTAssertEqual(ForgeBrowserSlashCommandParser.parse("/browser reload"), .reload)
    XCTAssertEqual(ForgeBrowserSlashCommandParser.parse("/browser handoff"), .handoffToggle)
    XCTAssertEqual(
      ForgeBrowserSlashCommandParser.parse("/browser profile work"), .switchProfile("work"))
    XCTAssertEqual(ForgeBrowserSlashCommandParser.parse("/browser read"), .readPageToBot)
    XCTAssertEqual(ForgeBrowserSlashCommandParser.parse("/browser 总结"), .readPageToBot)
  }

  func testFullWidthParensAndUrlsContainingParentheses() {
    let wikiURL = ["https://", "en.wikipedia.org", "/wiki/Swift_(programming_language)"].joined()
    XCTAssertEqual(
      ForgeBrowserSlashCommandParser.parse("/browser（github.com）"),
      .open(url: "github.com", newTab: false))
    XCTAssertEqual(
      ForgeBrowserSlashCommandParser.parse("/web（example.com）"),
      .open(url: "example.com", newTab: false))
    XCTAssertEqual(
      ForgeBrowserSlashCommandParser.parse("/browser(\(wikiURL))"),
      .open(url: wikiURL, newTab: false))
    XCTAssertEqual(
      ForgeBrowserSlashCommandParser.parse("/browser \(wikiURL)"),
      .open(url: wikiURL, newTab: false))
    XCTAssertEqual(
      ForgeBrowserSlashCommandParser.parse("/browser（new docs.swift.org）"),
      .open(url: "docs.swift.org", newTab: true))
    XCTAssertEqual(
      ForgeBrowserSlashCommandParser.parse("/browser(\(wikiURL)"),
      .open(url: wikiURL, newTab: false))
    XCTAssertEqual(
      ForgeBrowserSlashCommandParser.parse("/web（github.com)"),
      .open(url: "github.com", newTab: false))
  }

  func testDoesNotInterceptLongNaturalLanguageAgentTasks() {
    XCTAssertNil(ForgeBrowserSlashCommandParser.parse("打开浏览器帮我查一下今天的天气"))
    XCTAssertNil(ForgeBrowserSlashCommandParser.parse("帮我用浏览器登录 GitHub 并检查 PR"))
    XCTAssertNil(ForgeBrowserSlashCommandParser.parse("/model"))
  }

  func testSlashAutocompleteIncludesBrowserCommand() {
    let matches = BotLocalIntentRouter.matchingSlashCommands(for: "/b")
    XCTAssertTrue(matches.contains(where: { $0.command == "/browser" }))
  }

  func testExtractBrowserPageReferenceForJumpBack() {
    let zhURL = ["https://", "example.com", "/guide"].joined()
    let zh = """
    请基于我当前在 Forge 内置浏览器打开的页面协助分析：

    标题：Forge Docs

    链接：\(zhURL)

    页面正文节选：
    Hello
    """
    let zhRef = BotUserMessageRow.extractBrowserPageReference(from: zh)
    XCTAssertEqual(zhRef?.title, "Forge Docs")
    XCTAssertEqual(zhRef?.url, zhURL)
    XCTAssertEqual(zhRef?.label, "Forge Docs")

    let enURL = ["https://", "example.org", "/evolution"].joined()
    let en = """
    Please help analyze the page currently open in Forge's built-in browser:

    Title: Swift Evolution

    URL: \(enURL)
    """
    let enRef = BotUserMessageRow.extractBrowserPageReference(from: en)
    XCTAssertEqual(enRef?.title, "Swift Evolution")
    XCTAssertEqual(enRef?.url, enURL)

    let hostURL = ["https://", "example.net", "/repo"].joined()
    let urlOnlyRef = BotUserMessageRow.extractBrowserPageReference(from: "URL: \(hostURL)")
    XCTAssertEqual(urlOnlyRef?.label, "example.net")
    XCTAssertEqual(urlOnlyRef?.url, hostURL)

    XCTAssertNil(BotUserMessageRow.extractBrowserPageReference(from: "今天天气不错"))
    XCTAssertNil(BotUserMessageRow.extractBrowserPageReference(from: "链接：javascript:alert(1)"))
  }
}
