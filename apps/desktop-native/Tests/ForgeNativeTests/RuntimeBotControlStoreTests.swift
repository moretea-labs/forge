import XCTest

@testable import ForgeNative

final class RuntimeBotControlStoreTests: XCTestCase {
  private func makeTempProfilesURL() throws -> URL {
    let dir = FileManager.default.temporaryDirectory
      .appendingPathComponent("forge-runtime-bot-tests-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    return dir.appendingPathComponent("profiles.json")
  }

  func testRejectsLegacySchemaV1() throws {
    let url = try makeTempProfilesURL()
    defer { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
    let v1: [String: Any] = ["schemaVersion": 1, "profiles": [:]]
    try JSONSerialization.data(withJSONObject: v1).write(to: url)

    XCTAssertThrowsError(try RuntimeBotProfilesStoreIO.loadGroups(from: url)) { error in
      XCTAssertEqual(
        error as? RuntimeBotControlStoreError,
        .legacyOrInvalidSchema(1)
      )
    }
  }

  func testLoadsV2HierarchyAndSupportsLockPinRollback() throws {
    let url = try makeTempProfilesURL()
    defer { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }

    let v2: [String: Any] = [
      "schemaVersion": 2,
      "updatedAt": "2026-12-18T08:00:00.000Z",
      "profiles": [
        "mocha": [
          "schemaVersion": 2,
          "botId": "mocha",
          "name": "mocha",
          "tier": "assistant",
          "lifecycle": "pinned",
          "locked": false,
          "roleSummary": "默认主助手",
          "revision": 1,
          "updatedAt": "2026-12-18T08:00:00.000Z",
          "evolution": [
            "version": 1,
            "consecutiveSuccesses": 0,
            "consecutiveFailures": 0,
            "totalRuns": 0,
            "snapshots": [],
          ],
        ],
        "feature-builder": [
          "schemaVersion": 2,
          "botId": "feature-builder",
          "name": "特性开发工程师",
          "tier": "specialist",
          "parentBotId": "mocha",
          "lifecycle": "reusable",
          "locked": false,
          "roleSummary": "限定范围开发",
          "systemInstructions": "v2 rules",
          "revision": 2,
          "updatedAt": "2026-12-18T08:00:00.000Z",
          "evolution": [
            "version": 2,
            "consecutiveSuccesses": 0,
            "consecutiveFailures": 1,
            "totalRuns": 3,
            "lastEvolutionSummary": "收敛编译纪律",
            "snapshots": [
              [
                "revision": 1,
                "capturedAt": "2026-12-18T07:00:00.000Z",
                "summary": "v1 baseline",
                "systemInstructions": "v1 rules",
              ]
            ],
          ],
        ],
      ],
    ]
    try JSONSerialization.data(withJSONObject: v2).write(to: url)

    let groups = try RuntimeBotProfilesStoreIO.loadGroups(from: url)
    XCTAssertEqual(groups.count, 1)
    XCTAssertEqual(groups[0].assistant.botId, "mocha")
    XCTAssertEqual(groups[0].specialists.count, 1)
    XCTAssertEqual(groups[0].specialists[0].botId, "feature-builder")
    XCTAssertTrue(groups[0].specialists[0].evolution.hasSilentEvolution)
    XCTAssertTrue(groups[0].specialists[0].canRollback)

    // Pin lifecycle
    let pinned = try RuntimeBotProfilesStoreIO.setLifecycle(
      botId: "feature-builder", lifecycle: .pinned, url: url)
    XCTAssertEqual(pinned[0].specialists[0].lifecycle, .pinned)

    // Lock prevents rollback
    let locked = try RuntimeBotProfilesStoreIO.toggleLocked(botId: "feature-builder", url: url)
    XCTAssertTrue(locked[0].specialists[0].locked)
    XCTAssertFalse(locked[0].specialists[0].canRollback)
    XCTAssertThrowsError(
      try RuntimeBotProfilesStoreIO.rollbackToLatestSnapshot(botId: "feature-builder", url: url)
    ) { error in
      XCTAssertEqual(error as? RuntimeBotControlStoreError, .profileLocked("feature-builder"))
    }

    // Unlock and rollback restores v1 instructions and resets consecutiveFailures
    _ = try RuntimeBotProfilesStoreIO.toggleLocked(botId: "feature-builder", url: url)
    let rolledBack = try RuntimeBotProfilesStoreIO.rollbackToLatestSnapshot(
      botId: "feature-builder", url: url)
    XCTAssertEqual(rolledBack[0].specialists[0].revision, 3)
    XCTAssertEqual(rolledBack[0].specialists[0].evolution.consecutiveFailures, 0)
    XCTAssertEqual(rolledBack[0].specialists[0].evolution.lastEvolutionSummary, "已回滚至快照 r1")

    let raw = try XCTUnwrap(
      try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    let profiles = try XCTUnwrap(raw["profiles"] as? [String: [String: Any]])
    XCTAssertEqual(profiles["feature-builder"]?["systemInstructions"] as? String, "v1 rules")
  }
}
