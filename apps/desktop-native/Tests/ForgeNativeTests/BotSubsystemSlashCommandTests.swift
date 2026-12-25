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
}
