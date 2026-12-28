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
}
