import XCTest

@testable import ForgeNative

final class ForgeGitDiffModelsTests: XCTestCase {
  func testParseHunkHeaderExtractsOldAndNewStartLines() {
    let parsed = ForgeGitDiffParser.parseHunkHeader("@@ -12,5 +14,8 @@ func render()")
    XCTAssertEqual(parsed?.oldStart, 12)
    XCTAssertEqual(parsed?.newStart, 14)

    let singleLine = ForgeGitDiffParser.parseHunkHeader("@@ -1 +1 @@")
    XCTAssertEqual(singleLine?.oldStart, 1)
    XCTAssertEqual(singleLine?.newStart, 1)

    XCTAssertNil(ForgeGitDiffParser.parseHunkHeader("+++ b/Foo.swift"))
  }

  func testParseNumberedLinesTracksLineNumbersAcrossMultipleHunks() {
    let rawLines = [
      "index 111..222 100644",
      "--- a/Demo.swift",
      "+++ b/Demo.swift",
      "@@ -10,3 +10,4 @@",
      " let a = 1",
      "-let b = 2",
      "+let b = 20",
      "+let c = 30",
      " let d = 4",
      "\\ No newline at end of file",
      "@@ -40,2 +41,1 @@",
      "-let old = true",
      " let keep = false",
    ]
    let numbered = ForgeGitDiffParser.parseNumberedLines(from: rawLines)
    XCTAssertEqual(numbered.count, rawLines.count)

    XCTAssertNil(numbered[0].oldLineNumber)
    XCTAssertEqual(numbered[3].kind, .hunkHeader)
    XCTAssertEqual(numbered[4].oldLineNumber, 10)
    XCTAssertEqual(numbered[4].newLineNumber, 10)
    XCTAssertEqual(numbered[5].oldLineNumber, 11)
    XCTAssertNil(numbered[5].newLineNumber)
    XCTAssertNil(numbered[6].oldLineNumber)
    XCTAssertEqual(numbered[6].newLineNumber, 11)
    XCTAssertEqual(numbered[7].newLineNumber, 12)
    XCTAssertEqual(numbered[8].oldLineNumber, 12)
    XCTAssertEqual(numbered[8].newLineNumber, 13)
    XCTAssertEqual(numbered[9].kind, .metaHeader)
    XCTAssertEqual(numbered[11].oldLineNumber, 40)
    XCTAssertEqual(numbered[12].oldLineNumber, 41)
    XCTAssertEqual(numbered[12].newLineNumber, 41)
  }

  func testBuildSplitRowsAlignsRemovedAndAddedBlocks() {
    let rawLines = [
      "@@ -1,4 +1,5 @@",
      " line1",
      "-oldA",
      "-oldB",
      "+newA",
      "+newB",
      "+newC",
      " line4",
    ]
    let numbered = ForgeGitDiffParser.parseNumberedLines(from: rawLines)
    let split = ForgeGitDiffParser.buildSplitRows(from: numbered)

    // hunk + line1 + 3 paired change rows + line4 = 6
    XCTAssertEqual(split.count, 6)
    guard case .hunkHeader = split[0].content else { return XCTFail("Expected hunk header") }
    guard case .pair(let l2, let r2) = split[2].content else { return XCTFail("Expected pair row") }
    XCTAssertEqual(l2?.text, "-oldA")
    XCTAssertEqual(r2?.text, "+newA")
    guard case .pair(let l4, let r4) = split[4].content else { return XCTFail("Expected trailing add row") }
    XCTAssertNil(l4)
    XCTAssertEqual(r4?.text, "+newC")
  }

  func testFilterPathsAndFileDisplayName() {
    let paths = [
      "Sources/UI/BotInspectorPanel.swift",
      "Sources/UI/ForgeGitDiffViewerSheet.swift",
      "README.md",
    ]
    XCTAssertEqual(ForgeGitDiffParser.filterPaths(paths, query: "  "), paths)
    XCTAssertEqual(
      ForgeGitDiffParser.filterPaths(paths, query: "diffviewer"),
      ["Sources/UI/ForgeGitDiffViewerSheet.swift"]
    )
    let nested = ForgeGitDiffParser.fileDisplayName("Sources/UI/BotInspectorPanel.swift")
    XCTAssertEqual(nested.name, "BotInspectorPanel.swift")
    XCTAssertEqual(nested.directory, "Sources/UI")
    let root = ForgeGitDiffParser.fileDisplayName("README.md")
    XCTAssertEqual(root.name, "README.md")
    XCTAssertNil(root.directory)
  }

  func testCommitEligibilityMatchesSnapshotRules() {
    XCTAssertEqual(ForgeGitDiffParser.commitEligibility(for: nil), .noSnapshot)

    let untrackedOnly = AgentGitDiff(
      repoId: "r", checkoutId: "c", branch: "main", head: "h",
      staged: false, paths: [], nameOnly: [], stat: "",
      patch: "", truncated: false, untracked: ["new.txt"]
    )
    XCTAssertEqual(ForgeGitDiffParser.commitEligibility(for: untrackedOnly), .noTrackedFiles)

    let truncated = AgentGitDiff(
      repoId: "r", checkoutId: "c", branch: "main", head: "h",
      staged: false, paths: ["a.swift", "b.swift"], nameOnly: ["a.swift", "b.swift"], stat: "",
      patch: "+x", truncated: true, untracked: []
    )
    XCTAssertEqual(ForgeGitDiffParser.commitEligibility(for: truncated), .eligible(trackedCount: 2))
    XCTAssertEqual(
      ForgeGitDiffParser.commitEligibility(for: truncated, selectedPaths: ["a.swift"]),
      .eligible(trackedCount: 1)
    )
    XCTAssertEqual(
      ForgeGitDiffParser.commitEligibility(for: truncated, selectedPaths: []),
      .eligible(trackedCount: 2)
    )
    XCTAssertEqual(
      ForgeGitDiffParser.commitEligibility(for: truncated, selectedPaths: ["untracked.txt"]),
      .noTrackedFiles
    )

    let valid = AgentGitDiff(
      repoId: "r", checkoutId: "c", branch: "main", head: "h",
      staged: true, paths: ["a.swift", "b.swift"], nameOnly: ["a.swift", "b.swift"], stat: "",
      patch: "@@ -1 +1 @@\n-a\n+b", truncated: false, untracked: []
    )
    XCTAssertEqual(ForgeGitDiffParser.commitEligibility(for: valid), .eligible(trackedCount: 2))
    XCTAssertEqual(
      ForgeGitDiffParser.commitEligibility(for: valid, selectedPaths: ["b.swift"]),
      .eligible(trackedCount: 1)
    )
  }

  func testWordDiffHighlightsChangedTokensInPairedLines() {
    let rawLines = [
      "@@ -1,3 +1,3 @@",
      " let keep = 1",
      "-let timeout = 20_000",
      "+let timeout = 512_000",
      "-let completelyDifferentLine = alphaBetaGamma()",
      "+// unrelated comment text here",
    ]
    let numbered = ForgeGitDiffParser.parseNumberedLines(from: rawLines)
    let highlights = ForgeGitDiffParser.computeWordHighlights(for: numbered)

    // Line index 2 ("-let timeout = 20_000") vs 3 ("+let timeout = 512_000"):
    // body without prefix is "let timeout = 20_000" -> "20_000" is at UTF-16 range 14..<20.
    let removedRanges = highlights[2] ?? []
    let addedRanges = highlights[3] ?? []
    XCTAssertEqual(removedRanges, [14..<20])
    XCTAssertEqual(addedRanges, [14..<21])

    // Unrelated lines (4 vs 5) should have no noisy highlights.
    XCTAssertNil(highlights[4])
    XCTAssertNil(highlights[5])
  }

  func testAggregateLineStatsIncludesLoadedSections() {
    let combined = [
      "a.swift": BotInspectorPanel.FileDiffSection(path: "a.swift", additions: 3, deletions: 1, lines: []),
    ]
    let loaded = [
      "unstaged::b.swift": BotInspectorPanel.FileDiffSection(path: "b.swift", additions: 5, deletions: 2, lines: []),
    ]
    let stats = ForgeGitDiffParser.aggregateLineStats(
      paths: ["a.swift", "b.swift"],
      sectionsByPath: combined,
      loadedSections: loaded,
      scopeKey: { "unstaged::\($0)" }
    )
    XCTAssertEqual(stats.additions, 8)
    XCTAssertEqual(stats.deletions, 3)
  }

  func testHunkIDsAndPathNavigationHelpers() {
    let lines = ForgeGitDiffParser.parseNumberedLines(from: [
      "@@ -1,2 +1,2 @@",
      "-a",
      "+b",
      "@@ -10,1 +10,1 @@",
      "+c",
    ])
    XCTAssertEqual(ForgeGitDiffParser.hunkIDs(from: lines), [0, 3])
    let split = ForgeGitDiffParser.buildSplitRows(from: lines)
    XCTAssertEqual(ForgeGitDiffParser.hunkRowIDs(from: split).count, 2)

    XCTAssertEqual(
      ForgeGitDiffParser.resolveSelectedPath(current: "b.swift", allPaths: ["a.swift", "b.swift"], filteredPaths: ["a.swift"]),
      "b.swift"
    )
    XCTAssertEqual(
      ForgeGitDiffParser.resolveSelectedPath(current: "gone.swift", allPaths: ["a.swift", "b.swift"], filteredPaths: ["b.swift"]),
      "b.swift"
    )
    XCTAssertEqual(ForgeGitDiffParser.adjacentPath(from: "a.swift", in: ["a.swift", "b.swift"], delta: 1), "b.swift")
    XCTAssertNil(ForgeGitDiffParser.adjacentPath(from: "a.swift", in: ["a.swift", "b.swift"], delta: -1))
  }
}
