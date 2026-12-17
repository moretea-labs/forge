import Combine
import XCTest

@testable import ForgeNative

@MainActor
final class ForgeWindowRouterTests: XCTestCase {
  func testTypedRouterDeliversRoutesAndIncrementsDispatchCount() {
    let router = ForgeWindowRouter()
    var received: [ForgeWindowRoute] = []
    let cancellable = router.routes.sink { received.append($0) }
    defer { cancellable.cancel() }

    let initialCount = router.dispatchCount
    router.navigate(to: .workflows)
    router.openSettings(.credentials)
    router.openTaskItem("req_123")
    router.openActivityPanel(itemId: "req_123")
    router.openBrowserPane(
      ForgeBrowserPaneRequest(action: .open, url: "https://example.com", newTab: true))
    router.summonBot(ForgeBotSummonRequest(prompt: "hello", contextTitle: "Test"))

    XCTAssertEqual(router.dispatchCount, initialCount + 6)
    XCTAssertEqual(
      received,
      [
        .navigateDestination(.workflows),
        .openSettingsTab(.credentials),
        .openTaskItem("req_123"),
        .openActivityPanel(ForgeActivityOpenRequest(itemId: "req_123", sourceMessageId: nil)),
        .openBrowserPane(
          ForgeBrowserPaneRequest(action: .open, url: "https://example.com", newTab: true)),
        .summonBot(ForgeBotSummonRequest(prompt: "hello", contextTitle: "Test")),
      ]
    )
  }
}
