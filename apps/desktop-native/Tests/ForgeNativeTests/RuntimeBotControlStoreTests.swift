import XCTest

@testable import ForgeNative

final class RuntimeBotControlStoreTests: XCTestCase {
  private func makeTempProfilesURL() throws -> URL {
    let dir = FileManager.default.temporaryDirectory
      .appendingPathComponent("forge-runtime-bot-tests-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    return dir.appendingPathComponent("profiles.json")
  }

  private func sampleBackendV2Profiles() -> [String: [String: Any]] {
    [
      "mocha": [
        "schemaVersion": 2,
        "botId": "mocha",
        "name": "mocha",
        "tier": "assistant",
        "lifecycle": "pinned",
        "roleSummary": "默认主助手",
        "revision": 1,
        "updatedAt": "2026-12-18T08:00:00.000Z",
        "evolution": [
          "uses": 0,
          "cleanPasses": 0,
          "failures": 0,
          "consecutiveFailures": 0,
          "failuresSinceEvolution": 0,
          "passRate": 0.0,
          "locked": false,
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
        "roleSummary": "限定范围开发",
        "systemInstructions": "v2 rules",
        "revision": 2,
        "updatedAt": "2026-12-18T08:00:00.000Z",
        "evolution": [
          "uses": 4,
          "cleanPasses": 3,
          "failures": 1,
          "consecutiveFailures": 1,
          "failuresSinceEvolution": 1,
          "passRate": 0.75,
          "lastUsedAt": "2026-12-18T07:50:00.000Z",
          "lastEvolvedAt": "2026-12-18T07:30:00.000Z",
          "lastEvolutionSummary": "收敛编译纪律",
          "locked": false,
          "policy": [
            "autoRollbackAfterFailures": 3,
            "maxSnapshots": 8,
            "archiveAfterDays": 45,
          ],
          "snapshots": [
            [
              "revision": 1,
              "recordedAt": "2026-12-18T07:00:00.000Z",
              "summary": "v1 baseline",
              "systemInstructions": "v1 rules",
            ]
          ],
        ],
      ],
    ]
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

  func testParsesExactBackendV2SchemaIncludingEvolutionLockedAndPolicy() throws {
    let url = try makeTempProfilesURL()
    defer { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }

    let v2: [String: Any] = [
      "schemaVersion": 2,
      "updatedAt": "2026-12-18T08:00:00.000Z",
      "profiles": sampleBackendV2Profiles(),
    ]
    try JSONSerialization.data(withJSONObject: v2).write(to: url)

    let groups = try RuntimeBotProfilesStoreIO.loadGroups(from: url)
    XCTAssertEqual(groups.count, 1)
    XCTAssertEqual(groups[0].assistant.botId, "mocha")
    XCTAssertEqual(groups[0].specialists.count, 1)

    let builder = groups[0].specialists[0]
    XCTAssertEqual(builder.botId, "feature-builder")
    XCTAssertEqual(builder.systemInstructions, "v2 rules")
    XCTAssertFalse(builder.locked)
    XCTAssertTrue(builder.evolution.hasSilentEvolution)
    XCTAssertTrue(builder.canRollback)
    XCTAssertEqual(builder.evolution.uses, 4)
    XCTAssertEqual(builder.evolution.cleanPasses, 3)
    XCTAssertEqual(builder.evolution.failures, 1)
    XCTAssertEqual(builder.evolution.failuresSinceEvolution, 1)
    XCTAssertEqual(builder.evolution.passRate, 0.75, accuracy: 0.0001)
    XCTAssertEqual(builder.evolution.policy?.autoRollbackAfterFailures, 3)
    XCTAssertEqual(builder.evolution.policy?.maxSnapshots, 8)
    XCTAssertEqual(builder.evolution.policy?.archiveAfterDays, 45)
    XCTAssertEqual(builder.evolution.snapshots.first?.recordedAt, "2026-12-18T07:00:00.000Z")
  }

  @MainActor
  func testSingleWriterRpcMutationsUseExpectedRevisionAndGuardLockedRollback() async throws {
    final class MockRuntime: @unchecked Sendable {
      var profiles: [String: [String: Any]]
      var calls: [(action: String, args: [String: Any])] = []

      init(profiles: [String: [String: Any]]) {
        self.profiles = profiles
      }

      func handle(action: String, args: [String: Any]) throws -> [String: Any] {
        calls.append((action, args))
        switch action {
        case "list":
          return ["bots": Array(profiles.values)]
        case "upsert":
          let botId = args["bot_id"] as! String
          let policy = args["evolution_policy"] as? [String: Any]
          var evo: [String: Any] = [
            "uses": 0,
            "cleanPasses": 0,
            "failures": 0,
            "consecutiveFailures": 0,
            "failuresSinceEvolution": 0,
            "passRate": 0.0,
            "locked": false,
            "snapshots": [],
          ]
          if let autoRb = policy?["auto_rollback_after_failures"] as? Int {
            evo["policy"] = ["autoRollbackAfterFailures": autoRb]
          }
          profiles[botId] = [
            "schemaVersion": 2,
            "botId": botId,
            "name": args["name"] as? String ?? botId,
            "tier": args["tier"] as? String ?? "specialist",
            "parentBotId": args["parent_bot_id"] as? String ?? "mocha",
            "lifecycle": args["lifecycle"] as? String ?? "reusable",
            "roleSummary": args["role_summary"] as? String ?? "",
            "systemInstructions": args["system_instructions"] as? String ?? "",
            "revision": 1,
            "updatedAt": "2026-12-18T08:10:00.000Z",
            "evolution": evo,
          ]
          return ["bot": profiles[botId]!]
        case "set_governance":
          let botId = args["bot_id"] as! String
          var p = profiles[botId]!
          let currentRev = p["revision"] as! Int
          if let expected = args["expected_revision"] as? Int, expected != currentRev {
            throw RuntimeBotControlStoreError.remote("BOT_REVISION_CONFLICT")
          }
          if let name = args["name"] as? String { p["name"] = name }
          if let role = args["role_summary"] as? String { p["roleSummary"] = role }
          if let inst = args["system_instructions"] as? String { p["systemInstructions"] = inst }
          if let lc = args["lifecycle"] as? String { p["lifecycle"] = lc }
          var evo = p["evolution"] as! [String: Any]
          if let locked = args["locked"] as? Bool { evo["locked"] = locked }
          if let pol = args["evolution_policy"] as? [String: Any],
            let autoRb = pol["auto_rollback_after_failures"] as? Int
          {
            var existingPol = (evo["policy"] as? [String: Any]) ?? [:]
            existingPol["autoRollbackAfterFailures"] = autoRb
            evo["policy"] = existingPol
          }
          p["evolution"] = evo
          p["revision"] = currentRev + 1
          profiles[botId] = p
          return ["bot": p]
        case "rollback_profile":
          let botId = args["bot_id"] as! String
          var p = profiles[botId]!
          let currentRev = p["revision"] as! Int
          var evo = p["evolution"] as! [String: Any]
          let snaps = evo["snapshots"] as! [[String: Any]]
          let target = snaps.last!
          p["systemInstructions"] = target["systemInstructions"]
          p["revision"] = currentRev + 1
          evo["consecutiveFailures"] = 0
          evo["failuresSinceEvolution"] = 0
          evo["lastEvolutionSummary"] = "Rolled back"
          p["evolution"] = evo
          profiles[botId] = p
          return ["bot": p]
        case "delete":
          let botId = args["bot_id"] as! String
          profiles.removeValue(forKey: botId)
          return ["botId": botId, "deleted": true]
        default:
          throw RuntimeBotControlStoreError.remote("UNSUPPORTED")
        }
      }
    }

    let mock = MockRuntime(profiles: sampleBackendV2Profiles())
    let store = RuntimeBotControlStore(transport: { action, args in
      try mock.handle(action: action, args: args)
    })

    await store.refreshAsync()
    XCTAssertEqual(store.groups.count, 1)
    XCTAssertEqual(store.groups[0].specialists.count, 1)

    // Create custom specialist
    let created = await store.createSpecialistAsync(
      RuntimeSpecialistDraft(
        botId: "ios-reviewer",
        name: "iOS 架构审查",
        parentBotId: "mocha",
        roleSummary: "SwiftUI 审查",
        systemInstructions: "Check retain cycles",
        lifecycle: .reusable,
        autoRollbackAfterFailures: 0
      )
    )
    XCTAssertTrue(created)
    XCTAssertEqual(store.profile(for: "ios-reviewer")?.evolution.policy?.autoRollbackAfterFailures, 0)

    // Pin lifecycle via set_governance with expected_revision
    let pinned = await store.setLifecycleAsync(botId: "feature-builder", lifecycle: .pinned)
    XCTAssertTrue(pinned)
    XCTAssertEqual(store.profile(for: "feature-builder")?.lifecycle, .pinned)
    XCTAssertEqual(store.profile(for: "feature-builder")?.revision, 3)

    // Lock prevents rollback
    let locked = await store.toggleLockedAsync(botId: "feature-builder")
    XCTAssertTrue(locked)
    XCTAssertTrue(store.profile(for: "feature-builder")?.locked == true)
    let blockedRollback = await store.rollbackAsync(botId: "feature-builder")
    XCTAssertFalse(blockedRollback)
    XCTAssertNotNil(store.errorMessage)

    // Unlock and rollback succeeds
    _ = await store.toggleLockedAsync(botId: "feature-builder")
    let rolledBack = await store.rollbackAsync(botId: "feature-builder")
    XCTAssertTrue(rolledBack)
    XCTAssertEqual(store.profile(for: "feature-builder")?.systemInstructions, "v1 rules")
    XCTAssertEqual(store.profile(for: "feature-builder")?.evolution.consecutiveFailures, 0)

    // Delete custom specialist
    let deleted = await store.deleteSpecialistAsync(botId: "ios-reviewer")
    XCTAssertTrue(deleted)
    XCTAssertNil(store.profile(for: "ios-reviewer"))
  }

  @MainActor
  func testWorkflowMemoriesParseAndStripClosedRequirementId() async throws {
    final class CallRecorder: @unchecked Sendable {
      var calls: [(String, [String: Any])] = []
    }
    let recorder = CallRecorder()
    let store = RuntimeBotControlStore(
      profilesURL: try makeTempProfilesURL(),
      workflowMemoriesURL: try makeTempProfilesURL().deletingLastPathComponent().appendingPathComponent("workflow-memories.json")
    ) { action, args in
      recorder.calls.append((action, args))
      if action == "list_workflow_memories" {
        return [
          "memories": [
            [
              "memoryId": "wfmem-abc123",
              "botId": "product-builder",
              "repoId": "repo_123",
              "workflowId": "build-loop",
              "stage": "build",
              "lastRunId": "run-old",
              "lastRequirementId": "REQ-CLOSED-1",
              "lastSummary": "Closed slice cleanly",
              "allowedPaths": ["apps/desktop-native/"],
              "successCount": 3,
              "firstSucceededAt": "2026-12-26T00:00:00.000Z",
              "lastSucceededAt": "2026-12-27T01:00:00.000Z",
              "replayAction": [
                "capabilityId": "bot.control",
                "action": "session_open",
                "mode": "replay",
                "label": "Replay build-loop",
                "arguments": [
                  "bot_id": "product-builder",
                  "repo_id": "repo_123",
                  "requirement_id": "REQ-CLOSED-1",
                  "allowed_paths": ["apps/desktop-native/"],
                ],
              ],
              "refineAction": [
                "capabilityId": "bot.control",
                "action": "session_open",
                "mode": "refine",
                "label": "Refine build-loop",
                "arguments": [
                  "bot_id": "product-builder",
                  "repo_id": "repo_123",
                  "requirement_id": "REQ-CLOSED-1",
                  "new_run": true,
                ],
              ],
            ]
          ]
        ]
      }
      if action == "session_open" {
        return [
          "recalledWorkflowMemories": [
            [
              "memory": [
                "memoryId": "wfmem-abc123",
                "botId": "product-builder",
                "repoId": "repo_123",
                "workflowId": "build-loop",
                "lastRunId": "run-old",
                "lastRequirementId": "REQ-CLOSED-1",
                "successCount": 3,
              ],
              "score": 0.92,
              "matchReasons": ["repo", "bot"],
            ]
          ]
        ]
      }
      return [:]
    }

    await store.refreshWorkflowMemoriesAsync(repoId: "repo_123")
    XCTAssertEqual(store.workflowMemories.count, 1)
    let item = store.workflowMemories[0]
    XCTAssertEqual(item.memory.displayTitle, "build-loop")
    XCTAssertNil(item.replayAction.rpcArguments["requirement_id"])
    XCTAssertNil(item.refineAction.rpcArguments["requirement_id"])
    XCTAssertTrue(item.refineAction.newRun)

    let okReplay = await store.executeWorkflowMemoryActionAsync(item.replayAction)
    XCTAssertTrue(okReplay)
    XCTAssertEqual(store.lastReusedWorkflowLabel, "Replay build-loop")
    XCTAssertEqual(store.recalledWorkflowMemories.count, 1)
    XCTAssertEqual(store.recalledWorkflowMemories[0].score, 0.92)
    XCTAssertEqual(store.recalledWorkflowMemories[0].matchReasons, ["repo", "bot"])

    let replayCall = try XCTUnwrap(recorder.calls.last(where: { $0.0 == "session_open" }))
    XCTAssertNil(replayCall.1["requirement_id"])
    XCTAssertNil(replayCall.1["new_run"])
  }

  @MainActor
  func testWorkflowMemoriesRefreshAutoRecallsActiveRun() async throws {
    final class CallRecorder: @unchecked Sendable {
      var calls: [(String, [String: Any])] = []
    }
    let recorder = CallRecorder()
    let store = RuntimeBotControlStore(
      profilesURL: try makeTempProfilesURL(),
      workflowMemoriesURL: try makeTempProfilesURL().deletingLastPathComponent().appendingPathComponent("workflow-memories.json")
    ) { action, args in
      recorder.calls.append((action, args))
      switch action {
      case "list_workflow_memories":
        return ["memories": []]
      case "list_runs":
        return ["runs": [["runId": "botrun-active-1", "status": "active"]]]
      case "session_directive":
        return [
          "recalledWorkflowMemories": [
            [
              "memory": [
                "memoryId": "wfmem-recalled-1",
                "botId": "product-builder",
                "repoId": "repo_123",
                "workflowId": "build-loop",
                "lastRunId": "run-prev",
                "lastRequirementId": "REQ-CLOSED-9",
                "successCount": 2,
              ],
              "score": 0.88,
              "matchReasons": ["stage"],
            ]
          ]
        ]
      default:
        return [:]
      }
    }

    await store.refreshWorkflowMemoriesAsync(repoId: "repo_123")
    XCTAssertEqual(store.recalledWorkflowMemories.count, 1)
    XCTAssertEqual(store.recalledWorkflowMemories[0].id, "wfmem-recalled-1")
    XCTAssertNil(store.recalledWorkflowMemories[0].replayAction.rpcArguments["requirement_id"])
    let directiveCall = try XCTUnwrap(recorder.calls.first(where: { $0.0 == "session_directive" }))
    XCTAssertEqual(directiveCall.1["run_id"] as? String, "botrun-active-1")
  }

  @MainActor
  func testWorkflowMemoriesFallbackRecallsActiveRunAndClearsWhenNoActiveRun() async throws {
    final class State: @unchecked Sendable {
      var hasActiveRun = true
    }
    let state = State()
    let tempDir = try makeTempProfilesURL().deletingLastPathComponent()
    let fallbackURL = tempDir.appendingPathComponent("workflow-memories.json")
    let store = RuntimeBotControlStore(
      profilesURL: tempDir.appendingPathComponent("profiles.json"),
      workflowMemoriesURL: fallbackURL
    ) { action, _ in
      switch action {
      case "list_workflow_memories":
        throw NSError(domain: "forge.test", code: 404, userInfo: [NSLocalizedDescriptionKey: "action not supported"])
      case "list_runs":
        if state.hasActiveRun {
          return ["runs": [["runId": "botrun-live-2", "status": "active"]]]
        }
        return ["runs": []]
      case "session_directive":
        return [
          "recalledWorkflowMemories": [
            [
              "memory": [
                "memoryId": "wfmem-fallback-1",
                "botId": "product-builder",
                "repoId": "repo_123",
                "workflowId": "build-loop",
                "lastRunId": "run-prev",
                "successCount": 1,
              ],
              "score": 0.75,
              "matchReasons": ["repo"],
            ]
          ]
        ]
      default:
        return [:]
      }
    }

    // 1. Even when list_workflow_memories fails (pre-cutover runtime), active-run recall still runs.
    await store.refreshWorkflowMemoriesAsync(repoId: "repo_123")
    XCTAssertEqual(store.recalledWorkflowMemories.count, 1)
    XCTAssertEqual(store.recalledWorkflowMemories[0].id, "wfmem-fallback-1")

    // 2. When no active run remains, stale recalledWorkflowMemories are cleared.
    state.hasActiveRun = false
    await store.refreshWorkflowMemoriesAsync(repoId: "repo_123")
    XCTAssertTrue(store.recalledWorkflowMemories.isEmpty)
  }

  @MainActor
  func testWorkflowMemoryActionClearsEmptyRecallAndRecallsByReturnedRunId() async throws {
    final class State: @unchecked Sendable {
      var mode: Int = 0
      var directiveRunIds: [String] = []
    }
    let state = State()
    let tempDir = try makeTempProfilesURL().deletingLastPathComponent()
    let store = RuntimeBotControlStore(
      profilesURL: tempDir.appendingPathComponent("profiles.json"),
      workflowMemoriesURL: tempDir.appendingPathComponent("workflow-memories.json")
    ) { action, args in
      switch action {
      case "list_workflow_memories":
        return ["memories": []]
      case "list_runs":
        return ["runs": [["runId": "botrun-init", "status": "active"]]]
      case "session_directive":
        if let rid = args["run_id"] as? String {
          state.directiveRunIds.append(rid)
        }
        return [
          "recalledWorkflowMemories": [
            [
              "memory": [
                "memoryId": state.mode == 2 ? "wfmem-recalled-2" : "wfmem-init-1",
                "botId": "product-builder",
                "repoId": "repo_123",
                "workflowId": "build-loop",
                "lastRunId": "run-prev",
                "successCount": 1,
              ],
              "score": 0.8,
              "matchReasons": ["repo"],
            ]
          ]
        ]
      case "session_open":
        if state.mode == 1 {
          // Explicit empty recalledWorkflowMemories must clear stale items.
          return ["run": ["runId": "botrun-empty"], "recalledWorkflowMemories": []]
        }
        // Omitted recalledWorkflowMemories must trigger recall for the returned runId.
        return ["run": ["runId": "botrun-next"]]
      default:
        return [:]
      }
    }

    await store.refreshWorkflowMemoriesAsync(repoId: "repo_123")
    XCTAssertEqual(store.recalledWorkflowMemories.map(\.id), ["wfmem-init-1"])

    let replayAction = RuntimeBotWorkflowReplayAction(
      capabilityId: "bot.control",
      action: "session_open",
      mode: .replay,
      label: "Replay build-loop",
      botId: "product-builder",
      repoId: "repo_123",
      allowedPaths: [],
      newRun: false
    )

    state.mode = 1
    let ok1 = await store.executeWorkflowMemoryActionAsync(replayAction)
    XCTAssertTrue(ok1)
    XCTAssertTrue(store.recalledWorkflowMemories.isEmpty)

    state.mode = 2
    let ok2 = await store.executeWorkflowMemoryActionAsync(replayAction)
    XCTAssertTrue(ok2)
    XCTAssertEqual(store.recalledWorkflowMemories.map(\.id), ["wfmem-recalled-2"])
    XCTAssertEqual(state.directiveRunIds.last, "botrun-next")
  }

  @MainActor
  func testWorkflowMemoryActionTracksActiveActionAndDismissesBanner() async throws {
    let gate = AsyncGate()
    let tempDir = try makeTempProfilesURL().deletingLastPathComponent()
    let store = RuntimeBotControlStore(
      profilesURL: tempDir.appendingPathComponent("profiles.json"),
      workflowMemoriesURL: tempDir.appendingPathComponent("workflow-memories.json")
    ) { action, _ in
      if action == "session_open" {
        await gate.wait()
        return ["run": ["runId": "botrun-active"], "recalledWorkflowMemories": []]
      }
      return [:]
    }

    let refineAction = RuntimeBotWorkflowReplayAction(
      capabilityId: "bot.control",
      action: "session_open",
      mode: .refine,
      label: "Refine build-loop",
      botId: "product-builder",
      repoId: "repo_123",
      allowedPaths: [],
      newRun: true
    )

    let task = Task {
      await store.executeWorkflowMemoryActionAsync(refineAction, memoryId: "wfmem-1")
    }
    try await Task.sleep(nanoseconds: 30_000_000)

    let inFlightAction = store.activeWorkflowMemoryAction
    let inFlightMutating = store.isMutating
    XCTAssertEqual(
      inFlightAction,
      RuntimeBotControlStore.ActiveWorkflowMemoryAction(memoryId: "wfmem-1", mode: .refine)
    )
    XCTAssertTrue(inFlightMutating)

    await gate.open()
    let ok = await task.value
    XCTAssertTrue(ok)
    let afterAction = store.activeWorkflowMemoryAction
    let afterMutating = store.isMutating
    let afterLabel = store.lastReusedWorkflowLabel
    let afterRunId = store.lastReusedWorkflowRunId
    let afterBotId = store.lastReusedWorkflowBotId
    XCTAssertNil(afterAction)
    XCTAssertFalse(afterMutating)
    XCTAssertEqual(afterLabel, "Refine build-loop")
    XCTAssertEqual(afterRunId, "botrun-active")
    XCTAssertEqual(afterBotId, "product-builder")

    store.dismissLastReusedWorkflowBanner()
    let dismissedLabel = store.lastReusedWorkflowLabel
    let dismissedRunId = store.lastReusedWorkflowRunId
    let dismissedBotId = store.lastReusedWorkflowBotId
    XCTAssertNil(dismissedLabel)
    XCTAssertNil(dismissedRunId)
    XCTAssertNil(dismissedBotId)
  }
}

private actor AsyncGate {
  private var isOpen = false
  private var waiters: [CheckedContinuation<Void, Never>] = []

  func wait() async {
    if isOpen { return }
    await withCheckedContinuation { continuation in
      waiters.append(continuation)
    }
  }

  func open() {
    isOpen = true
    let pending = waiters
    waiters.removeAll()
    for waiter in pending {
      waiter.resume()
    }
  }
}
