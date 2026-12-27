import Foundation
import XCTest

final class BotBrowserSlashCommandErrorTests: XCTestCase {
  func testSlashCommandClearsStaleErrorAndSurfacesNavigationFailures() throws {
    let url = repoRoot().appendingPathComponent(
      "apps/desktop-native/Sources/ForgeNative/BotBrowserSlashCommand.swift")
    let source = try String(contentsOf: url, encoding: .utf8)

    XCTAssertTrue(
      source.contains("guard let cmd = ForgeBrowserSlashCommandParser.parse(trimmed) else { return false }\n    self.error = nil"),
      "Expected handleBrowserSlashCommand to clear stale error before executing any parsed command"
    )
    XCTAssertFalse(
      source.contains("try? store.goBack("),
      "Expected goBack error not to be silently swallowed"
    )
    XCTAssertFalse(
      source.contains("try? store.goForward("),
      "Expected goForward error not to be silently swallowed"
    )
    XCTAssertFalse(
      source.contains("try? store.reload("),
      "Expected reload error not to be silently swallowed"
    )
    XCTAssertEqual(
      source.components(separatedBy: "ForgeBridgeErrorLocalizer.presentableNotice(error.localizedDescription).message").count - 1,
      5,
      "Expected back, forward, reload, handoffToggle, and readPageToBot to route errors through ForgeBridgeErrorLocalizer.presentableNotice"
    )
  }

  private func repoRoot() -> URL {
    URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()  // ForgeNativeTests
      .deletingLastPathComponent()  // Tests
      .deletingLastPathComponent()  // desktop-native
      .deletingLastPathComponent()  // apps
      .deletingLastPathComponent()  // repo root
  }
}
