import SwiftUI
import XCTest

@testable import ForgeNative

final class ReleaseSprintTests: XCTestCase {
  func testBinding() throws {
    XCTAssertThrowsError(try ReleaseBinding([:]))
    let initial = try ReleaseBinding(["supportsRelease": true])
    let start = initial.arguments(repo: "A", requirement: "RC")
    XCTAssertTrue(start["expected_release_requirement_id"] is NSNull)
    XCTAssertEqual(start["release_requirement_id"] as? String, "RC")
    let current = try ReleaseBinding([
      "data": [
        "supportsRelease": true,
        "policy": ["releaseRequirementId": "RC", "enforcementMode": "strict"],
        "release": ["mode": "maintenance"],
      ]
    ])
    XCTAssertEqual(current.mode, "maintenance")
    let stop = current.arguments(repo: "A", requirement: "RC")
    XCTAssertEqual(stop["enforcement_mode"] as? String, "strict")
    XCTAssertEqual(stop["expected_release_requirement_id"] as? String, "RC")
    XCTAssertTrue(stop["release_requirement_id"] is NSNull)
  }

  @MainActor func testReleaseRow() throws {
    for mode in ["development", "release", "blocked", "maintenance"] {
      XCTAssertNotEqual(ReleaseBinding.text(mode), mode)
      let row = ReleaseSprintRow(mode: mode, action: {}).padding().frame(width: 410).background(
        Color(nsColor: .windowBackgroundColor))
      let host = NSHostingView(rootView: row)
      host.setFrameSize(host.fittingSize)
      host.layoutSubtreeIfNeeded()
      XCTAssertGreaterThan(host.bounds.height, 32)
      if let path = ProcessInfo.processInfo.environment["FORGE_RELEASE_PREVIEW"] {
        let rep = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.cacheDisplay(in: host.bounds, to: rep)
        try rep.representation(using: .png, properties: [:])?.write(
          to: URL(fileURLWithPath: path + "-" + mode + ".png"))
      }
    }
  }
}
