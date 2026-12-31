import ForgeExtensionHost
import XCTest

@testable import ForgeNative

final class BotSubsystemSlashCommandTests: XCTestCase {
  func testParsesBareSpaceAndParenthesizedSubsCommands() {
    XCTAssertEqual(ForgeSubsSlashCommandParser.parseQuery("/subs"), "")
    XCTAssertEqual(ForgeSubsSlashCommandParser.parseQuery("  /SUBS  "), "")
    XCTAssertEqual(ForgeSubsSlashCommandParser.parseQuery("/subs growth"), "growth")
    XCTAssertEqual(ForgeSubsSlashCommandParser.parseQuery("/subs(growth)"), "growth")
    XCTAssertEqual(ForgeSubsSlashCommandParser.parseQuery("/subs（growth）"), "growth")
    XCTAssertEqual(ForgeSubsSlashCommandParser.parseQuery("/subs(  tracker  )"), "tracker")
    XCTAssertEqual(ForgeSubsSlashCommandParser.parseQuery("/subs()"), "")
    XCTAssertEqual(ForgeSubsSlashCommandParser.parseQuery("/subs（）"), "")
  }

  func testPreservesInnerParenthesesInQueries() {
    XCTAssertEqual(ForgeSubsSlashCommandParser.parseQuery("/subs app (beta)"), "app (beta)")
    XCTAssertEqual(ForgeSubsSlashCommandParser.parseQuery("/subs（app (beta)）"), "app (beta)")
    XCTAssertEqual(ForgeSubsSlashCommandParser.parseQuery("/subs(app (beta))"), "app (beta)")
    XCTAssertEqual(ForgeSubsSlashCommandParser.parseQuery("/subs(app (beta)"), "app (beta)")
    XCTAssertEqual(ForgeSubsSlashCommandParser.parseQuery("/subs（app） (beta)"), "app） (beta)")
  }

  func testRejectsNonSubsCommands() {
    XCTAssertNil(ForgeSubsSlashCommandParser.parseQuery(""))
    XCTAssertNil(ForgeSubsSlashCommandParser.parseQuery("/subsystem"))
    XCTAssertNil(ForgeSubsSlashCommandParser.parseQuery("/browser"))
    XCTAssertNil(ForgeSubsSlashCommandParser.parseQuery("open /subs"))
  }

  func testResolveSubsystemActionReadOnlyPrefersManifestOverHeuristic() {
    let manifest = ForgeSubsystemManifest(
      id: "demo",
      version: 1,
      enabled: true,
      title: "Demo",
      description: "Demo",
      ui: ForgeSubsystemUISpec(mode: .sdui, entry: "view.json"),
      actions: [
        ForgeSubsystemActionSpec(name: "get_and_mutate", description: "mutates", readOnly: false),
        ForgeSubsystemActionSpec(name: "run_readonly_report", description: "reads", readOnly: true),
      ],
      updatedAt: "2026-12-31T00:00:00Z"
    )
    // Manifest overrides heuristic in both directions.
    XCTAssertFalse(
      NativeWorkspace.resolveSubsystemActionReadOnly(actionName: "get_and_mutate", manifest: manifest)
    )
    XCTAssertTrue(
      NativeWorkspace.resolveSubsystemActionReadOnly(actionName: "run_readonly_report", manifest: manifest)
    )
    // Fallback to heuristic when action is absent from manifest.
    XCTAssertTrue(
      NativeWorkspace.resolveSubsystemActionReadOnly(actionName: "list_items", manifest: manifest)
    )
    XCTAssertFalse(
      NativeWorkspace.resolveSubsystemActionReadOnly(actionName: "delete_item", manifest: manifest)
    )
  }
}
