import Foundation
import XCTest

@testable import ForgeBrowserHost

final class BrowserControlFeedbackTests: XCTestCase {
  func testHighlightClampsNormalizedCoordinates() {
    let highlight = ForgeBrowserActionHighlight(
      x: -0.2,
      y: 0.8,
      width: 1.5,
      height: 0.5,
      action: "click",
      intentLabel: "click #submit"
    )
    XCTAssertEqual(highlight.x, 0.0, accuracy: 0.0001)
    XCTAssertEqual(highlight.y, 0.8, accuracy: 0.0001)
    XCTAssertEqual(highlight.width, 1.0, accuracy: 0.0001)
    XCTAssertEqual(highlight.height, 0.2, accuracy: 0.0001)
    XCTAssertTrue(highlight.isValidRect)
  }

  func testHighlightRejectsZeroSizedRectFromDictionary() {
    let zeroRect: [String: Any] = ["x": 0.2, "y": 0.3, "width": 0.0, "height": 0.1]
    XCTAssertNil(
      ForgeBrowserActionHighlight.from(
        rectDictionary: zeroRect,
        action: "click",
        intentLabel: "click .empty"
      )
    )
  }

  func testHighlightParsesValidRectFromDictionary() {
    let dict: [String: Any] = ["x": 0.1, "y": 0.2, "width": 0.3, "height": 0.08]
    let parsed = ForgeBrowserActionHighlight.from(
      rectDictionary: dict,
      action: "click",
      intentLabel: "click button"
    )
    XCTAssertNotNil(parsed)
    XCTAssertEqual(parsed?.action, "click")
    XCTAssertEqual(parsed?.intentLabel, "click button")
    XCTAssertEqual(parsed?.x ?? -1, 0.1, accuracy: 0.0001)
  }

  func testTabSnapshotCodableBackwardCompatibleWithoutHighlight() throws {
    let legacyJSON = """
      {
        "id": "tab_legacy",
        "profile": "default",
        "url": "https://example.com",
        "title": "Example",
        "isLoading": false,
        "canGoBack": false,
        "canGoForward": false,
        "background": false,
        "controlState": "agent_running",
        "lastActionSummary": "click #go",
        "createdAt": "2026-12-27T00:00:00Z",
        "updatedAt": "2026-12-27T00:00:00Z"
      }
      """.data(using: .utf8)!
    let decoded = try JSONDecoder().decode(ForgeBrowserTabSnapshot.self, from: legacyJSON)
    XCTAssertEqual(decoded.controlState, .agentRunning)
    XCTAssertNil(decoded.lastActionHighlight)
  }

  @MainActor
  func testStoreClearsHighlightAndSummaryOnTakeOver() throws {
    let store = ForgeBrowserStore(ephemeral: true)
    let tab = try store.openTab(urlString: "https://example.com", background: false)
    let highlight = ForgeBrowserActionHighlight(
      x: 0.25,
      y: 0.35,
      width: 0.2,
      height: 0.1,
      action: "click",
      intentLabel: "click #login"
    )
    store.recordAction(
      tabId: tab.id,
      action: "click",
      target: "#login",
      ok: true,
      markAgentControlled: true,
      highlight: highlight
    )
    XCTAssertEqual(store.tabs.first?.controlState, .agentRunning)
    XCTAssertEqual(store.tabs.first?.lastActionHighlight, highlight)

    let takenOver = try store.setControlState(tabId: tab.id, state: .idle)
    XCTAssertEqual(takenOver.controlState, .idle)
    XCTAssertNil(takenOver.lastActionSummary)
    XCTAssertNil(takenOver.lastActionHighlight)
  }
}
