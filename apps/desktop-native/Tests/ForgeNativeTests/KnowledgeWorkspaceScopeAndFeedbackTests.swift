import XCTest

@testable import ForgeNative

final class KnowledgeWorkspaceScopeAndFeedbackTests: XCTestCase {
  private static func overviewPayload(scopeKey: String, summary: String) -> [String: Any] {
    [
      "scopeKey": scopeKey,
      "sourceDigest": "digest-\(scopeKey)",
      "synthesizedBy": "test",
      "summary": summary,
      "themes": [],
      "attentionNotes": [],
      "memoryCount": 3,
      "consolidatedCount": 1,
      "updatedAt": "2027-01-02T00:00:00Z",
      "cached": false,
    ]
  }

  private static func makeKnowledgeItem(scopeKind: String, scopeId: String, id: String)
    -> KnowledgeItemDetail
  {
    KnowledgeItemDetail(
      memory: KnowledgeMemoryDetail(
        id: id,
        revision: 1,
        canonicalText: "Sample memory for \(scopeKind)",
        concepts: ["knowledge.test"],
        facets: ["learning"],
        confidence: 0.9,
        scope: KnowledgeScopeDetail(kind: scopeKind, id: scopeId),
        provenance: KnowledgeProvenanceDetail(sourceKind: "controller", recordedAt: "2027-01-02T00:00:00Z")
      ),
      recentUsage: nil,
      layer: "knowledge"
    )
  }

  @MainActor
  func testLoadMemoryOverviewSupersedesInFlightRequestAndRejectsStaleCompletion() async {
    let store = KnowledgeWorkspaceStore()
    store.currentProjectOnly = true

    var firstContinuation: CheckedContinuation<[String: Any], Error>?
    let firstStarted = expectation(description: "first overview request started")
    let secondCompleted = expectation(description: "second overview request completed")

    let firstTask = Task { @MainActor in
      await store.loadMemoryOverview(
        repoId: "repo_a",
        checkoutId: "checkout_a",
        bridgeRequest: { _, args in
          XCTAssertEqual(args["repoId"] as? String, "repo_a")
          return try await withCheckedThrowingContinuation { continuation in
            firstContinuation = continuation
            firstStarted.fulfill()
          }
        }
      )
    }

    await fulfillment(of: [firstStarted], timeout: 2.0)
    XCTAssertTrue(store.overviewLoading)

    // Trigger a newer scope request while the first is still in flight; it must NOT be dropped.
    await store.loadMemoryOverview(
      repoId: "repo_b",
      checkoutId: "checkout_b",
      bridgeRequest: { _, args in
        XCTAssertEqual(args["repoId"] as? String, "repo_b")
        secondCompleted.fulfill()
        return Self.overviewPayload(scopeKey: "project:repo_b", summary: "Repo B overview")
      }
    )

    await fulfillment(of: [secondCompleted], timeout: 2.0)
    XCTAssertEqual(store.overview?.summary, "Repo B overview")
    XCTAssertFalse(store.overviewLoading)

    // Complete the older request late; it must NOT overwrite Repo B's overview.
    firstContinuation?.resume(
      returning: Self.overviewPayload(scopeKey: "project:repo_a", summary: "Stale Repo A overview")
    )
    await firstTask.value

    XCTAssertEqual(store.overview?.summary, "Repo B overview")
    XCTAssertEqual(store.overviewScopeKey, "project:repo_b:checkout_b")
    XCTAssertFalse(store.overviewLoading)
  }

  @MainActor
  func testLoadMemoryOverviewClearsStaleOverviewWhenNewScopeFails() async {
    let store = KnowledgeWorkspaceStore()
    store.currentProjectOnly = true

    await store.loadMemoryOverview(
      repoId: "repo_a",
      checkoutId: "checkout_a",
      bridgeRequest: { _, _ in
        Self.overviewPayload(scopeKey: "project:repo_a", summary: "Repo A overview")
      }
    )
    XCTAssertEqual(store.overview?.summary, "Repo A overview")

    await store.loadMemoryOverview(
      repoId: "repo_b",
      checkoutId: "checkout_b",
      bridgeRequest: { _, _ in
        throw ForgeBridgeError.invalidResponse
      }
    )

    XCTAssertNil(store.overview)
    XCTAssertEqual(store.overviewScopeKey, "project:repo_b:checkout_b")
    XCTAssertFalse(store.overviewLoading)
  }

  func testRecordKnowledgeSheetRequestArgsOmitsRepoForWorkspaceScope() {
    let workspaceArgs = RecordKnowledgeSheet.requestArgs(
      scope: "workspace",
      summary: "Global rule",
      concept: "workspace.note",
      repoId: "repo_readonly",
      checkoutId: "checkout_readonly",
      requestId: "req-ws-1"
    )
    XCTAssertEqual(workspaceArgs["scope"] as? String, "workspace")
    XCTAssertNil(workspaceArgs["repoId"])
    XCTAssertNil(workspaceArgs["checkoutId"])

    let projectArgs = RecordKnowledgeSheet.requestArgs(
      scope: "project",
      summary: "Project rule",
      concept: "project.note",
      repoId: "repo_full",
      checkoutId: "checkout_full",
      requestId: "req-proj-1"
    )
    XCTAssertEqual(projectArgs["scope"] as? String, "project")
    XCTAssertEqual(projectArgs["repoId"] as? String, "repo_full")
    XCTAssertEqual(projectArgs["checkoutId"] as? String, "checkout_full")
  }

  @MainActor
  func testMarkKnowledgeStaleOmitsRepoBindingForWorkspaceScope() async {
    let store = KnowledgeWorkspaceStore()
    let workspaceItem = Self.makeKnowledgeItem(
      scopeKind: "workspace", scopeId: "workspace-personal", id: "mem-ws-1"
    )
    let projectItem = Self.makeKnowledgeItem(
      scopeKind: "project", scopeId: "proj-1", id: "mem-proj-1"
    )

    var capturedWorkspaceArgs: [String: Any]?
    var refreshCount = 0
    let wsOutcome = await store.markKnowledgeStale(
      workspaceItem,
      repoId: "repo_readonly",
      checkoutId: "checkout_readonly",
      bridgeRequest: { op, args in
        XCTAssertEqual(op, "record_knowledge_feedback")
        capturedWorkspaceArgs = args
        return ["recorded": true]
      },
      refresh: { refreshCount += 1 }
    )
    XCTAssertTrue(wsOutcome.ok)
    XCTAssertEqual(refreshCount, 1)
    XCTAssertNil(capturedWorkspaceArgs?["repoId"])
    XCTAssertNil(capturedWorkspaceArgs?["checkoutId"])

    var capturedProjectArgs: [String: Any]?
    let projOutcome = await store.markKnowledgeStale(
      projectItem,
      repoId: "repo_full",
      checkoutId: "checkout_full",
      bridgeRequest: { op, args in
        XCTAssertEqual(op, "record_knowledge_feedback")
        capturedProjectArgs = args
        return ["recorded": true]
      },
      refresh: { refreshCount += 1 }
    )
    XCTAssertTrue(projOutcome.ok)
    XCTAssertEqual(refreshCount, 2)
    XCTAssertEqual(capturedProjectArgs?["repoId"] as? String, "repo_full")
    XCTAssertEqual(capturedProjectArgs?["checkoutId"] as? String, "checkout_full")
  }

  @MainActor
  func testOverviewRequestFenceAndInvalidationRejectStaleScope() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    model.repoId = "repo_a"
    model.checkoutId = "checkout_a"
    model.knowledgeStore.currentProjectOnly = true
    let contextGen = model.projectContextGeneration
    model.knowledgeStore.overviewRequestGeneration = 4

    XCTAssertTrue(
      model.knowledgeOverviewRequestIsCurrent(
        4,
        repoId: "repo_a",
        checkoutId: "checkout_a",
        currentProjectOnly: true,
        contextGeneration: contextGen
      )
    )
    model.knowledgeStore.currentProjectOnly = false
    XCTAssertFalse(
      model.knowledgeOverviewRequestIsCurrent(
        4,
        repoId: "repo_a",
        checkoutId: "checkout_a",
        currentProjectOnly: true,
        contextGeneration: contextGen
      )
    )

    model.invalidateKnowledgeSearchRequests()
    XCTAssertEqual(model.knowledgeStore.overviewRequestGeneration, 5)
    XCTAssertNil(model.knowledgeStore.overview)
    XCTAssertNil(model.knowledgeStore.overviewScopeKey)
  }

  func testKnowledgeWorkspaceContractsForOffPageRefreshAndReloadGuard() throws {
    let testFile = URL(fileURLWithPath: #filePath)
    let sourceRoot = testFile
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent("Sources/ForgeNative")

    let nativeKnowledge = try String(
      contentsOf: sourceRoot.appendingPathComponent("NativeWorkspace+Knowledge.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(
      nativeKnowledge.contains("searchKnowledge(requireKnowledgePage: false)"),
      "markKnowledgeStale must refresh with requireKnowledgePage: false so off-page stale actions are not dropped."
    )

    let knowledgeView = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/KnowledgeWorkspaceView.swift"),
      encoding: .utf8
    )
    XCTAssertFalse(
      knowledgeView.contains("if !knowledgeStore.loading { await runKnowledgeSearch() }"),
      "KnowledgeWorkspaceView .task reload must not skip scope/filter reloads while loading is true."
    )
    XCTAssertTrue(
      knowledgeView.contains("knowledgeStore.invalidateOverviewRequests()"),
      "KnowledgeWorkspaceView must invalidate overview state on project/repo switch."
    )
  }
}
