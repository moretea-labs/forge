import XCTest
@testable import ForgeNative

final class CommandPaletteAndSpotlightTests: XCTestCase {
  func testCommandPaletteSuppressesStaleFtsHitsDuringDebounce() {
    let hit = ThreadSearchHit(
      threadId: "t1",
      messageId: "m1",
      title: "Prior Thread",
      snippet: "matching snippet"
    )
    // Query changed while debouncedQuery still holds the previous term -> suppress stale hits
    XCTAssertTrue(
      ForgeCommandPaletteLogic.activeFtsHits(
        query: "new query",
        debouncedQuery: "old query",
        hits: [hit]
      ).isEmpty
    )
    // Empty query -> suppress
    XCTAssertTrue(
      ForgeCommandPaletteLogic.activeFtsHits(
        query: "   ",
        debouncedQuery: "old query",
        hits: [hit]
      ).isEmpty
    )
    // Trimmed query matches debouncedQuery -> surface hits
    XCTAssertEqual(
      ForgeCommandPaletteLogic.activeFtsHits(
        query: "  old query ",
        debouncedQuery: "old query",
        hits: [hit]
      ).count,
      1
    )
  }

  func testCommandPaletteSelectionNavigationWrapsSafely() {
    XCTAssertEqual(ForgeCommandPaletteLogic.nextSelectionIndex(current: 0, delta: -1, count: 4), 3)
    XCTAssertEqual(ForgeCommandPaletteLogic.nextSelectionIndex(current: 3, delta: 1, count: 4), 0)
    XCTAssertEqual(ForgeCommandPaletteLogic.nextSelectionIndex(current: 99, delta: 1, count: 4), 0)
    XCTAssertEqual(ForgeCommandPaletteLogic.nextSelectionIndex(current: 0, delta: 1, count: 0), 0)
    XCTAssertEqual(ForgeCommandPaletteLogic.clampedSelectionIndex(current: -5, count: 3), 0)
    XCTAssertEqual(ForgeCommandPaletteLogic.clampedSelectionIndex(current: 10, count: 3), 2)
  }

  func testSpotlightDraftHandoffNeverOverwritesMainDraft() {
    let transferred = BotSpotlightPanelPolicy.handoffDraft(
      spotlightDraft: "quick capture idea",
      mainDraft: "   "
    )
    XCTAssertTrue(transferred.transferred)
    XCTAssertEqual(transferred.nextMainDraft, "quick capture idea")

    let preserved = BotSpotlightPanelPolicy.handoffDraft(
      spotlightDraft: "quick capture idea",
      mainDraft: "existing unsent message"
    )
    XCTAssertFalse(preserved.transferred)
    XCTAssertEqual(preserved.nextMainDraft, "existing unsent message")

    let blank = BotSpotlightPanelPolicy.handoffDraft(
      spotlightDraft: "   \n",
      mainDraft: ""
    )
    XCTAssertFalse(blank.transferred)
    XCTAssertEqual(blank.nextMainDraft, "")
  }

  func testShellHistoryEntryTracksClientModeAndRightRailPane() {
    let a = ForgeShellHistoryEntry(
      destination: .bot,
      threadId: "t1",
      subsystemId: nil,
      clientMode: .bot,
      rightRailPane: .none
    )
    let b = ForgeShellHistoryEntry(
      destination: .bot,
      threadId: "t1",
      subsystemId: nil,
      clientMode: .agent,
      rightRailPane: .inspector
    )
    XCTAssertNotEqual(a, b)
    XCTAssertEqual(b.clientMode, .agent)
    XCTAssertEqual(b.rightRailPane, .inspector)
  }
}
