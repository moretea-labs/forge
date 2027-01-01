import XCTest
@testable import ForgeNative

final class WorkflowMemoryReuseClosureTests: XCTestCase {
  private var suiteName: String!
  private var defaults: UserDefaults!

  override func setUp() {
    super.setUp()
    suiteName = "forge.test.workflowPresets.\(UUID().uuidString)"
    defaults = UserDefaults(suiteName: suiteName)!
  }

  override func tearDown() {
    defaults.removePersistentDomain(forName: suiteName)
    defaults = nil
    suiteName = nil
    super.tearDown()
  }

  func testExecutionOutcomeParsesNestedRunIdAndStatus() {
    let raw: [String: Any] = [
      "run": [
        "runId": "run-wf-20261228-abc",
        "status": "running",
      ]
    ]
    let outcome = WorkflowExecutionOutcome.parse(from: raw)
    XCTAssertTrue(outcome.ok)
    XCTAssertEqual(outcome.runId, "run-wf-20261228-abc")
    XCTAssertEqual(outcome.status, "running")
    XCTAssertTrue(outcome.summary.contains("run-wf-20261228-abc"))
  }

  func testExecutionOutcomeHandlesMissingOrBlankRunId() {
    let raw: [String: Any] = ["status": "completed", "runId": "   "]
    let outcome = WorkflowExecutionOutcome.parse(from: raw)
    XCTAssertTrue(outcome.ok)
    XCTAssertNil(outcome.runId)
    XCTAssertEqual(outcome.status, "completed")
    XCTAssertFalse(outcome.requiresReconciliation)
  }

  func testExecutionOutcomeMarksFailedAndCancelledStatusesNotOk() {
    for status in ["failed", "error", "cancelled", "timed_out", "rejected", "blocked"] {
      let outcome = WorkflowExecutionOutcome.parse(from: [
        "run": ["runId": "run-fail-1", "status": status]
      ])
      XCTAssertFalse(outcome.ok, "Expected ok=false for status \(status)")
      XCTAssertFalse(outcome.requiresReconciliation)
      XCTAssertEqual(outcome.runId, "run-fail-1")
      XCTAssertEqual(outcome.status, status)
    }

    let explicitFail = WorkflowExecutionOutcome.parse(from: [
      "ok": false,
      "runId": "run-explicit-fail",
      "status": "completed",
    ])
    XCTAssertFalse(explicitFail.ok)
    XCTAssertFalse(explicitFail.requiresReconciliation)
  }

  func testExecutionOutcomeExtractsExternalReceiptIdAndValidHTTPUrl() {
    let raw: [String: Any] = [
      "run": [
        "runId": "run-x-post-42",
        "status": "completed",
        "receipt": [
          "postId": "1998877665544",
          "postUrl": "https://x.com/moretealab/status/1998877665544",
        ],
      ]
    ]
    let outcome = WorkflowExecutionOutcome.parse(from: raw)
    XCTAssertTrue(outcome.ok)
    XCTAssertEqual(outcome.externalId, "1998877665544")
    XCTAssertEqual(outcome.externalUrl, "https://x.com/moretealab/status/1998877665544")

    let invalidUrl = WorkflowExecutionOutcome.parse(from: [
      "status": "completed",
      "externalUrl": "javascript:alert(1)",
      "externalId": "   ",
    ])
    XCTAssertNil(invalidUrl.externalUrl)
    XCTAssertNil(invalidUrl.externalId)
  }

  func testRunReceiptStorePersistsAndClearsPendingReconcileSafely() {
    let wf = "x.publish.post"
    let otherWf = "appstore.observe"
    let t1 = Date(timeIntervalSince1970: 1_735_600_000)

    let uncertain = WorkflowExecutionOutcome(
      ok: false,
      summary: "Run run-x-99 · Needs reconciliation",
      runId: "run-x-99",
      status: "reconcile_required",
      requiresReconciliation: true
    )
    let saved = WorkflowRunReceiptStore.record(
      workflowId: wf,
      outcome: uncertain,
      inputsSummary: "account=moretealab",
      defaults: defaults,
      now: t1
    )
    XCTAssertNotNil(saved)
    XCTAssertEqual(WorkflowRunReceiptStore.loadPendingReconcile(workflowId: wf, defaults: defaults)?.runId, "run-x-99")
    XCTAssertEqual(WorkflowRunReceiptStore.loadPendingReconcileWorkflowIds(defaults: defaults), Set([wf]))

    // A different run completing must NOT silently clear the unresolved reconcile lock
    let unrelated = WorkflowExecutionOutcome(
      ok: true,
      summary: "Run run-x-100 · completed",
      runId: "run-x-100",
      status: "completed"
    )
    WorkflowRunReceiptStore.record(
      workflowId: wf,
      outcome: unrelated,
      inputsSummary: nil,
      defaults: defaults,
      now: t1.addingTimeInterval(30)
    )
    XCTAssertEqual(WorkflowRunReceiptStore.loadLatest(workflowId: wf, defaults: defaults)?.runId, "run-x-100")
    XCTAssertEqual(WorkflowRunReceiptStore.loadPendingReconcile(workflowId: wf, defaults: defaults)?.runId, "run-x-99")

    // Verified terminal outcome for the SAME runId clears the lock automatically
    let resolvedSameRun = WorkflowExecutionOutcome(
      ok: true,
      summary: "Run run-x-99 · completed",
      runId: "run-x-99",
      status: "completed",
      externalId: "post-99",
      externalUrl: "https://x.com/moretealab/status/99"
    )
    WorkflowRunReceiptStore.record(
      workflowId: wf,
      outcome: resolvedSameRun,
      inputsSummary: nil,
      defaults: defaults,
      now: t1.addingTimeInterval(60)
    )
    XCTAssertNil(WorkflowRunReceiptStore.loadPendingReconcile(workflowId: wf, defaults: defaults))
    XCTAssertTrue(WorkflowRunReceiptStore.loadPendingReconcileWorkflowIds(defaults: defaults).isEmpty)

    // Corrupt JSON returns nil/empty safely
    defaults.set(
      Data("bad-json".utf8),
      forKey: WorkflowRunReceiptStore.storageKey(
        prefix: WorkflowRunReceiptStore.latestKeyPrefix, workflowId: otherWf)
    )
    defaults.set(
      Data("bad-json".utf8),
      forKey: WorkflowRunReceiptStore.storageKey(
        prefix: WorkflowRunReceiptStore.pendingReconcileKeyPrefix, workflowId: otherWf)
    )
    XCTAssertNil(WorkflowRunReceiptStore.loadLatest(workflowId: otherWf, defaults: defaults))
    XCTAssertNil(WorkflowRunReceiptStore.loadPendingReconcile(workflowId: otherWf, defaults: defaults))

    let reconcilePrompt = WorkflowExecutionOutcome.reconcileBotPrompt(
      workflowId: wf,
      title: "Publish X Post",
      runId: "run-x-99",
      status: "reconcile_required",
      inputsSummary: "account=moretealab"
    )
    XCTAssertTrue(reconcilePrompt.contains("x.publish.post"))
    XCTAssertTrue(reconcilePrompt.contains("run-x-99"))
    XCTAssertTrue(reconcilePrompt.contains("account=moretealab"))

    let diagnosePrompt = WorkflowExecutionOutcome.diagnoseBotPrompt(
      workflowId: wf,
      title: "Publish X Post",
      runId: "run-x-77",
      status: "failed",
      summary: "network timeout",
      inputsSummary: "account=moretealab"
    )
    XCTAssertTrue(diagnosePrompt.contains("run-x-77"))
    XCTAssertTrue(diagnosePrompt.contains("network timeout"))
  }

  func testExecutionOutcomeFlagsReconcileRequiredAndOutcomeUnknown() {
    let reconcileByStatus = WorkflowExecutionOutcome.parse(from: [
      "run": ["runId": "run-x-post-1", "status": "reconcile_required"]
    ])
    XCTAssertFalse(reconcileByStatus.ok)
    XCTAssertTrue(reconcileByStatus.requiresReconciliation)
    XCTAssertEqual(reconcileByStatus.runId, "run-x-post-1")
    XCTAssertTrue(reconcileByStatus.summary.contains("run-x-post-1"))

    let reconcileByFlag = WorkflowExecutionOutcome.parse(from: [
      "run": ["runId": "run-x-reply-2", "status": "running", "outcomeUnknown": true]
    ])
    XCTAssertFalse(reconcileByFlag.ok)
    XCTAssertTrue(reconcileByFlag.requiresReconciliation)
    XCTAssertEqual(reconcileByFlag.runId, "run-x-reply-2")
  }

  func testInputPresetStorePersistsLastUsedAndNamedPresetsPerWorkflow() {
    let wfA = "release.verify"
    let wfB = "daily.digest"

    let valuesA: [String: WorkflowConfigValue] = [
      "branch": .string("main"),
      "dryRun": .bool(true),
      "retries": .number(3),
      "extra": .json("{\"strict\":true}"),
    ]

    XCTAssertTrue(
      WorkflowInputPresetStore.saveLastUsed(workflowId: wfA, values: valuesA, defaults: defaults)
    )
    XCTAssertEqual(
      WorkflowInputPresetStore.loadLastUsed(workflowId: wfA, defaults: defaults),
      valuesA
    )
    XCTAssertTrue(
      WorkflowInputPresetStore.loadLastUsed(workflowId: wfB, defaults: defaults).isEmpty
    )

    let t1 = Date(timeIntervalSince1970: 1_700_000_000)
    let t2 = Date(timeIntervalSince1970: 1_700_000_100)
    _ = WorkflowInputPresetStore.savePreset(
      workflowId: wfA, name: "Production", values: valuesA, defaults: defaults, now: t1
    )
    let presets = WorkflowInputPresetStore.savePreset(
      workflowId: wfA, name: "Staging", values: ["branch": .string("staging")], defaults: defaults,
      now: t2
    )
    XCTAssertEqual(presets.map(\.name), ["Staging", "Production"])

    // Updating an existing preset by case-insensitive name replaces in place
    let updated = WorkflowInputPresetStore.savePreset(
      workflowId: wfA,
      name: "production",
      values: ["branch": .string("release/1.0")],
      defaults: defaults,
      now: t2.addingTimeInterval(50)
    )
    XCTAssertEqual(updated.count, 2)
    XCTAssertEqual(updated.first?.name, "production")
    XCTAssertEqual(updated.first?.values["branch"], .string("release/1.0"))

    // Deleting one preset leaves the other intact
    let afterDelete = WorkflowInputPresetStore.deletePreset(
      workflowId: wfA, presetId: updated[0].id, defaults: defaults
    )
    XCTAssertEqual(afterDelete.map(\.name), ["Staging"])
  }

  func testInputPresetStoreHandlesCorruptDataGracefully() {
    let wf = "corrupt.workflow"
    defaults.set(
      Data("not-json".utf8),
      forKey: WorkflowInputPresetStore.storageKey(
        prefix: "forge.workflow.inputs.lastUsed.v1.", workflowId: wf)
    )
    defaults.set(
      Data("not-json".utf8),
      forKey: WorkflowInputPresetStore.storageKey(
        prefix: "forge.workflow.inputs.presets.v1.", workflowId: wf)
    )
    XCTAssertTrue(WorkflowInputPresetStore.loadLastUsed(workflowId: wf, defaults: defaults).isEmpty)
    XCTAssertTrue(WorkflowInputPresetStore.loadPresets(workflowId: wf, defaults: defaults).isEmpty)
  }

  func testPromotionDraftFromKnowledgeMemoryPreservesOriginAndBuildsPrompt() {
    let memory = KnowledgeMemoryDetail(
      id: "mem-release-check-001",
      revision: 1,
      canonicalText: "# Release Pre-Flight Check\nRun swift test and verify install-preview.sh before tagging.",
      concepts: ["release-check", "swift-test", "verification"],
      facets: ["learning"],
      confidence: 0.95,
      scope: KnowledgeScopeDetail(kind: "project", id: "forge"),
      provenance: nil
    )
    var draft = WorkflowPromotionDraft.fromKnowledgeMemory(memory)
    XCTAssertEqual(draft.sourceKind, .knowledgeMemory)
    XCTAssertEqual(draft.originMemoryId, "mem-release-check-001")
    XCTAssertNil(draft.originRunId)
    XCTAssertEqual(draft.workflowId, "memory.release-check")
    XCTAssertEqual(draft.title, "Release Pre-Flight Check")

    draft.scheduleCadence = "daily 09:00"
    let prompt = draft.buildBotPromotionPrompt()
    XCTAssertTrue(prompt.contains("origin-memory:mem-release-check-001"))
    XCTAssertTrue(prompt.contains("daily 09:00"))
    XCTAssertTrue(prompt.contains("memory.release-check"))
  }

  func testPromotionDraftFromWorkflowMemoryPreservesRunAndMemoryLineage() {
    let record = RuntimeBotWorkflowMemoryRecord(
      memoryId: "wfmem-build-42",
      botId: "product-builder",
      repoId: "repo_forge",
      workflowId: "forge.desktop.verify",
      stage: "build",
      focusScopes: ["apps/desktop-native"],
      triggerKeywords: ["verify", "preview"],
      checkpointSummaries: ["Built and verified preview app"],
      lastRunId: "botrun-product-builder-999",
      lastRequirementId: "REQ-CLOSED-1",
      lastSummary: "Verified desktop-native build and preview install",
      allowedPaths: ["apps/desktop-native/Sources/ForgeNative/"],
      successCount: 4,
      firstSucceededAt: "2026-12-20T00:00:00Z",
      lastSucceededAt: "2026-12-28T00:00:00Z"
    )
    let action = RuntimeBotWorkflowReplayAction(
      capabilityId: "bot.control",
      action: "session_open",
      mode: .replay,
      label: "Replay",
      botId: "product-builder",
      repoId: "repo_forge",
      allowedPaths: ["apps/desktop-native/Sources/ForgeNative/"],
      newRun: true
    )
    let item = RuntimeBotWorkflowMemoryItem(
      memory: record,
      score: 0.92,
      matchReasons: ["stage"],
      replayAction: action,
      refineAction: action
    )
    let draft = WorkflowPromotionDraft.fromWorkflowMemory(item)
    XCTAssertEqual(draft.sourceKind, .workflowMemory)
    XCTAssertEqual(draft.workflowId, "forge.desktop.verify")
    XCTAssertEqual(draft.originMemoryId, "wfmem-build-42")
    XCTAssertEqual(draft.originRunId, "botrun-product-builder-999")
    XCTAssertEqual(draft.originBotId, "product-builder")
    let prompt = draft.buildBotPromotionPrompt()
    XCTAssertTrue(prompt.contains("origin-memory:wfmem-build-42"))
    XCTAssertTrue(prompt.contains("origin-run:botrun-product-builder-999"))
  }

  func testWorkflowCatalogItemsParsesOriginLineageFromMetadataAndTags() {
    let raw: [String: Any] = [
      "workflows": [
        [
          "status": "active",
          "descriptor": [
            "workflowId": "memory.release-check",
            "version": "1.0.0",
            "title": "Release Check",
            "origin": [
              "memoryId": "mem-100",
              "runId": "run-200",
            ],
          ],
        ],
        [
          "status": "active",
          "descriptor": [
            "workflowId": "memory.tag-lineage",
            "version": "1.0.0",
          ],
          "package": [
            "tags": ["automation", "origin-memory:mem-tag-1", "origin-run:run-tag-2"]
          ],
        ],
      ]
    ]
    let items = WorkflowGovernanceStore.workflowCatalogItems(raw)
    XCTAssertEqual(items.count, 2)
    XCTAssertEqual(items[0].originMemoryId, "mem-100")
    XCTAssertEqual(items[0].originRunId, "run-200")
    XCTAssertTrue(items[0].hasOriginLineage)
    XCTAssertEqual(items[1].originMemoryId, "mem-tag-1")
    XCTAssertEqual(items[1].originRunId, "run-tag-2")
    XCTAssertTrue(items[1].hasOriginLineage)
  }

  func testUnifiedHubArchitectureSharesSingleBotControlStore() throws {
    let sourceRoot = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent("Sources/ForgeNative")

    let memoriesSection = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/RuntimeWorkflowMemoriesSection.swift"),
      encoding: .utf8
    )
    XCTAssertFalse(
      memoriesSection.contains("@StateObject private var store = RuntimeBotControlStore()"),
      "RuntimeWorkflowMemoriesSection must observe the shared store rather than owning a private duplicate"
    )
    XCTAssertTrue(memoriesSection.contains("@ObservedObject var store: RuntimeBotControlStore"))

    let workflowsView = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/WorkflowsWorkspaceView.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(workflowsView.contains("model.runtimeBotControlStore"))
    XCTAssertTrue(workflowsView.contains("RuntimeWorkflowMemoriesSection("))
    XCTAssertTrue(workflowsView.contains("workflow.workspace.createFromMemory"))

    let settingsBot = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/SettingsBotSection.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(settingsBot.contains("store: model.runtimeBotControlStore"))
    XCTAssertTrue(settingsBot.contains("model.openLaunchedBotRun("))
    XCTAssertTrue(settingsBot.contains("model.openLaunchedBotRun("))
    XCTAssertTrue(workflowsView.contains("WorkflowMemoryPickerSheet("))
    XCTAssertFalse(
      workflowsView.contains("recalledWorkflowMemories.first"),
      "WorkflowsWorkspaceView must open WorkflowMemoryPickerSheet instead of blindly promoting .first"
    )
    let knowledgeDetail = try String(
      contentsOf: sourceRoot.appendingPathComponent("UI/KnowledgeWorkspaceDetailPane.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(knowledgeDetail.contains("WorkflowMemoryPromotionLookup.promotedWorkflowsByMemoryId"))
  }

  private func makeWorkflowMemory(
    id: String,
    botId: String = "product-builder",
    workflowId: String? = nil,
    summary: String? = nil,
    allowedPaths: [String] = [],
    score: Double? = nil,
    matchReasons: [String] = []
  ) -> RuntimeBotWorkflowMemoryItem {
    let record = RuntimeBotWorkflowMemoryRecord(
      memoryId: id,
      botId: botId,
      repoId: "repo_test",
      workflowId: workflowId,
      stage: "build",
      focusScopes: [],
      triggerKeywords: [],
      checkpointSummaries: [],
      lastRunId: "run-\(id)",
      lastRequirementId: nil,
      lastSummary: summary,
      allowedPaths: allowedPaths,
      successCount: 2,
      firstSucceededAt: "2026-12-20T00:00:00Z",
      lastSucceededAt: "2026-12-29T00:00:00Z"
    )
    let action = RuntimeBotWorkflowReplayAction(
      capabilityId: "bot.control",
      action: "session_open",
      mode: .replay,
      label: "Replay",
      botId: botId,
      repoId: "repo_test",
      allowedPaths: allowedPaths,
      newRun: true
    )
    return RuntimeBotWorkflowMemoryItem(
      memory: record,
      score: score,
      matchReasons: matchReasons,
      replayAction: action,
      refineAction: action
    )
  }

  func testPromotionLookupDeduplicatesSortsUnpromotedFirstAndFilters() {
    let rawCatalog: [String: Any] = [
      "workflows": [
        [
          "status": "active",
          "descriptor": [
            "workflowId": "wf.promoted-a",
            "version": "1.0.0",
            "title": "Promoted Alpha",
            "origin": ["memoryId": "  MEM-PROMOTED-1  "],
          ],
        ],
        [
          "status": "active",
          "descriptor": [
            "workflowId": "wf.promoted-a",
            "version": "1.0.0",
            "title": "Promoted Alpha Duplicate",
            "origin": ["memoryId": "mem-promoted-1"],
          ],
        ],
      ]
    ]
    let catalog = WorkflowGovernanceStore.workflowCatalogItems(rawCatalog)

    let promotedRecalled = makeWorkflowMemory(
      id: "mem-promoted-1",
      workflowId: "promoted.alpha",
      summary: "Already promoted memory",
      score: 0.99
    )
    let unpromotedLow = makeWorkflowMemory(
      id: "mem-new-low",
      workflowId: "ui.audit",
      summary: "Audit header chrome",
      allowedPaths: ["apps/desktop-native/UI/"],
      score: 0.65,
      matchReasons: ["header"]
    )
    let unpromotedHigh = makeWorkflowMemory(
      id: "mem-new-high",
      workflowId: "release.preflight",
      summary: "Run full swift test",
      score: 0.92
    )
    let unpromotedOther = makeWorkflowMemory(
      id: "mem-other",
      botId: "qa-hardener",
      workflowId: "qa.sweep",
      summary: "Defensive hardening"
    )

    let candidates = WorkflowMemoryPromotionLookup.deduplicatedCandidates(
      recalled: [promotedRecalled, unpromotedLow, unpromotedHigh],
      all: [unpromotedHigh, unpromotedOther, promotedRecalled],
      catalog: catalog
    )

    XCTAssertEqual(
      candidates.map(\.id),
      ["mem-new-high", "mem-new-low", "mem-other", "mem-promoted-1"],
      "Unpromoted recalled (by score) must precede unpromoted other, then promoted memories"
    )
    XCTAssertTrue(candidates.last?.isPromoted == true)
    XCTAssertEqual(candidates.last?.promotedWorkflows.count, 1)

    // Filter matches promoted workflow title, path, and matchReasons
    XCTAssertEqual(
      WorkflowMemoryPromotionLookup.filterCandidates(candidates, query: "Promoted Alpha").map(\.id),
      ["mem-promoted-1"]
    )
    XCTAssertEqual(
      WorkflowMemoryPromotionLookup.filterCandidates(candidates, query: "desktop-native/UI").map(\.id),
      ["mem-new-low"]
    )
    XCTAssertEqual(
      WorkflowMemoryPromotionLookup.filterCandidates(candidates, query: "header").map(\.id),
      ["mem-new-low"]
    )
    XCTAssertEqual(
      WorkflowMemoryPromotionLookup.filterCandidates(candidates, query: "   ").count,
      4
    )
  }

  func testPromotionDraftBuildInstallBundleProducesValidSchemaAndLineage() {
    let draft = WorkflowPromotionDraft(
      id: "promote-test-1",
      sourceKind: .workflowMemory,
      workflowId: "memory.release-verify",
      title: "Release Pre-Flight",
      description: "Verify tests and preview install at /apps/desktop-native.",
      scheduleCadence: "daily 09:00",
      parameterSummary: "targetBranch, dryRun; extra_flag",
      originMemoryId: "mem:release/001",
      originRunId: "botrun-product-builder-abc123",
      originBotId: "product-builder",
      concepts: ["release"],
      allowedPaths: ["apps/desktop-native"]
    )

    let bundle = draft.buildInstallBundle(version: "1.0.0")
    XCTAssertEqual(bundle["schemaVersion"] as? Int, 1)

    let manifest = bundle["manifest"] as? [String: Any]
    let asset = bundle["asset"] as? [String: Any]
    XCTAssertNotNil(manifest)
    XCTAssertNotNil(asset)

    XCTAssertEqual(manifest?["workflowId"] as? String, "memory.release-verify")
    XCTAssertEqual(manifest?["workflowVersion"] as? String, "1.0.0")
    XCTAssertEqual(manifest?["engine"] as? String, "sequence_v1")
    XCTAssertEqual(manifest?["contentDigest"] as? String, asset?["contentDigest"] as? String)
    XCTAssertTrue((manifest?["contentDigest"] as? String ?? "").hasPrefix("sha256:"))
    XCTAssertTrue((manifest?["inputContractDigest"] as? String ?? "").hasPrefix("sha256:"))
    XCTAssertTrue((manifest?["packageDigest"] as? String ?? "").hasPrefix("sha256:"))

    let tags = manifest?["tags"] as? [String] ?? []
    XCTAssertTrue(tags.contains("promoted-from-memory"))
    XCTAssertTrue(tags.contains("origin-memory.mem-release-001"))
    XCTAssertTrue(tags.contains("origin-run.botrun-product-builder-abc123"))
    XCTAssertTrue(tags.allSatisfy { !$0.contains(":") && $0.count <= 64 })

    let resources = asset?["resources"] as? [String: String] ?? [:]
    XCTAssertEqual(resources["origin.memoryId"], "mem:release/001")
    XCTAssertEqual(resources["origin.runId"], "botrun-product-builder-abc123")
    XCTAssertEqual(resources["origin.botId"], "product-builder")

    let inputContract = asset?["inputContract"] as? [String: [String: Any]] ?? [:]
    XCTAssertEqual(Set(inputContract.keys), Set(["targetbranch", "dryrun", "extra_flag"]))

    let canon = WorkflowPromotionDraft.canonicalJSONString(["b": true, "a": "x/y", "c": 1])
    XCTAssertEqual(canon, #"{"a":"x/y","b":true,"c":1}"#)
  }

  func testPromotionDraftResolvedScheduleSpec() {
    func spec(for cadence: String) -> WorkflowPromotionDraft.ScheduleSpec? {
      WorkflowPromotionDraft(
        id: "p",
        sourceKind: .knowledgeMemory,
        workflowId: "memory.test",
        title: "Test",
        description: "Desc",
        scheduleCadence: cadence,
        parameterSummary: "",
        originMemoryId: nil,
        originRunId: nil,
        originBotId: nil,
        concepts: [],
        allowedPaths: []
      ).resolvedScheduleSpec()
    }
    XCTAssertNil(spec(for: ""))
    XCTAssertEqual(spec(for: "hourly"), .init(triggerType: "interval", everyMinutes: 60, cronExpression: nil))
    XCTAssertEqual(spec(for: "daily 09:00"), .init(triggerType: "cron", everyMinutes: nil, cronExpression: "0 9 * * *"))
    XCTAssertEqual(spec(for: "weekly mon 09:00"), .init(triggerType: "cron", everyMinutes: nil, cronExpression: "0 9 * * 1"))
  }

  func testFollowUpHandoffLinksPublishPostToObserveMetricsWith12hWindow() {
    let suiteName = "forge.test.handoff.\(UUID().uuidString)"
    let defaults = UserDefaults(suiteName: suiteName)!
    defer { defaults.removePersistentDomain(forName: suiteName) }

    let publishedAt = Date(timeIntervalSince1970: 1_800_000_000)
    let rawInputs: [String: Any] = [
      "account": "@moretealab",
      "session_id": "sess-x-1",
      "text": "Launch post with, commas, and copy that must not be stored in handoffInputs",
    ]
    let sanitized = WorkflowFollowUpHandoff.extractHandoffInputs(from: rawInputs)
    XCTAssertEqual(sanitized?["account"], "@moretealab")
    XCTAssertEqual(sanitized?["session_id"], "sess-x-1")
    XCTAssertNil(sanitized?["text"], "Free-text post copy must never be persisted in handoffInputs")

    let outcome = WorkflowExecutionOutcome(
      ok: true,
      summary: "Published",
      runId: "run-pub-1",
      status: "completed",
      externalId: "1234567890",
      externalUrl: "https://x.com/moretealab/status/1234567890"
    )
    WorkflowRunReceiptStore.record(
      workflowId: "x.publish-post",
      outcome: outcome,
      inputsSummary: "account=@moretealab",
      handoffInputs: sanitized,
      defaults: defaults,
      now: publishedAt
    )

    let resolved = WorkflowFollowUpHandoff.resolve(
      forTargetWorkflowId: "x.observe-post-metrics",
      defaults: defaults
    )
    XCTAssertNotNil(resolved)
    XCTAssertEqual(resolved?.sourceWorkflowId, "x.publish-post")
    XCTAssertEqual(resolved?.targetWorkflowId, "x.observe-post-metrics")
    XCTAssertEqual(resolved?.postId, "1234567890")
    XCTAssertEqual(resolved?.postUrl, "https://x.com/moretealab/status/1234567890")
    XCTAssertEqual(resolved?.prefillValues["account"]?.stringValue, "@moretealab")
    XCTAssertEqual(resolved?.prefillValues["session_id"]?.stringValue, "sess-x-1")
    XCTAssertEqual(
      resolved?.prefillValues["post_url"]?.stringValue,
      "https://x.com/moretealab/status/1234567890"
    )

    let twoHoursLater = publishedAt.addingTimeInterval(2 * 3600)
    XCTAssertFalse(resolved!.isDue(now: twoHoursLater))
    XCTAssertEqual(resolved!.remainingDurationLabel(now: twoHoursLater), "10h")

    let thirteenHoursLater = publishedAt.addingTimeInterval(13 * 3600)
    XCTAssertTrue(resolved!.isDue(now: thirteenHoursLater))
  }

  func testFollowUpHandoffBlocksUnconfirmedOrFailedReceipts() {
    let reconcileReceipt = WorkflowRunReceipt(
      workflowId: "x.publish-post",
      runId: "run-uncertain",
      status: "reconcile_required",
      summary: "Uncertain submit",
      ok: false,
      requiresReconciliation: true,
      inputsSummary: nil,
      externalId: "999",
      externalUrl: "https://x.com/moretealab/status/999",
      handoffInputs: ["account": "@moretealab"],
      recordedAt: Date()
    )
    XCTAssertNil(WorkflowFollowUpHandoff.from(receipt: reconcileReceipt))

    let failedReceipt = WorkflowRunReceipt(
      workflowId: "x.publish-post",
      runId: "run-failed",
      status: "failed",
      summary: "Failed",
      ok: false,
      requiresReconciliation: false,
      inputsSummary: nil,
      externalId: nil,
      externalUrl: "https://x.com/moretealab/status/999",
      handoffInputs: ["account": "@moretealab"],
      recordedAt: Date()
    )
    XCTAssertNil(WorkflowFollowUpHandoff.from(receipt: failedReceipt))
  }

  func testFollowUpHandoffPrefillsReplyCommentAndDecodesLegacyReceipt() throws {
    let legacyJSON = #"{"workflowId":"x.observe-post-metrics","runId":"run-obs-1","status":"completed","summary":"Observed","ok":true,"requiresReconciliation":false,"inputsSummary":null,"externalId":"555","externalUrl":"https://x.com/moretealab/status/555","recordedAt":0}"#.data(using: .utf8)!
    let decoded = try JSONDecoder().decode(WorkflowRunReceipt.self, from: legacyJSON)
    XCTAssertNil(decoded.handoffInputs)
    let handoff = WorkflowFollowUpHandoff.from(receipt: decoded)
    XCTAssertEqual(handoff?.targetWorkflowId, "x.reply-to-comment")
    XCTAssertNil(handoff?.dueAt)
    XCTAssertEqual(handoff?.prefillValues["post_url"]?.stringValue, "https://x.com/moretealab/status/555")
  }

  func testExecutionOutcomeParsesCanonicalWorkflowControlPayloadsAndReconcileSettlement() {
    let publishPayload: [String: Any] = [
      "workflow": [
        "workflowId": "x.publish-post",
        "status": "succeeded",
        "binding": [
          "scopeId": "repository:repo_1:checkout:c1:workflow:x.publish-post",
          "runId": "wf-run-canonical-001",
        ],
        "publicationReceipt": [
          "receiptId": "rcpt-1",
          "postId": "1999111222333",
          "postUrl": "https://x.com/moretealab/status/1999111222333",
          "account": "moretealab",
        ],
      ]
    ]
    let published = WorkflowExecutionOutcome.parse(from: publishPayload)
    XCTAssertTrue(published.ok)
    XCTAssertFalse(published.requiresReconciliation)
    XCTAssertEqual(published.runId, "wf-run-canonical-001")
    XCTAssertEqual(published.status, "succeeded")
    XCTAssertEqual(published.externalId, "1999111222333")
    XCTAssertEqual(published.externalUrl, "https://x.com/moretealab/status/1999111222333")

    let uncertainPayload: [String: Any] = [
      "workflow": [
        "workflowId": "x.publish-post",
        "status": "reconcile_required",
        "reconcileStepId": "publish_post",
        "binding": ["runId": "wf-run-canonical-002"],
      ]
    ]
    let uncertain = WorkflowExecutionOutcome.parse(from: uncertainPayload)
    XCTAssertFalse(uncertain.ok)
    XCTAssertTrue(uncertain.requiresReconciliation)
    XCTAssertEqual(uncertain.runId, "wf-run-canonical-002")
    XCTAssertEqual(uncertain.status, "reconcile_required")

    let t0 = Date(timeIntervalSince1970: 1_735_600_000)
    WorkflowRunReceiptStore.record(
      workflowId: "x.publish-post",
      outcome: uncertain,
      inputsSummary: "account=moretealab",
      handoffInputs: ["account": "moretealab"],
      defaults: defaults,
      now: t0
    )
    XCTAssertNotNil(WorkflowRunReceiptStore.loadPendingReconcile(workflowId: "x.publish-post", defaults: defaults))

    // A different run ID must not clear an unresolved reconcile lock.
    WorkflowRunReceiptStore.record(
      workflowId: "x.publish-post",
      outcome: published,
      inputsSummary: "account=moretealab",
      handoffInputs: ["account": "moretealab"],
      defaults: defaults,
      now: t0.addingTimeInterval(15)
    )
    XCTAssertEqual(
      WorkflowRunReceiptStore.loadPendingReconcile(workflowId: "x.publish-post", defaults: defaults)?.runId,
      "wf-run-canonical-002"
    )

    // Settling the exact matching run ID clears the pending reconcile lock.
    let settledSameRunPayload: [String: Any] = [
      "workflow": [
        "workflowId": "x.publish-post",
        "status": "succeeded",
        "binding": [
          "scopeId": "repository:repo_1:checkout:c1:workflow:x.publish-post",
          "runId": "wf-run-canonical-002",
        ],
        "publicationReceipt": [
          "receiptId": "rcpt-2",
          "postId": "1999111222333",
          "postUrl": "https://x.com/moretealab/status/1999111222333",
          "account": "moretealab",
        ],
      ]
    ]
    let settledOutcome = WorkflowExecutionOutcome.parse(from: settledSameRunPayload)
    let settled = WorkflowRunReceiptStore.record(
      workflowId: "x.publish-post",
      outcome: settledOutcome,
      inputsSummary: "account=moretealab",
      handoffInputs: ["account": "moretealab"],
      defaults: defaults,
      now: t0.addingTimeInterval(30)
    )
    XCTAssertNil(WorkflowRunReceiptStore.loadPendingReconcile(workflowId: "x.publish-post", defaults: defaults))
    let handoff = settled.flatMap { WorkflowFollowUpHandoff.from(receipt: $0) }
    XCTAssertEqual(handoff?.targetWorkflowId, "x.observe-post-metrics")
    XCTAssertEqual(handoff?.prefillValues["post_url"]?.stringValue, "https://x.com/moretealab/status/1999111222333")
    XCTAssertEqual(handoff?.prefillValues["account"]?.stringValue, "moretealab")
  }

  func testReconcilePreservesExistingExternalReceiptAndResolvesCatalogFollowUpBadges() {
    let t0 = Date(timeIntervalSince1970: 1_735_600_000)
    let pending = WorkflowRunReceiptStore.record(
      workflowId: "x.publish-post",
      outcome: WorkflowExecutionOutcome(
        ok: false,
        summary: "Outcome unknown after remote write",
        runId: "wf-run-preserve-001",
        status: "reconcile_required",
        requiresReconciliation: true,
        externalId: "1888000999111",
        externalUrl: "https://x.com/moretealab/status/1888000999111"
      ),
      inputsSummary: "account=moretealab",
      handoffInputs: ["account": "moretealab", "session_id": "sess-9"],
      defaults: defaults,
      now: t0
    )
    XCTAssertNotNil(pending)

    // Reconcile settlement response omits externalId/externalUrl/inputsSummary.
    let reconciled = WorkflowRunReceiptStore.recordReconciled(
      workflowId: "x.publish-post",
      outcome: WorkflowExecutionOutcome(
        ok: true,
        summary: "Settled succeeded",
        runId: "wf-run-preserve-001",
        status: "succeeded",
        requiresReconciliation: false
      ),
      existing: pending,
      defaults: defaults,
      now: t0.addingTimeInterval(60)
    )
    XCTAssertNil(WorkflowRunReceiptStore.loadPendingReconcile(workflowId: "x.publish-post", defaults: defaults))
    XCTAssertEqual(reconciled?.externalId, "1888000999111")
    XCTAssertEqual(reconciled?.externalUrl, "https://x.com/moretealab/status/1888000999111")
    XCTAssertEqual(reconciled?.inputsSummary, "account=moretealab")
    XCTAssertEqual(reconciled?.handoffInputs?["account"], "moretealab")
    XCTAssertEqual(reconciled?.handoffInputs?["session_id"], "sess-9")

    // Countdown state before 12h elapses.
    let countdownStates = WorkflowFollowUpHandoff.resolveCatalogStates(
      for: ["x.publish-post", "x.observe-post-metrics", "x.reply-to-comment"],
      defaults: defaults,
      now: t0.addingTimeInterval(3600)
    )
    XCTAssertNil(countdownStates["x.publish-post"])
    XCTAssertEqual(countdownStates["x.observe-post-metrics"]?.isCountdown, true)
    XCTAssertEqual(countdownStates["x.observe-post-metrics"]?.isDue, false)
    XCTAssertEqual(countdownStates["x.reply-to-comment"]?.isCountdown, false)
    XCTAssertEqual(countdownStates["x.reply-to-comment"]?.isDue, false)

    // Due state once 12h has elapsed.
    let dueStates = WorkflowFollowUpHandoff.resolveCatalogStates(
      for: ["x.observe-post-metrics"],
      defaults: defaults,
      now: t0.addingTimeInterval(12 * 3600 + 120)
    )
    XCTAssertEqual(dueStates["x.observe-post-metrics"]?.isDue, true)
    XCTAssertEqual(dueStates["x.observe-post-metrics"]?.isCountdown, false)
  }

  func testAllWorkflowRunSheetCallSitesUseSharedWorkspaceWiring() throws {
    let sourceRoot = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .appendingPathComponent("Sources/ForgeNative/UI")

    for filename in ["WorkflowsWorkspaceView.swift", "KnowledgeWorkspaceView.swift"] {
      let src = try String(
        contentsOf: sourceRoot.appendingPathComponent(filename),
        encoding: .utf8
      )
      XCTAssertTrue(
        src.contains("WorkflowRunSheet.forWorkspace("),
        "\(filename) must use shared WorkflowRunSheet.forWorkspace wiring so reconcile and follow-up handoff stay in parity"
      )
      XCTAssertFalse(
        src.contains("WorkflowRunSheet("),
        "\(filename) must not bypass WorkflowRunSheet.forWorkspace("
      )
    }

    let workflowsView = try String(
      contentsOf: sourceRoot.appendingPathComponent("WorkflowsWorkspaceView.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(workflowsView.contains("openWorkflowRun(wf)"))
    XCTAssertTrue(workflowsView.contains("NSApplication.didBecomeActiveNotification"))
  }

  func testReconcileMergesHandoffInputsAndFollowUpBadgeClearsAfterDownstreamCompletion() {
    let t0 = Date(timeIntervalSince1970: 1_735_700_000)
    let pending = WorkflowRunReceiptStore.record(
      workflowId: "x.publish-post",
      outcome: WorkflowExecutionOutcome(
        ok: false,
        summary: "Pending reconciliation",
        runId: "wf-run-merge-001",
        status: "reconcile_required",
        requiresReconciliation: true,
        externalId: "1999111222333",
        externalUrl: "https://x.com/moretealab/status/1999111222333"
      ),
      inputsSummary: "account=moretealab",
      handoffInputs: ["account": "moretealab", "session_id": "sess-42"],
      defaults: defaults,
      now: t0
    )

    // Partial incoming handoffInputs must merge without dropping account/session_id.
    let settled = WorkflowRunReceiptStore.recordReconciled(
      workflowId: "x.publish-post",
      outcome: WorkflowExecutionOutcome(
        ok: true,
        summary: "Settled",
        runId: "wf-run-merge-001",
        status: "succeeded",
        requiresReconciliation: false
      ),
      existing: pending,
      handoffInputs: ["post_url": "https://x.com/moretealab/status/1999111222333/"],
      defaults: defaults,
      now: t0.addingTimeInterval(30)
    )
    XCTAssertEqual(settled?.handoffInputs?["account"], "moretealab")
    XCTAssertEqual(settled?.handoffInputs?["session_id"], "sess-42")
    XCTAssertEqual(settled?.handoffInputs?["post_url"], "https://x.com/moretealab/status/1999111222333/")

    // Observe-metrics badge is active before downstream completion.
    XCTAssertNotNil(
      WorkflowFollowUpHandoff.resolve(forTargetWorkflowId: "x.observe-post-metrics", defaults: defaults)
    )

    // Once observe-metrics succeeds for the same post (trailing slash / query stripped),
    // the observe-metrics badge clears automatically while reply-to-comment remains ready.
    WorkflowRunReceiptStore.record(
      workflowId: "x.observe-post-metrics",
      outcome: WorkflowExecutionOutcome(
        ok: true,
        summary: "Metrics fetched",
        runId: "wf-run-observe-001",
        status: "succeeded",
        requiresReconciliation: false
      ),
      inputsSummary: nil,
      handoffInputs: ["post_url": "https://x.com/moretealab/status/1999111222333?s=20"],
      defaults: defaults,
      now: t0.addingTimeInterval(12 * 3600 + 60)
    )
    XCTAssertNil(
      WorkflowFollowUpHandoff.resolve(forTargetWorkflowId: "x.observe-post-metrics", defaults: defaults)
    )
    XCTAssertNotNil(
      WorkflowFollowUpHandoff.resolve(forTargetWorkflowId: "x.reply-to-comment", defaults: defaults)
    )

    // Once reply-to-comment succeeds for the same post, its badge also clears.
    WorkflowRunReceiptStore.record(
      workflowId: "x.reply-to-comment",
      outcome: WorkflowExecutionOutcome(
        ok: true,
        summary: "Replied to top comment",
        runId: "wf-run-reply-001",
        status: "succeeded",
        requiresReconciliation: false
      ),
      inputsSummary: nil,
      handoffInputs: ["post_url": "https://X.COM/moretealab/status/1999111222333"],
      defaults: defaults,
      now: t0.addingTimeInterval(12 * 3600 + 180)
    )
    XCTAssertNil(
      WorkflowFollowUpHandoff.resolve(forTargetWorkflowId: "x.reply-to-comment", defaults: defaults)
    )

    // A newer publish-post for a different post re-arms both follow-up badges cleanly.
    WorkflowRunReceiptStore.record(
      workflowId: "x.publish-post",
      outcome: WorkflowExecutionOutcome(
        ok: true,
        summary: "Published TempoVela v1.5 launch",
        runId: "wf-run-merge-002",
        status: "succeeded",
        requiresReconciliation: false,
        externalId: "1999111222999",
        externalUrl: "https://x.com/moretealab/status/1999111222999"
      ),
      inputsSummary: nil,
      defaults: defaults,
      now: t0.addingTimeInterval(13 * 3600)
    )
    XCTAssertEqual(
      WorkflowFollowUpHandoff.resolve(forTargetWorkflowId: "x.observe-post-metrics", defaults: defaults)?.postId,
      "1999111222999"
    )
  }

  func testActiveFollowUpFromReceiptClearsAfterDownstreamAndRunSheetWiresLiveCountdown() throws {
    let t0 = Date(timeIntervalSince1970: 1_735_710_000)
    let published = try XCTUnwrap(WorkflowRunReceiptStore.record(
      workflowId: "x.publish-post",
      outcome: WorkflowExecutionOutcome(
        ok: true,
        summary: "Published launch thread",
        runId: "wf-run-active-from-001",
        status: "succeeded",
        requiresReconciliation: false,
        externalId: "2000111222333",
        externalUrl: "https://x.com/moretealab/status/2000111222333"
      ),
      inputsSummary: nil,
      defaults: defaults,
      now: t0
    ))
    XCTAssertNotNil(WorkflowFollowUpHandoff.activeFrom(receipt: published, defaults: defaults))

    WorkflowRunReceiptStore.record(
      workflowId: "x.observe-post-metrics",
      outcome: WorkflowExecutionOutcome(
        ok: true,
        summary: "Observed 12h metrics",
        runId: "wf-run-active-obs-001",
        status: "succeeded",
        requiresReconciliation: false
      ),
      inputsSummary: nil,
      handoffInputs: ["post_url": "https://x.com/moretealab/status/2000111222333"],
      defaults: defaults,
      now: t0.addingTimeInterval(12 * 3600 + 30)
    )
    XCTAssertNil(WorkflowFollowUpHandoff.activeFrom(receipt: published, defaults: defaults))

    let root = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
    let runSheet = try String(
      contentsOf: root.appendingPathComponent("Sources/ForgeNative/UI/WorkflowRunSheet.swift"),
      encoding: .utf8
    )
    let runSheetHelpers = try String(
      contentsOf: root.appendingPathComponent("Sources/ForgeNative/UI/WorkflowRunSheet+Helpers.swift"),
      encoding: .utf8
    )
    XCTAssertLessThanOrEqual(runSheet.components(separatedBy: .newlines).count, 650)
    XCTAssertTrue(runSheet.contains("activeFollowUpHandoff(for: receipt)"))
    XCTAssertTrue(runSheet.contains("countdownNow"))
    XCTAssertTrue(runSheet.contains("externalReceiptRow(externalId: banner.externalId, externalUrl: banner.externalUrl)"))
    XCTAssertTrue(runSheetHelpers.contains("WorkflowFollowUpHandoff.activeFrom(receipt: receipt)"))
    XCTAssertTrue(runSheet.contains("WorkflowExecutionOutcome.validatedHTTPURLString(receipt.externalUrl)"))
    XCTAssertTrue(runSheet.contains("isFollowUpTargetAvailable(handoff.targetWorkflowId)"))
    XCTAssertTrue(runSheet.contains("missingFollowUpTargetView(compact: false)"))
    XCTAssertTrue(runSheet.contains("missingFollowUpTargetView(compact: true)"))
    XCTAssertTrue(runSheetHelpers.contains("workflow.runSheet.followUpTargetMissingShort"))
    XCTAssertTrue(runSheetHelpers.contains("workflow.runSheet.installBuiltInWorkflows"))
    XCTAssertTrue(runSheetHelpers.contains("onSyncFirstPartyWorkflows: { await model.syncFirstPartyWorkflows().ok }"))
    XCTAssertFalse(runSheet.contains("let url = URL(string: extUrl)"))
  }

  func testSyncFirstPartyWorkflowsBridgeAllowlistAndResultParsing() {
    XCTAssertTrue(ForgeBridge.allowed.contains("sync_first_party_workflows"))

    let nested = WorkflowFirstPartySyncResult.parse(from: [
      "status": "ok",
      "data": [
        "installed": [
          ["workflowId": "agentmail.mail-watch-event"],
          ["workflowId": "appstore.observe-release"],
          ["workflowId": "x.observe-post-metrics"],
          ["workflowId": "x.publish-post"],
          ["workflowId": "x.reply-to-comment"],
        ]
      ],
    ])
    XCTAssertTrue(nested.ok)
    XCTAssertEqual(nested.installedCount, 5)
    XCTAssertEqual(nested.installedWorkflowIds.last, "x.reply-to-comment")
    XCTAssertNil(nested.errorMessage)

    let failed = WorkflowFirstPartySyncResult.parse(from: [
      "status": "error",
      "error": "WORKFLOW_SYNC_FAILED",
    ])
    XCTAssertFalse(failed.ok)
    XCTAssertEqual(failed.installedCount, 0)
    XCTAssertEqual(failed.errorMessage, "WORKFLOW_SYNC_FAILED")
  }

  func testFollowUpTargetAvailabilityGuardMatchesCatalogCaseInsensitively() {
    let wf = WorkflowCatalogItem(
      workflowId: "x.observe-post-metrics",
      version: "2",
      engine: "sequence_v1",
      title: "Observe Post Metrics",
      description: nil,
      scopeKind: "controller",
      scopeProjectId: nil,
      status: "active",
      packageStatus: nil,
      tags: [],
      publisherKind: nil,
      riskLevel: nil,
      requiresApproval: false,
      capabilityDependencies: [],
      childWorkflowDependencies: [],
      missingCapabilityBindings: [],
      missingChildWorkflows: [],
      revision: 1,
      inputContract: [],
      configSchema: [],
      configUiJSON: nil,
      bindingsContract: [],
      permissions: [],
      config: nil,
      graph: nil,
      originMemoryId: nil,
      originRunId: nil
    )
    let sheetWithTarget = WorkflowRunSheet(
      workflow: wf,
      onExecute: { _ in WorkflowExecutionOutcome(ok: true, summary: "ok") },
      onContinueInBot: { _ in },
      availableWorkflowIds: ["x.reply-to-comment"]
    )
    XCTAssertTrue(sheetWithTarget.isFollowUpTargetAvailable("X.Reply-To-Comment"))
    XCTAssertFalse(sheetWithTarget.isFollowUpTargetAvailable("x.missing-workflow"))

    let sheetUnscoped = WorkflowRunSheet(
      workflow: wf,
      onExecute: { _ in WorkflowExecutionOutcome(ok: true, summary: "ok") },
      onContinueInBot: { _ in }
    )
    XCTAssertTrue(sheetUnscoped.isFollowUpTargetAvailable("x.reply-to-comment"))
  }

  func testWorkflowPackageLifecycleBridgeAllowlistAndErrorLocalization() throws {
    XCTAssertTrue(ForgeBridge.allowed.contains("install_workflow_package"))
    XCTAssertTrue(ForgeBridge.allowed.contains("update_workflow_package"))
    XCTAssertTrue(ForgeBridge.allowed.contains("export_workflow_package"))
    XCTAssertTrue(ForgeBridge.allowed.contains("sync_first_party_workflows"))

    let activeEn = ForgeBridgeErrorLocalizer.presentableNotice(
      "WORKFLOW_PACKAGE_UNINSTALL_ACTIVE", language: .en)
    XCTAssertFalse(activeEn.message.contains("WORKFLOW_PACKAGE_"))
    XCTAssertEqual(activeEn.diagnosticDetail, "WORKFLOW_PACKAGE_UNINSTALL_ACTIVE")

    let activeZh = ForgeBridgeErrorLocalizer.presentableNotice(
      "WORKFLOW_PACKAGE_UNINSTALL_ACTIVE", language: .zhHans)
    XCTAssertTrue(activeZh.message.contains("停用"))

    let nonterminalZh = ForgeBridgeErrorLocalizer.presentableNotice(
      "WORKFLOW_PACKAGE_UNINSTALL_NONTERMINAL_RUNS:wf-1", language: .zhHans)
    XCTAssertFalse(nonterminalZh.message.contains("WORKFLOW_PACKAGE_"))
    XCTAssertTrue(nonterminalZh.message.contains("运行实例"))

    let conflictEn = ForgeBridgeErrorLocalizer.presentableNotice(
      "WORKFLOW_PACKAGE_UNINSTALL_REVISION_CONFLICT", language: .en)
    XCTAssertFalse(conflictEn.message.contains("WORKFLOW_PACKAGE_"))

    let scopeZh = ForgeBridgeErrorLocalizer.presentableNotice(
      "Error: WORKFLOW_CAPABILITY_PROJECT_INSTALL_REQUIRES_PROJECT_CONTENT_AUTHORITY",
      language: .zhHans)
    XCTAssertFalse(scopeZh.message.contains("WORKFLOW_CAPABILITY_"))
    XCTAssertTrue(scopeZh.message.contains("全局"))

    let root = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
    let storeSource = try String(
      contentsOf: root.appendingPathComponent("Sources/ForgeNative/WorkflowGovernanceStore+Operations.swift"),
      encoding: .utf8
    )
    XCTAssertTrue(storeSource.contains("let args: [String: Any] = [\"bundle\": bundle]"))
    XCTAssertTrue(storeSource.contains("reinstallUninstalled"))
    XCTAssertTrue(storeSource.contains("ForgeBridge.request(\"update_workflow_package\""))
    XCTAssertTrue(storeSource.contains("ForgeBridge.request(\"export_workflow_package\""))
  }
}
