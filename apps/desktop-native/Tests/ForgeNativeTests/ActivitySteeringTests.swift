import XCTest

@testable import ForgeNative

final class ActivitySteeringTests: XCTestCase {
  func testParseSteeringNoteFromSteerResponseSupportsTopLevelAndNestedData() {
    let direct: [String: Any] = [
      "steeringNote": [
        "noteId": "steer_abc123",
        "text": "Focus on macOS dark mode contrast first",
        "source": "user",
        "createdAt": "2026-12-29T01:00:00Z",
      ]
    ]
    let parsedDirect = RuntimeBotSteeringNoteIO.parseNote(fromSteerResponse: direct)
    XCTAssertEqual(parsedDirect?.noteId, "steer_abc123")
    XCTAssertEqual(parsedDirect?.text, "Focus on macOS dark mode contrast first")
    XCTAssertEqual(parsedDirect?.source, "user")
    XCTAssertFalse(parsedDirect?.isAcknowledged ?? true)

    let nested: [String: Any] = [
      "data": [
        "steeringNote": [
          "note_id": "steer_xyz",
          "text": "Keep footer compact",
          "source": "operator",
          "created_at": "2026-12-29T01:02:00Z",
          "acknowledged_at": "2026-12-29T01:03:00Z",
        ]
      ]
    ]
    let parsedNested = RuntimeBotSteeringNoteIO.parseNote(fromSteerResponse: nested)
    XCTAssertEqual(parsedNested?.noteId, "steer_xyz")
    XCTAssertEqual(parsedNested?.source, "operator")
    XCTAssertTrue(parsedNested?.isAcknowledged ?? false)
  }

  func testParseSteeringNotesFromRunResponseFiltersInvalidEntries() {
    let response: [String: Any] = [
      "run": [
        "runId": "botrun-demo",
        "steeringNotes": [
          ["noteId": "steer_1", "text": "First note", "source": "user", "createdAt": "2026-12-29T01:00:00Z"],
          ["noteId": "", "text": "Missing id"],
          ["noteId": "steer_2", "text": "   "],
          ["noteId": "steer_3", "text": "Second valid note", "source": "user", "createdAt": "2026-12-29T01:01:00Z"],
        ],
      ]
    ]
    let notes = RuntimeBotSteeringNoteIO.parseNotes(fromRunResponse: response)
    XCTAssertEqual(notes.map(\.noteId), ["steer_1", "steer_3"])
  }

  func testActivitySteeringEligibilityRequiresRunIdAndActiveStatus() {
    let runningWithRunId = DetaillessActivityItem(
      id: "run:1",
      taskRef: "REQ-1",
      requirementId: "REQ-1",
      title: "Active Bot Run",
      projectName: "forge",
      status: .running,
      requirementActive: true,
      actuallyRunning: true,
      stageSummary: "Implementing",
      blocker: nil,
      updatedAt: "2026-12-29T01:00:00Z",
      currentPlanId: nil,
      runId: "botrun-product-builder-123",
      model: nil,
      turns: 1,
      evidenceCount: 0
    )
    XCTAssertTrue(ActivitySteeringEligibility.isEligible(runningWithRunId))

    let runningWithoutRunId = DetaillessActivityItem(
      id: "task:1",
      taskRef: "REQ-2",
      requirementId: "REQ-2",
      title: "No Run ID",
      projectName: "forge",
      status: .running,
      requirementActive: true,
      actuallyRunning: true,
      stageSummary: "Implementing",
      blocker: nil,
      updatedAt: "2026-12-29T01:00:00Z",
      currentPlanId: nil,
      runId: nil,
      model: nil,
      turns: 1,
      evidenceCount: 0
    )
    XCTAssertFalse(ActivitySteeringEligibility.isEligible(runningWithoutRunId))
  }

  @MainActor
  func testRuntimeBotControlStoreSendAndFetchSteeringNotes() async throws {
    let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let store = RuntimeBotControlStore(
      profilesURL: tempDir.appendingPathComponent("profiles.json"),
      workflowMemoriesURL: tempDir.appendingPathComponent("memories.json")
    ) { action, args in
      if action == "session_steer" {
        XCTAssertEqual(args["run_id"] as? String, "botrun-active-1")
        XCTAssertEqual(args["text"] as? String, "Skip telemetry refactor")
        XCTAssertEqual(args["source"] as? String, "user")
        return [
          "steeringNote": [
            "noteId": "steer_99",
            "text": "Skip telemetry refactor",
            "source": "user",
            "createdAt": "2026-12-29T01:05:00Z",
          ]
        ]
      }
      if action == "get_run" {
        return [
          "run": [
            "steeringNotes": [
              [
                "noteId": "steer_99",
                "text": "Skip telemetry refactor",
                "source": "user",
                "createdAt": "2026-12-29T01:05:00Z",
                "acknowledgedAt": "2026-12-29T01:06:00Z",
              ]
            ]
          ]
        ]
      }
      return [:]
    }

    let sent = try await store.sendSteeringNote(runId: "botrun-active-1", text: "  Skip telemetry refactor  ")
    XCTAssertEqual(sent.noteId, "steer_99")
    XCTAssertFalse(sent.isAcknowledged)

    let fetched = await store.fetchSteeringNotes(runId: "botrun-active-1")
    XCTAssertEqual(fetched.count, 1)
    XCTAssertTrue(fetched[0].isAcknowledged)
  }

  @MainActor
  func testFetchSteeringNotesThrowingPropagatesTransportError() async {
    struct StubError: LocalizedError {
      var errorDescription: String? { "stub_fetch_failed" }
    }
    let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let store = RuntimeBotControlStore(
      profilesURL: tempDir.appendingPathComponent("profiles.json"),
      workflowMemoriesURL: tempDir.appendingPathComponent("memories.json")
    ) { action, _ in
      if action == "get_run" { throw StubError() }
      return [:]
    }

    do {
      _ = try await store.fetchSteeringNotesThrowing(runId: "botrun-active-1")
      XCTFail("Expected fetchSteeringNotesThrowing to throw")
    } catch {
      XCTAssertEqual(error.localizedDescription, "stub_fetch_failed")
    }
  }
  func testPresentableErrorLocalizesBridgeCodesAndDekernelizesSystemErrors() {
    let localizedTimeout = ActivitySteeringComposer.presentableError(
      "FORGE_DESKTOP_TIMEOUT",
      language: .zhHans
    )
    XCTAssertFalse(localizedTimeout.contains("FORGE_DESKTOP_TIMEOUT"))
    XCTAssertEqual(
      localizedTimeout,
      ForgeBridgeErrorLocalizer.presentableNotice("FORGE_DESKTOP_TIMEOUT", language: .zhHans).message
    )

    let rawSocket = "connect ECONNREFUSED 127.0.0.1:4318"
    let sanitizedEn = ActivitySteeringComposer.presentableError(rawSocket, language: .en)
    XCTAssertFalse(sanitizedEn.contains("ECONNREFUSED"))
    XCTAssertFalse(sanitizedEn.contains("127.0.0.1"))
    XCTAssertEqual(sanitizedEn, L10n.t("bridge.error.generic", language: .en))
  }
}
