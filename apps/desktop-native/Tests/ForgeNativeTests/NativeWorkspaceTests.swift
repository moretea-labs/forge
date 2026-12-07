import AppKit
import XCTest

@testable import ForgeNative

final class NativeWorkspaceTests: XCTestCase {
  func testAgentWorkSurfaceNormalOpenUsesTrailingOverlay() {
    for width: CGFloat in [560, 890, 958, 1400] {
      XCTAssertEqual(
        AgentWorkSurfaceLayout.presentation(isVisible: true, isMaximized: false),
        .overlay)
      let inspector = AgentWorkSurfaceLayout.overlayWidth(availableWidth: width)
      XCTAssertGreaterThanOrEqual(inspector, AgentWorkSurfaceLayout.workSurfaceMinimumWidth)
      XCTAssertLessThanOrEqual(inspector, AgentWorkSurfaceLayout.workSurfaceMaximumWidth)
    }
  }

  func testAgentWorkSurfaceOverlayWidthStaysBounded() {
    XCTAssertEqual(AgentWorkSurfaceLayout.overlayWidth(availableWidth: 890), 340)
    XCTAssertEqual(
      AgentWorkSurfaceLayout.overlayWidth(availableWidth: 958), 364.04, accuracy: 0.001)
    XCTAssertEqual(AgentWorkSurfaceLayout.overlayWidth(availableWidth: 1400), 420)
  }

  @MainActor
  func testColdStartDefaultsToAgentAndPreservesDraftAcrossWorkbenchRoundTrip() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))

    XCTAssertFalse(model.zenMode)
    XCTAssertEqual(model.page, .agent)
    XCTAssertEqual(model.threads.count, 1)
    XCTAssertNotNil(model.selectedThreadId)
    let threadId = model.selectedThreadId!

    model.draft = "Keep this composer text"
    model.openWorkbench()
    XCTAssertTrue(model.zenMode)
    XCTAssertEqual(model.page, .requirement)
    XCTAssertEqual(model.selectedThreadId, threadId)
    XCTAssertEqual(model.draft, "Keep this composer text")

    model.show(.agent)
    XCTAssertFalse(model.zenMode)
    XCTAssertEqual(model.page, .agent)
    XCTAssertEqual(model.selectedThreadId, threadId)
    XCTAssertEqual(model.draft, "Keep this composer text")
    XCTAssertEqual(
      ForgeSidebarDestination.resolve(zenMode: false, page: .agent),
      .agent
    )
    XCTAssertEqual(
      ForgeSidebarDestination.resolve(zenMode: true, page: .requirement),
      .workbench
    )
  }

  func testAgentMarkdownTranscriptExportsMessagesWithoutLocalPathsOrDrafts() {
    var thread = ChatThread(title: "Review Notes")
    thread.pendingDraft = "Private unsent work"
    thread.messages = [
      ChatMessage(
        role: "user", text: "Check this", attachmentPaths: ["/Users/example/secret/diagram.png"],
        contextPaths: ["src/Main.swift"]),
      ChatMessage(
        role: "assistant", text: "Needs another pass",
        activityEvents: [
          AgentLiveActivityEvent(
            phase: "tool", label: "apply_patch", detail: "Updated settings", status: "completed",
            startedAt: "2026-11-16T00:00:00Z", completedAt: nil, toolCallId: "tool-a"),
          AgentLiveActivityEvent(
            phase: "tool", label: "swift test", detail: "One test failed", status: "failed",
            startedAt: "2026-11-16T00:01:00Z", completedAt: nil, toolCallId: "tool-b"),
        ], incomplete: true),
    ]
    let markdown = thread.markdownTranscript
    XCTAssertTrue(markdown.contains("# Review Notes"))
    XCTAssertTrue(markdown.contains("## 用户\n\nCheck this"))
    XCTAssertTrue(markdown.contains("附件：Main.swift、diagram.png"))
    XCTAssertTrue(markdown.contains("## Agent\n\nNeeds another pass"))
    XCTAssertTrue(markdown.contains("### 执行记录"))
    XCTAssertTrue(markdown.contains("[completed] apply_patch — Updated settings"))
    XCTAssertTrue(markdown.contains("[failed] swift test — One test failed"))
    XCTAssertTrue(markdown.contains("（回复未完成）"))
    XCTAssertFalse(markdown.contains("Private unsent work"))
    XCTAssertFalse(markdown.contains("/Users/example"))
  }

  @MainActor
  func testAgentSearchFindsFileAttachmentsAndToolReceiptsAfterRestart() throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let store = folder.appendingPathComponent("conversations.json")
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: store)
    let id = model.threads[0].id
    model.threads[0].messages = [
      ChatMessage(
        role: "assistant", text: "Task processed",
        attachmentPaths: ["/private/qa/Sketch.png"], contextPaths: ["Sources/Feature.swift"],
        activityEvents: [
          AgentLiveActivityEvent(
            phase: "tool", label: "apply_patch", detail: "Updated settings", status: "completed",
            startedAt: "2026-11-16T00:00:00Z", completedAt: nil, toolCallId: "tool-a"
          )
        ]
      )
    ]
    model.persist()
    let restored = NativeWorkspace(store: store)
    for term in ["sketch.png", "feature.swift", "APPLY_PATCH", "updated settings"] {
      restored.search = term
      XCTAssertEqual(restored.visibleThreads.map(\.id), [id], "Search term: \(term)")
    }
    restored.search = "not-present"
    XCTAssertTrue(restored.visibleThreads.isEmpty)
  }

  @MainActor
  func testDuplicateLongAgentTitleKeepsCopyMarkerWithinTitleLimit() throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    let sourceId = model.threads[0].id
    model.threads[0].title = String(repeating: "A", count: 80)
    let duplicateId = try XCTUnwrap(model.duplicateThread(sourceId))
    let title = try XCTUnwrap(model.threads.first(where: { $0.id == duplicateId })?.title)
    XCTAssertEqual(title.count, 80)
    XCTAssertTrue(title.hasSuffix("（副本）"))
  }

  func testProjectListResponseDistinguishesValidEmptyFromMalformedPayloads() throws {
    XCTAssertTrue(try NativeWorkspace.decodeProjects(["repositories": [[String: Any]]()]).isEmpty)
    let projects = try NativeWorkspace.decodeProjects([
      "repositories": [["repoId": "repo-a", "displayName": "Repository A"] as [String: Any]]
    ])
    XCTAssertEqual(projects.map(\.repoId), ["repo-a"])
    XCTAssertThrowsError(try NativeWorkspace.decodeProjects([:]))
    XCTAssertThrowsError(try NativeWorkspace.decodeProjects(["repositories": "not-an-array"]))
    XCTAssertThrowsError(
      try NativeWorkspace.decodeProjects(["repositories": [["repoId": "repo-a"]]]))
  }

  func testForgeBridgeChildProcessCancellationTerminatesRunningHelperAndPreventsLateStart() throws {
    let cancelledBeforeStart = ForgeBridgeChildProcess()
    cancelledBeforeStart.cancel()
    XCTAssertThrowsError(try cancelledBeforeStart.run()) { error in
      XCTAssertTrue(error is CancellationError)
    }
    XCTAssertFalse(cancelledBeforeStart.process.isRunning)

    let running = ForgeBridgeChildProcess()
    running.process.executableURL = URL(fileURLWithPath: "/bin/sleep")
    running.process.arguments = ["10"]
    try running.run()
    XCTAssertTrue(running.process.isRunning)
    running.cancel()
    running.process.waitUntilExit()
    XCTAssertTrue(running.wasCancelled)
    XCTAssertFalse(running.process.isRunning)
  }

  func testBridgeAllowlistExcludesGenericCommandsAndRecoveryMutations() {
    XCTAssertFalse(ForgeBridge.allowed.contains("send_local_conversation"))
    XCTAssertFalse(ForgeBridge.allowed.contains("read_local_provider_models"))
    XCTAssertFalse(ForgeBridge.allowed.contains("read_local_provider_status"))
    XCTAssertTrue(ForgeBridge.allowed.contains("read_agent_git_diff"))
    XCTAssertTrue(ForgeBridge.allowed.contains("commit_agent_git_files"))
    XCTAssertTrue(ForgeBridge.allowed.contains("restore_agent_git_files"))
    XCTAssertFalse(ForgeBridge.allowed.contains("read_local_conversation_activity"))
    XCTAssertTrue(ForgeBridge.allowed.contains("verify_recovery_runtime"))
    XCTAssertTrue(ForgeBridge.allowed.contains("repair_connection"))
    XCTAssertTrue(ForgeBridge.allowed.contains("read_tool_surface"))
    XCTAssertTrue(ForgeBridge.allowed.contains("read_local_api_settings"))
    XCTAssertTrue(ForgeBridge.allowed.contains("save_local_api_settings"))
    XCTAssertTrue(ForgeBridge.allowed.contains("read_project_requirement_list"))
    XCTAssertTrue(ForgeBridge.allowed.contains("read_project_autopilot_statuses"))
    XCTAssertTrue(ForgeBridge.allowed.contains("register_project"))
    XCTAssertTrue(ForgeBridge.allowed.contains("create_requirement"))
    XCTAssertTrue(ForgeBridge.allowed.contains("create_plan"))
    XCTAssertTrue(ForgeBridge.allowed.contains("autopilot_control"))
    XCTAssertTrue(ForgeBridge.allowed.contains("managed_api_credential_control"))
    XCTAssertTrue(ForgeBridge.allowed.contains("runtime_cleanup_preview"))
    XCTAssertTrue(ForgeBridge.allowed.contains("runtime_cleanup_apply"))
    XCTAssertTrue(ForgeBridge.allowed.contains("runtime_process_wait"))
    XCTAssertFalse(ForgeBridge.allowed.contains("runtime_cleanup_delete_path"))
    XCTAssertFalse(ForgeBridge.allowed.contains("send_local_api_conversation"))
    XCTAssertFalse(ForgeBridge.allowed.contains("cancel_local_api_conversation"))
    XCTAssertFalse(ForgeBridge.allowed.contains("read_project_work_list"))
    XCTAssertFalse(ForgeBridge.allowed.contains("read_work_detail"))
    XCTAssertFalse(ForgeBridge.allowed.contains("execute_command"))
    XCTAssertTrue(ForgeBridge.allowed.contains("read_repository_access"))
    XCTAssertTrue(ForgeBridge.allowed.contains("set_repository_access"))
    XCTAssertFalse(ForgeBridge.allowed.contains("perform_recovery_action"))
  }

  func testRuntimeCleanupPreviewParsesCandidateSummaryWithoutExposingAbsolutePaths() throws {
    let preview = try XCTUnwrap(
      RuntimeCleanupPreview(value: [
        "generatedAt": "2026-11-24T11:00:00Z",
        "summary": [
          "total": 2, "safe": 1, "unsafe": 1,
          "tempDirs": 1, "localJobs": 1, "legacyRuns": 0, "attentionMarkers": 0,
        ],
        "candidates": [
          [
            "kind": "temp_dir", "path": "/private/tmp/forge-preview-1",
            "reason": "Aged and unoccupied", "ageMinutes": 180, "safe": true,
          ],
          [
            "kind": "local_job", "id": "job-1", "path": "/controller/local-jobs/job-1",
            "reason": "Storage not relocated", "ageMinutes": 200, "safe": false,
          ],
        ],
        "truncated": ["candidates": false],
        "warnings": ["Preview is non-destructive."],
      ]))
    XCTAssertEqual(preview.summary.total, 2)
    XCTAssertEqual(preview.summary.safe, 1)
    XCTAssertEqual(preview.candidates[0].displayName, "forge-preview-1")
    XCTAssertEqual(preview.candidates[1].displayName, "job-1")
    XCTAssertFalse(preview.candidates[0].displayName.contains("/private"))
  }

  func testRuntimeCleanupApplyResultParsesPerCandidateFailures() throws {
    let result = try XCTUnwrap(
      RuntimeCleanupApplyResult(value: [
        "mode": "apply",
        "cycle": ["attempted": 2, "removed": 1, "failed": 1],
        "applied": [
          [
            "kind": "temp_dir", "path": "/private/tmp/forge-preview-1",
            "reason": "Safe", "safe": true, "applied": true,
          ],
          [
            "kind": "legacy_run", "id": "RUN-2", "path": "/controller/jobs/RUN-2",
            "reason": "State changed", "safe": true, "applied": false,
            "error": "RUNTIME_CLEANUP_LEGACY_RUN_STATE_CHANGED",
          ],
        ],
        "warnings": [],
      ]))
    XCTAssertEqual(result.attempted, 2)
    XCTAssertEqual(result.removed, 1)
    XCTAssertEqual(result.failed, 1)
    XCTAssertEqual(result.items.last?.error, "RUNTIME_CLEANUP_LEGACY_RUN_STATE_CHANGED")
  }

  func testRuntimeCleanupMetricsParsesLogicalSizeAndStatfsDeltas() throws {
    let preview = try XCTUnwrap(
      RuntimeCleanupPreview(value: [
        "generatedAt": "2026-11-24T12:00:00Z",
        "summary": [
          "total": 1, "safe": 1, "unsafe": 0,
          "tempDirs": 1, "localJobs": 0, "legacyRuns": 0, "attentionMarkers": 0,
          "logicalBytes": 8192, "logicalBytesTruncated": true,
        ],
        "filesystems": [
          [
            "label": "repository", "deviceId": "1", "totalBytes": 100000, "freeBytes": 70000,
            "availableBytes": 60000,
          ]
        ],
        "candidates": [
          [
            "kind": "local_job", "id": "JOB-1", "path": "/controller/local-jobs/JOB-1",
            "reason": "Terminal and relocated", "safe": true,
            "logicalBytes": 8192, "sizeTruncated": true,
          ]
        ],
        "truncated": ["candidates": false],
        "warnings": [],
      ]))
    XCTAssertEqual(preview.summary.logicalBytes, 8192)
    XCTAssertTrue(preview.summary.logicalBytesTruncated)
    XCTAssertEqual(preview.candidates.first?.logicalBytes, 8192)
    XCTAssertTrue(preview.candidates.first?.sizeTruncated == true)
    XCTAssertEqual(preview.filesystems.first?.availableBytes, 60000)

    let result = try XCTUnwrap(
      RuntimeCleanupApplyResult(value: [
        "mode": "apply",
        "cycle": ["attempted": 1, "removed": 1, "failed": 0],
        "applied": [
          [
            "kind": "local_job", "id": "JOB-1", "path": "/controller/local-jobs/JOB-1",
            "reason": "Terminal and relocated", "safe": true, "applied": true,
          ]
        ],
        "filesystemBefore": [
          [
            "label": "repository", "deviceId": "1", "totalBytes": 100000, "freeBytes": 70000,
            "availableBytes": 60000,
          ]
        ],
        "filesystemAfter": [
          [
            "label": "repository", "deviceId": "1", "totalBytes": 100000, "freeBytes": 80000,
            "availableBytes": 70000,
          ]
        ],
        "availableBytesDelta": [
          [
            "label": "repository", "deviceId": "1", "beforeAvailableBytes": 60000,
            "afterAvailableBytes": 70000, "deltaAvailableBytes": 10000,
          ]
        ],
        "warnings": [],
      ]))
    XCTAssertEqual(result.filesystemBefore.first?.availableBytes, 60000)
    XCTAssertEqual(result.filesystemAfter.first?.availableBytes, 70000)
    XCTAssertEqual(result.availableBytesDelta.first?.deltaAvailableBytes, 10000)
  }

  @MainActor
  func testLocalThreadsPersistWithoutCreatingForgeWork() throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let store = folder.appendingPathComponent("conversations.json")
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: store)
    let original = model.threads.first!.id
    model.newThread()
    model.threads[0].model = "gpt-6.1-sol"
    model.persist()
    XCTAssertEqual(model.threads.count, 2)
    let restored = NativeWorkspace(store: store)
    XCTAssertEqual(restored.threads.count, 2)
    XCTAssertNotEqual(restored.threads.first?.id, original)
    XCTAssertNil(restored.threads.first?.checkoutId)
    XCTAssertEqual(restored.threads.first?.model, "gpt-6.1-sol")
    XCTAssertNil(restored.threads.first?.requirementId)
    XCTAssertNil(restored.threads.first?.planId)
    let persisted = try String(contentsOf: store, encoding: .utf8)
    XCTAssertFalse(persisted.contains("workId"))
  }

  @MainActor
  func testPlanningContextIsOptionalAndPersistsOnlyWhenExplicitlyAttached() throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let store = folder.appendingPathComponent("conversations.json")
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: store)
    XCTAssertNil(model.thread?.requirementId)
    XCTAssertNil(model.thread?.planId)

    model.repoId = "repo_a"
    model.checkoutId = "checkout_a"
    model.newThread(requirementId: "REQ-a", planId: "PLAN-a")
    XCTAssertEqual(model.thread?.repoId, "repo_a")
    XCTAssertEqual(model.thread?.checkoutId, "checkout_a")
    XCTAssertEqual(model.thread?.requirementId, "REQ-a")
    XCTAssertEqual(model.thread?.planId, "PLAN-a")
    model.persist()

    let restored = NativeWorkspace(store: store)
    XCTAssertEqual(restored.thread?.requirementId, "REQ-a")
    XCTAssertEqual(restored.thread?.planId, "PLAN-a")
  }

  @MainActor
  func testPlanningInspectorBindingUpdatesOnlyCurrentConversationContext() throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let store = folder.appendingPathComponent("conversations.json")
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: store)
    let originalId = model.thread?.id

    model.bindCurrentThreadPlanningContext(requirementId: "REQ-inspector", planId: "PLAN-inspector")
    XCTAssertEqual(model.thread?.id, originalId)
    XCTAssertEqual(model.thread?.requirementId, "REQ-inspector")
    XCTAssertEqual(model.thread?.planId, "PLAN-inspector")

    let restored = NativeWorkspace(store: store)
    XCTAssertEqual(restored.thread?.id, originalId)
    XCTAssertEqual(restored.thread?.requirementId, "REQ-inspector")
    XCTAssertEqual(restored.thread?.planId, "PLAN-inspector")

    restored.clearCurrentThreadPlanningContext()
    XCTAssertNil(restored.thread?.requirementId)
    XCTAssertNil(restored.thread?.planId)

    let cleared = NativeWorkspace(store: store)
    XCTAssertNil(cleared.thread?.requirementId)
    XCTAssertNil(cleared.thread?.planId)
  }

  @MainActor
  func testKnowledgeReuseAddsEditableDraftContextWithoutSendingOrDuplicating() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    let memory = KnowledgeMemoryDetail(
      id: "memory-1",
      revision: 3,
      canonicalText: "Prefer one canonical authority for semantic state.",
      concepts: ["authority", "semantic-state"],
      facets: ["architecture"],
      confidence: 0.94,
      scope: KnowledgeScopeDetail(kind: "project", id: "repo-a"),
      provenance: KnowledgeProvenanceDetail(sourceKind: "system_inference", recordedAt: nil)
    )

    model.draft = "Continue the current task."
    let messageCount = model.thread?.messages.count
    model.useKnowledgeInCurrentConversation(memory)

    XCTAssertEqual(model.page, .agent)
    XCTAssertEqual(model.thread?.messages.count, messageCount)
    XCTAssertTrue(model.draft.contains("Continue the current task."))
    XCTAssertTrue(model.draft.contains(memory.canonicalText))
    XCTAssertTrue(model.draft.contains("请参考这条 Forge 记忆继续当前任务"))

    model.useKnowledgeInCurrentConversation(memory)
    XCTAssertEqual(
      model.draft.components(separatedBy: memory.canonicalText).count - 1,
      1
    )
  }

  func testInitialAgentActivitySeparatesProjectRecallFromProviderStartup() {
    XCTAssertEqual(
      NativeWorkspace.initialAgentActivityText(
        provider: "api:openai", requiresKnowledgeRecall: true),
      "正在读取项目上下文"
    )
    XCTAssertEqual(
      NativeWorkspace.initialAgentActivityText(
        provider: "api:openai", requiresKnowledgeRecall: false),
      "正在连接模型服务"
    )
    XCTAssertEqual(
      NativeWorkspace.initialAgentActivityText(
        provider: "api:openai", requiresKnowledgeRecall: false),
      "正在连接模型服务"
    )
  }

  func testInitialAgentRecallIsAdvisoryAndAvailableToBothProviderPrompts() {
    let recall = KnowledgeRecallDetail(
      advisoryOnly: true,
      items: [
        KnowledgeRecallItemDetail(
          memoryId: "project:new",
          text: "Keep cards flat and preserve current product requirements.",
          provenance: KnowledgeProvenanceDetail(sourceKind: "controller", recordedAt: "2026-11-11"),
          recentUsage: nil
        ),
        KnowledgeRecallItemDetail(
          memoryId: "project:old", text: "Old layout guidance.",
          provenance: KnowledgeProvenanceDetail(sourceKind: "controller", recordedAt: "2026-10-01"),
          recentUsage: KnowledgeRecallUsageDetail(rejectedCount: 2, staleCount: 2)
        ),
      ],
      gaps: [],
      repositoryGuidance: [
        KnowledgeRepositoryGuidanceDetail(
          path: "DESIGN.md", content: "Do not add decorative shadows to cards.",
          truncated: false
        ),
        KnowledgeRepositoryGuidanceDetail(
          path: "docs/mvp2/design/design-rules.md",
          content: "Preserve the original inventory tracking layout.",
          truncated: true
        ),
      ]
    )
    let context = NativeWorkspace.advisoryKnowledgeText(recall)
    XCTAssertNotNil(context)
    XCTAssertTrue(context?.contains("project:new") == true)
    XCTAssertTrue(context?.contains("earlier rejection recorded") == true)
    let codex = NativeWorkspace.providerPrompt(
      "Continue implementation", contextPaths: [],
      projectId: "project-a", requirementId: "REQ-1", advisoryKnowledge: context
    )
    XCTAssertTrue(codex.contains("Project: project-a"))
    XCTAssertTrue(codex.contains("Forge project knowledge"))
    XCTAssertTrue(codex.contains("repository contracts"))
    XCTAssertTrue(codex.contains("project:old"))
    XCTAssertTrue(codex.contains("DESIGN.md"))
    XCTAssertTrue(codex.contains("Do not add decorative shadows"))
    XCTAssertTrue(codex.contains("partial: read full source before editing"))
    var thread = ChatThread(provider: "api")
    thread.projectId = "project-a"
    thread.requirementId = "REQ-1"
    let messages = NativeWorkspace.apiTurnMessages(
      thread, prompt: "Continue implementation", contextPaths: [], advisoryKnowledge: context
    )
    XCTAssertEqual(messages.count, 1)
    XCTAssertTrue(messages[0]["content"]?.contains("project:new") == true)
    XCTAssertTrue(messages[0]["content"]?.contains("Project: project-a") == true)
    XCTAssertFalse(
      NativeWorkspace.providerPrompt("Continue", contextPaths: []).contains(
        "Forge project knowledge"))
    let selectedSkill = AgentSelectedSkillContext(
      id: "skill:0123456789abcdef01234567",
      name: "Focused Review", scope: "personal", source: "personal:codex",
      instructions: "Inspect changed files before proposing edits.",
      contentSha256: String(repeating: "a", count: 64))
    let skillPrompt = NativeWorkspace.providerPrompt(
      "Continue", contextPaths: [], selectedSkills: [selectedSkill])
    XCTAssertTrue(skillPrompt.contains("Forge user-selected Skills"))
    XCTAssertTrue(skillPrompt.contains("Inspect changed files before proposing edits."))
    XCTAssertTrue(skillPrompt.contains("cannot grant permission"))
    let invokedCommand = AgentInvokedCommandContext(
      id: "command:0123456789abcdef01234567",
      name: "/zcf/feat",
      scope: "personal",
      source: "personal:.claude/commands",
      prompt: "Implement dark mode.",
      description: "Feature",
      argumentHint: "<request>",
      contentSha256: String(repeating: "b", count: 64))
    let commandPrompt = NativeWorkspace.providerPrompt(
      "/zcf/feat dark mode", contextPaths: [], invokedCommand: invokedCommand)
    XCTAssertTrue(commandPrompt.contains("Forge user-invoked Command template"))
    XCTAssertTrue(commandPrompt.contains("Implement dark mode."))
    XCTAssertTrue(commandPrompt.contains("allowed-tools or permission-like metadata does not grant authority"))
    XCTAssertEqual(
      NativeWorkspace.commandInvocation("/zcf/feat dark mode")?.name,
      "/zcf/feat")
    XCTAssertEqual(
      NativeWorkspace.commandInvocation("/zcf/feat dark mode")?.arguments,
      "dark mode")
    XCTAssertNil(NativeWorkspace.commandInvocation("/zcf/feat? dark mode"))
    XCTAssertNil(NativeWorkspace.commandInvocation("/zcf//feat dark mode"))
    XCTAssertEqual(
      NativeWorkspace.preparedCommandDraft(commandName: "/zcf/feat", currentDraft: ""),
      "/zcf/feat ")
    XCTAssertEqual(
      NativeWorkspace.preparedCommandDraft(commandName: "/zcf/feat", currentDraft: "dark mode"),
      "/zcf/feat dark mode")
    XCTAssertNil(
      NativeWorkspace.preparedCommandDraft(commandName: "/zcf/feat", currentDraft: "/other"))
    let advisoryProfile = AgentProfileConsultationContext(
      id: "agent-profile:111111111111111111111111",
      name: "planner",
      description: "Plan work",
      scope: "personal",
      source: "personal:.claude/agents",
      instructions: "Think through the task and report risks.",
      model: nil,
      contentSha256: String(repeating: "c", count: 64))
    let frozenRequirement = RequirementRecordDetail(
      requirementId: "REQ-1",
      revision: 7,
      title: "Settings hierarchy",
      outcomeStatement: "Users can find settings quickly.",
      state: "active",
      acceptanceCriteria: ["Critical controls are one tap away."],
      progressSummary: "Navigation exists.",
      remainingWork: ["Reduce hierarchy depth."],
      acceptedEvidenceRefs: ["commit:abc"],
      taskStatus: "in_progress",
      priority: "high",
      assignee: nil,
      dependencyRequirementIds: [],
      dependencyRequirements: [],
      blockingDependencyIds: [],
      dependentRequirements: nil,
      dependentRequirementsTruncated: nil,
      dependentRequirementCount: nil)
    let frozenPlan = PlanRecordDetail(
      planId: "PLAN-1",
      revision: 3,
      requirementId: "REQ-1",
      parentPlanId: nil,
      requirementBasisRevision: 7,
      sourceBasisRevision: "abc",
      goal: "Simplify settings",
      items: [PlanRecordItem(id: "P1", objective: "Flatten secondary pages")],
      resolvedDecisions: ["Keep native navigation"],
      nonGoals: ["Redesign Home"])
    let planningSnapshot = NativeWorkspace.agentProfilePlanningSnapshot(
      requirement: frozenRequirement,
      plan: frozenPlan)
    XCTAssertTrue(planningSnapshot?.contains("Requirement REQ-1 @ r7") == true)
    XCTAssertTrue(planningSnapshot?.contains("Plan PLAN-1 @ r3") == true)
    XCTAssertTrue(planningSnapshot?.contains("Critical controls are one tap away.") == true)
    XCTAssertTrue(planningSnapshot?.contains("Flatten secondary pages") == true)
    let frozenPacket = """
      [Forge frozen delegation context — read-only evidence snapshot]
      \(planningSnapshot ?? "")
      [End frozen delegation context]
      """
    let advisoryArguments = NativeWorkspace.agentProfileConsultationApiArguments(
      profile: advisoryProfile,
      task: "Improve the settings screen",
      conversationId: "profile-test",
      provider: "api:test",
      model: "test-model",
      frozenContext: frozenPacket)
    XCTAssertEqual(advisoryArguments["allowEffects"] as? Bool, false)
    XCTAssertNil(advisoryArguments["repoId"])
    XCTAssertNil(advisoryArguments["checkoutId"])
    let advisoryMessages = advisoryArguments["messages"] as? [[String: String]]
    XCTAssertEqual(advisoryMessages?.count, 1)
    XCTAssertTrue(advisoryMessages?.first?["content"]?.contains("no repository binding and no tools") == true)
    XCTAssertTrue(advisoryMessages?.first?["content"]?.contains("Think through the task") == true)
    XCTAssertTrue(advisoryMessages?.first?["content"]?.contains("Forge frozen delegation context") == true)
    XCTAssertTrue(advisoryMessages?.first?["content"]?.contains("Requirement REQ-1 @ r7") == true)
    let advisoryDraft = NativeWorkspace.draftWithAgentProfileReport(
      profileName: "planner",
      report: "Prefer a smaller hierarchy.",
      currentDraft: "Improve the settings screen")
    XCTAssertTrue(advisoryDraft.contains("separate context, no tools"))
    XCTAssertTrue(advisoryDraft.hasSuffix("Improve the settings screen"))
    XCTAssertEqual(NativeWorkspace.commandSuggestionQuery("/"), "/")
    XCTAssertEqual(NativeWorkspace.commandSuggestionQuery("/zcf/f"), "/zcf/f")
    XCTAssertEqual(NativeWorkspace.commandSuggestionQuery("/zcf/"), "/zcf/")
    XCTAssertNil(NativeWorkspace.commandSuggestionQuery("/zcf/f dark"))
    XCTAssertNil(NativeWorkspace.commandSuggestionQuery("/zcf//f"))
    let suggestionCommands = [
      AgentCommandExtensionItem(
        id: "command:111111111111111111111111",
        name: "/zcf/feat",
        scope: "personal",
        source: "personal:.claude/commands",
        filePath: "/tmp/feat.md",
        description: "Feature",
        argumentHint: "<request>"),
      AgentCommandExtensionItem(
        id: "command:222222222222222222222222",
        name: "/zcf/workflow",
        scope: "personal",
        source: "personal:.claude/commands",
        filePath: "/tmp/workflow.md",
        description: "Workflow",
        argumentHint: nil),
    ]
    XCTAssertEqual(
      NativeWorkspace.commandSuggestions(draft: "/zcf/f", commands: suggestionCommands).map(\.name),
      ["/zcf/feat"])
    XCTAssertEqual(
      NativeWorkspace.preparedCommandDraft(commandName: "/zcf/feat", currentDraft: "/zcf/f"),
      "/zcf/feat ")
    XCTAssertNil(
      NativeWorkspace.advisoryKnowledgeText(
        KnowledgeRecallDetail(
          advisoryOnly: true, items: [], gaps: []
        )))
  }

  @MainActor
  func testKnowledgeInspectorCannotInsertAfterConversationChanges() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    let priorThreadId = model.selectedThreadId
    let memory = KnowledgeMemoryDetail(
      id: "old-thread-memory", revision: 1, canonicalText: "A previously loaded memory.",
      concepts: [], facets: [], confidence: 1,
      scope: KnowledgeScopeDetail(kind: "workspace", id: "workspace"),
      provenance: nil
    )
    model.newThread()
    XCTAssertNotEqual(model.selectedThreadId, priorThreadId)
    model.draft = "Current thread draft"
    model.useKnowledgeInCurrentConversation(memory, expectedThreadId: priorThreadId)
    XCTAssertEqual(model.draft, "Current thread draft")
    XCTAssertFalse(model.draft.contains(memory.canonicalText))
    XCTAssertEqual(model.error, "当前会话已切换，请重新选择记忆。")
    model.useKnowledgeInCurrentConversation(memory, expectedThreadId: model.selectedThreadId)
    XCTAssertTrue(model.draft.contains(memory.canonicalText))
  }

  func testLegacyMessageDecodesWithoutToolActivity() throws {
    let data = #"{"id":"m1","role":"assistant","text":"done","createdAt":0}"#.data(using: .utf8)!
    let decoder = JSONDecoder()
    decoder.dateDecodingStrategy = .secondsSince1970
    let message = try decoder.decode(ChatMessage.self, from: data)
    XCTAssertEqual(message.text, "done")
    XCTAssertNil(message.attachmentNames)
    XCTAssertNil(message.contextPaths)
    XCTAssertNil(message.toolActivityCount)
    XCTAssertNil(message.activityEvents)
  }

  @MainActor
  func testProviderProfileIsThreadOwnedAndCanSwitchAfterHistory() throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let store = folder.appendingPathComponent("conversations.json")
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: store)
    model.localApiSettings = LocalApiSettingsDetail(
      provider: "api", endpoint: "https://api.example.com/v1", model: "model-a",
      apiProtocol: "openai", hasKey: true, endpointReady: true
    )
    XCTAssertEqual(model.selectedProvider, "api:legacy-api")
    model.selectThreadProvider("api:legacy-api")
    XCTAssertEqual(model.thread?.provider, "api:legacy-api")
    let pendingImage = FileManager.default.temporaryDirectory.appendingPathComponent("retained.png")
    model.pendingImageURLs = [pendingImage]
    model.threads[0].messages.append(ChatMessage(role: "user", text: "hello"))

    model.selectThreadProvider("codex")
    XCTAssertEqual(model.pendingImageURLs, [pendingImage])
    XCTAssertEqual(model.thread?.provider, "api:legacy-api")
    model.selectThreadProvider("api:legacy-api")
    XCTAssertEqual(model.thread?.provider, "api:legacy-api")

    model.persist()
    let restored = NativeWorkspace(store: store)
    XCTAssertEqual(restored.thread?.provider, "api:legacy-api")
    XCTAssertEqual(restored.selectedProvider, "api:legacy-api")

    restored.threads[0].provider = nil
    XCTAssertEqual(restored.selectedProvider, "api")
  }

  @MainActor
  func testZenReadOnlyThreadPersistsAndCapsApiEffects() throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let store = folder.appendingPathComponent("conversations.json")
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: store)
    model.localApiSettings = LocalApiSettingsDetail(
      provider: "api", endpoint: "https://api.example.com/v1", model: "model-a",
      apiProtocol: "openai", hasKey: true, endpointReady: true
    )
    model.repoId = "repo_a"
    model.checkoutId = "checkout_a"
    let provider = try XCTUnwrap(model.readOnlyAnalysisProvider)
    XCTAssertTrue(NativeWorkspace.matchesExternalProvider(provider))

    model.newThread(provider: provider, readOnly: true)
    let thread = try XCTUnwrap(model.thread)
    XCTAssertEqual(thread.readOnly, true)
    XCTAssertEqual(thread.readOnlyRepoId, "repo_a")
    XCTAssertEqual(thread.readOnlyCheckoutId, "checkout_a")
    XCTAssertTrue(
      NativeWorkspace.readOnlyThreadMatchesContext(
        thread, repoId: "repo_a", checkoutId: "checkout_a"
      ))
    XCTAssertFalse(
      NativeWorkspace.readOnlyThreadMatchesContext(
        thread, repoId: "repo_b", checkoutId: "checkout_a"
      ))
    XCTAssertFalse(
      NativeWorkspace.readOnlyThreadMatchesContext(
        thread, repoId: "repo_a", checkoutId: "checkout_b"
      ))
    XCTAssertFalse(
      NativeWorkspace.apiTurnAllowsEffects(
        provider: model.selectedProvider, thread: thread, accessMode: "full_access"
      ))

    var ordinaryThread = ChatThread()
    ordinaryThread.repoId = "repo_a"
    ordinaryThread.checkoutId = "checkout_a"
    ordinaryThread.provider = "api"
    XCTAssertFalse(
      NativeWorkspace.readOnlyThreadMatchesContext(
        ordinaryThread, repoId: "repo_a", checkoutId: "checkout_a"
      ))
    XCTAssertTrue(
      NativeWorkspace.apiTurnAllowsEffects(
        provider: "api", thread: ordinaryThread, accessMode: "full_access"
      ))

    model.persist()
    let restored = NativeWorkspace(store: store)
    let restoredThread = try XCTUnwrap(restored.thread)
    XCTAssertEqual(restoredThread.readOnly, true)
    XCTAssertEqual(restoredThread.readOnlyRepoId, "repo_a")
    XCTAssertEqual(restoredThread.readOnlyCheckoutId, "checkout_a")
    XCTAssertFalse(
      NativeWorkspace.apiTurnAllowsEffects(
        provider: "api:legacy-api", thread: restoredThread, accessMode: "full_access"
      ))
    restored.threads[0].checkoutId = "checkout_b"
    XCTAssertEqual(restored.agentSendBlockReason, "分析工作区已变更，请重新开始分析。")
    restored.threads[0].checkoutId = "checkout_a"
    restored.checkoutId = "checkout_b"
    XCTAssertEqual(restored.agentSendBlockReason, "分析工作区已变更，请重新开始分析。")
    restored.checkoutId = "checkout_a"

    restored.selectThreadProvider("codex")
    XCTAssertEqual(restored.thread?.provider, "api:legacy-api")

    var codexThread = ChatThread()
    codexThread.repoId = "repo_a"
    codexThread.checkoutId = "checkout_a"
    codexThread.readOnly = true
    codexThread.readOnlyRepoId = "repo_a"
    codexThread.readOnlyCheckoutId = "checkout_a"
    codexThread.provider = "codex"
    restored.threads = [codexThread]
    restored.selectedThreadId = codexThread.id
    XCTAssertEqual(restored.selectedProvider, "api")
    XCTAssertFalse(restored.selectedProviderReady)
    XCTAssertNotNil(restored.agentSendBlockReason)
  }

  func testReadOnlyAnalysisProviderFallsBackFromCodex() {
    XCTAssertEqual(
      NativeWorkspace.resolveReadOnlyAnalysisProvider(
        preferred: "codex", fallback: "api:review"
      ), "api:review")
    XCTAssertEqual(
      NativeWorkspace.resolveReadOnlyAnalysisProvider(
        preferred: "legacy-vendor", fallback: "api:review"
      ), "api:review")
    XCTAssertEqual(
      NativeWorkspace.resolveReadOnlyAnalysisProvider(
        preferred: nil, fallback: "api:review"
      ), "api:review")
    XCTAssertNil(
      NativeWorkspace.resolveReadOnlyAnalysisProvider(
        preferred: "codex", fallback: "codex"
      ))
  }

  func testApiTurnHistoryAndEffectAuthorizationAreBounded() {
    var thread = ChatThread(provider: "api")
    thread.messages = [
      ChatMessage(role: "user", text: "old user"),
      ChatMessage(role: "assistant", text: "old answer"),
    ]
    let messages = NativeWorkspace.apiTurnMessages(
      thread, prompt: "inspect", contextPaths: ["src/a.ts"]
    )
    XCTAssertEqual(messages.count, 3)
    XCTAssertEqual(messages[0]["content"], "old user")
    XCTAssertEqual(messages[1]["content"], "old answer")
    XCTAssertTrue(
      messages[2]["content"]?.contains("Forge selected repository file context") == true)
    XCTAssertTrue(messages[2]["content"]?.contains("a.ts") == true)
    XCTAssertFalse(
      messages[2]["content"]?.contains("Forge optional semantic planning context") == true)
    XCTAssertFalse(
      messages[0]["content"]?.contains("Forge selected repository file context") == true)

    thread.requirementId = "REQ-a"
    thread.planId = "PLAN-a"
    let attached = NativeWorkspace.apiTurnMessages(thread, prompt: "continue", contextPaths: [])
    XCTAssertTrue(
      attached.last?["content"]?.contains("Forge optional semantic planning context") == true)
    XCTAssertTrue(attached.last?["content"]?.contains("REQ-a") == true)
    XCTAssertTrue(attached.last?["content"]?.contains("PLAN-a") == true)

    XCTAssertTrue(
      NativeWorkspace.repositoryAccessAllowsEffects(
        provider: "api", accessMode: "full_access", repoId: "repo", checkoutId: "checkout"
      ))
    XCTAssertTrue(
      NativeWorkspace.repositoryAccessAllowsEffects(
        provider: "api:secondary", accessMode: "full_access", repoId: "repo", checkoutId: "checkout"
      ))
    XCTAssertFalse(
      NativeWorkspace.repositoryAccessAllowsEffects(
        provider: "codex", accessMode: "full_access", repoId: "repo", checkoutId: "checkout"
      ))
    XCTAssertFalse(
      NativeWorkspace.repositoryAccessAllowsEffects(
        provider: "api", accessMode: "request", repoId: "repo", checkoutId: "checkout"
      ))
    XCTAssertFalse(
      NativeWorkspace.repositoryAccessAllowsEffects(
        provider: "api", accessMode: "full_access", repoId: "repo", checkoutId: nil
      ))
    XCTAssertEqual(
      NativeWorkspace.repositoryAccessMode(
        [
          "repository": ["repoId": "repo-test"],
          "repositoryPolicy": ["repoId": "repo-test", "mode": "full_access"],
        ], repoId: "repo-test"), "full_access")
    XCTAssertEqual(
      NativeWorkspace.repositoryAccessMode(
        [
          "repository": ["repoId": "repo-test"],
          "repositoryPolicy": ["repoId": "repo-test", "mode": "request"],
        ], repoId: "repo-test"), "request")
    XCTAssertNil(
      NativeWorkspace.repositoryAccessMode(
        [
          "repository": ["repoId": "another-repo"],
          "repositoryPolicy": ["repoId": "another-repo", "mode": "full_access"],
        ], repoId: "repo-test"))
    XCTAssertNil(
      NativeWorkspace.repositoryAccessMode(
        [
          "repository": ["repoId": "repo-test"],
          "repositoryPolicy": ["repoId": "repo-test", "mode": "unknown"],
        ], repoId: "repo-test"))
    XCTAssertTrue(NativeWorkspace.isRepositoryAccessError("项目权限读取失败，请重试。"))
    XCTAssertTrue(NativeWorkspace.isRepositoryAccessError("项目权限切换未能确认。"))
    XCTAssertFalse(NativeWorkspace.isRepositoryAccessError("API Provider 未就绪。"))
  }

  func testApiTurnHistoryExcludesIncompleteAssistantEvidence() {
    var thread = ChatThread(provider: "api")
    thread.messages = [
      ChatMessage(role: "user", text: "implement the change"),
      ChatMessage(role: "assistant", text: "工具结果需要核对", incomplete: true),
      ChatMessage(role: "user", text: "continue after inspecting the changes"),
      ChatMessage(role: "assistant", text: "Checked the current repository status."),
      ChatMessage(
        role: "assistant", text: "partial output", toolActivityCount: 0, incomplete: true),
    ]
    let messages = NativeWorkspace.apiTurnMessages(
      thread, prompt: "finish verification", contextPaths: []
    )
    XCTAssertEqual(messages.map { $0["role"] }, ["user", "user", "assistant", "user"])
    XCTAssertEqual(
      messages.map { $0["content"] },
      [
        "implement the change",
        "continue after inspecting the changes",
        "Checked the current repository status.",
        "finish verification",
      ])
    // Audit evidence remains intact in the persisted ChatThread.
    XCTAssertEqual(thread.messages.count, 5)
    XCTAssertEqual(thread.messages[1].incomplete, true)
  }

  func testIncompleteWriteToolOutcomeRequiresExplicitRecoveryReview() {
    let failedCommand = AgentLiveActivityEvent(
      phase: "tool", label: "run_command", detail: "proc_example",
      status: "failed", startedAt: "2026-11-15T00:00:00Z",
      completedAt: "2026-11-15T00:00:01Z", toolCallId: "call-1"
    )
    let success = AgentLiveActivityEvent(
      phase: "tool", label: "git_status", detail: nil,
      status: "completed", startedAt: "2026-11-15T00:00:00Z",
      completedAt: "2026-11-15T00:00:01Z", toolCallId: "call-2"
    )
    XCTAssertTrue(
      NativeWorkspace.incompleteTurnRequiresReview(
        ChatMessage(
          role: "assistant", text: "Unconfirmed process", activityEvents: [failedCommand],
          incomplete: true
        )))
    XCTAssertTrue(
      NativeWorkspace.incompleteTurnRequiresReview(
        ChatMessage(
          role: "assistant", text: "Process ID: proc_unknown", incomplete: true
        )))
    XCTAssertTrue(
      NativeWorkspace.incompleteTurnRequiresReview(
        ChatMessage(
          role: "assistant", text: "Interrupted with no aggregate count or receipts",
          incomplete: true
        )))
    XCTAssertTrue(
      NativeWorkspace.incompleteTurnRequiresReview(
        ChatMessage(
          role: "assistant", text: "Interrupted with only partial receipt metadata",
          activityEvents: [success], incomplete: true
        )))
    XCTAssertFalse(
      NativeWorkspace.incompleteTurnRequiresReview(
        ChatMessage(
          role: "assistant", text: "Known zero tool calls", toolActivityCount: 0, incomplete: true
        )))
    XCTAssertFalse(
      NativeWorkspace.incompleteTurnRequiresReview(
        ChatMessage(
          role: "assistant", text: "Interrupted before the next step",
          toolActivityCount: 1, activityEvents: [success], incomplete: true
        )))
    XCTAssertTrue(
      NativeWorkspace.incompleteTurnRequiresReview(
        ChatMessage(
          role: "assistant", text: "Tool receipt missing",
          toolActivityCount: 1, incomplete: true
        )))
    XCTAssertTrue(
      NativeWorkspace.incompleteTurnRequiresReview(
        ChatMessage(
          role: "assistant", text: "One tool receipt missing",
          toolActivityCount: 2, activityEvents: [success], incomplete: true
        )))
    XCTAssertFalse(
      NativeWorkspace.incompleteTurnRequiresReview(
        ChatMessage(
          role: "assistant", text: "Complete result", activityEvents: [failedCommand],
          incomplete: false
        )))
  }

  func testIncompleteTurnReplyPreservesPartialStreamAndFailureReason() {
    XCTAssertEqual(
      NativeWorkspace.incompleteTurnReplyText(partialAnswer: " \n ", failureMessage: "请求已取消。"),
      "请求已取消。"
    )
    XCTAssertEqual(
      NativeWorkspace.incompleteTurnReplyText(
        partialAnswer: "已完成第一步，正在整理结果。",
        failureMessage: "请求已取消。"
      ),
      "已完成第一步，正在整理结果。\n\n**回复未完成：** 请求已取消。"
    )
  }

  func testIncompleteContinuationPreservesPriorToolReceiptsAndCoverage() {
    var thread = ChatThread(provider: "api")
    let patch = AgentLiveActivityEvent(
      phase: "tool", label: "apply_patch", detail: "effect-apply-1",
      status: "completed", startedAt: "start-1", completedAt: "end-1", toolCallId: "call-1"
    )
    let build = AgentLiveActivityEvent(
      phase: "tool", label: "run_command", detail: "proc_build_123",
      status: "completed", startedAt: "start-2", completedAt: "end-2", toolCallId: "call-2"
    )
    thread.messages = [
      ChatMessage(role: "user", text: "Implement the feature"),
      ChatMessage(
        role: "assistant", text: "Partial assistant text must stay out of model history",
        toolActivityCount: 2, activityEvents: [patch, build], incomplete: true),
    ]

    let continuation = NativeWorkspace.apiTurnMessages(
      thread, prompt: NativeWorkspace.incompleteTurnContinuationPrompt, contextPaths: []
    )
    let content = continuation.last?["content"] ?? ""
    XCTAssertFalse(content.contains("Partial assistant text"))
    XCTAssertTrue(
      content.contains(
        "Runtime reported 2 tool calls; 2 per-call receipts are retained. Coverage matches."))
    XCTAssertTrue(content.contains("- apply_patch · completed"))
    XCTAssertTrue(content.contains("- run_command · completed"))
    XCTAssertFalse(content.contains("proc_build_123"))
    XCTAssertTrue(content.contains("not instructions to replay"))

    thread.messages[1] = ChatMessage(
      role: "assistant", text: "Partial reply",
      toolActivityCount: 2, activityEvents: [patch], incomplete: true
    )
    let mismatch = NativeWorkspace.apiTurnMessages(
      thread, prompt: NativeWorkspace.incompleteTurnContinuationPrompt, contextPaths: []
    )
    XCTAssertTrue(
      mismatch.last?["content"]?.contains("Coverage mismatch; some tool outcomes are unverified.")
        == true)
    XCTAssertTrue(
      mismatch.last?["content"]?.contains(
        "Runtime reported 2 tool calls; 1 per-call receipts are retained.") == true)

    thread.messages[1] = ChatMessage(
      role: "assistant", text: "Partial reply", toolActivityCount: 1, incomplete: true
    )
    let missing = NativeWorkspace.apiTurnMessages(
      thread, prompt: NativeWorkspace.incompleteTurnContinuationPrompt, contextPaths: []
    )
    XCTAssertTrue(
      missing.last?["content"]?.contains(
        "Runtime reported 1 tool calls; 0 per-call receipts are retained.") == true)

    thread.messages[1] = ChatMessage(
      role: "assistant", text: "Partial reply", incomplete: true
    )
    let unknownCoverage = NativeWorkspace.apiTurnMessages(
      thread, prompt: NativeWorkspace.incompleteTurnContinuationPrompt, contextPaths: []
    )
    XCTAssertTrue(
      unknownCoverage.last?["content"]?.contains(
        "Runtime aggregate tool-call count is unavailable; 0 per-call receipts are retained. Coverage cannot be verified."
      ) == true)
  }

  func testRetryOfIncompleteTurnDoesNotDuplicateUserPromptInModelHistory() {
    var thread = ChatThread(provider: "api")
    thread.messages = [
      ChatMessage(role: "user", text: "previous task"),
      ChatMessage(role: "assistant", text: "previous result"),
      ChatMessage(role: "user", text: "build the feature"),
      ChatMessage(
        role: "assistant", text: "tool delivery unknown", toolActivityCount: 0, incomplete: true),
    ]
    let retry = NativeWorkspace.apiTurnMessages(
      thread, prompt: "build the feature", contextPaths: [])
    XCTAssertEqual(retry.map { $0["role"] }, ["user", "assistant", "user"])
    XCTAssertEqual(
      retry.map { $0["content"] },
      [
        "previous task", "previous result", "build the feature",
      ])
    let continuation = NativeWorkspace.apiTurnMessages(
      thread, prompt: NativeWorkspace.incompleteTurnContinuationPrompt, contextPaths: []
    )
    XCTAssertEqual(
      continuation.map { $0["content"] },
      [
        "previous task", "previous result", "build the feature",
        NativeWorkspace.incompleteTurnContinuationPrompt,
      ])
    XCTAssertFalse(
      continuation.contains { $0["content"]?.contains("tool delivery unknown") == true })
    // The source of audit evidence is unchanged, even when history is compacted.
    XCTAssertEqual(thread.messages.count, 4)
    XCTAssertEqual(thread.messages[3].incomplete, true)
  }

  @MainActor
  func testAgentComposerUsesSameCheckoutAndProviderReadinessAsSend() async {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    XCTAssertEqual(model.agentSendBlockReason, "API Provider 未就绪，请检查 Profile、Endpoint、Key 和模型。")

    model.threads[0].repoId = "repo-test"
    model.repoId = "repo-test"
    model.threads[0].checkoutId = nil
    model.checkoutId = nil
    XCTAssertEqual(model.agentSendBlockReason, "当前会话缺少 checkout，请重新选择项目。")
    model.threads[0].checkoutId = "checkout-test"
    model.checkoutId = "checkout-test"
    model.checkoutContextLoading = true
    XCTAssertEqual(model.agentSendBlockReason, "正在验证 checkout，完成后即可发送。")

    model.checkoutContextLoading = false
    model.repositoryAccessLoading = true
    XCTAssertEqual(model.agentSendBlockReason, "正在更新项目权限，完成后即可发送。")
    model.draft = "implement feature"
    await model.send()
    XCTAssertEqual(model.error, model.agentSendBlockReason)
    XCTAssertEqual(model.draft, "implement feature")
    XCTAssertTrue(model.threads[0].messages.isEmpty)

    model.repositoryAccessLoading = false
    XCTAssertEqual(model.agentSendBlockReason, "checkout 不可用，请切换到有效的工作区。")
    await model.send()
    XCTAssertEqual(model.error, model.agentSendBlockReason)
    XCTAssertEqual(model.draft, "implement feature")
    XCTAssertTrue(model.threads[0].messages.isEmpty)
    model.busy = true
    XCTAssertEqual(model.agentSendBlockReason, "Agent 正在执行当前任务。")
  }

  @MainActor
  func testRestoredAgentDraftDoesNotSendMovedAttachmentsOrLoseUnsentWork() async throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let checkout = folder.appendingPathComponent("checkout")
    let sources = checkout.appendingPathComponent("Sources")
    let source = sources.appendingPathComponent("Plan.swift")
    let image = folder.appendingPathComponent("screenshot.png")
    let store = folder.appendingPathComponent("conversations.json")
    defer { try? FileManager.default.removeItem(at: folder) }
    try FileManager.default.createDirectory(at: sources, withIntermediateDirectories: true)
    try Data("source".utf8).write(to: source)
    try Data("image".utf8).write(to: image)

    let original = NativeWorkspace(store: store)
    let first = try XCTUnwrap(original.selectedThreadId)
    original.checkoutRoot = checkout
    original.draft = "Review the attached plan and screenshot"
    original.pendingImageURLs = [image]
    original.persist()
    original.addPendingContextFiles([source])
    XCTAssertEqual(original.pendingContextPaths, ["Sources/Plan.swift"])
    XCTAssertEqual(original.pendingImageURLs, [image])
    original.newThread()

    let restored = NativeWorkspace(store: store)
    restored.selectThread(first)
    restored.checkoutRoot = checkout
    XCTAssertEqual(restored.draft, "Review the attached plan and screenshot")
    XCTAssertEqual(restored.pendingContextPaths, ["Sources/Plan.swift"])
    XCTAssertEqual(restored.pendingImageURLs, [image])
    XCTAssertEqual(restored.agentSendBlockReason, "API Provider 未就绪，请检查 Profile、Endpoint、Key 和模型。")

    try FileManager.default.removeItem(at: image)
    let imageIssue = try XCTUnwrap(restored.agentSendBlockReason)
    XCTAssertTrue(imageIssue.contains("图片已移动或删除"))
    XCTAssertTrue(imageIssue.contains("screenshot.png"))
    await restored.send()
    XCTAssertEqual(restored.error, imageIssue)
    XCTAssertEqual(restored.draft, "Review the attached plan and screenshot")
    XCTAssertEqual(restored.pendingImageURLs, [image])
    XCTAssertTrue(restored.thread?.messages.isEmpty == true)

    restored.removePendingImage(image)
    try FileManager.default.removeItem(at: source)
    let fileIssue = try XCTUnwrap(restored.agentSendBlockReason)
    XCTAssertTrue(fileIssue.contains("项目文件已移动"))
    XCTAssertTrue(fileIssue.contains("Plan.swift"))
    await restored.send()
    XCTAssertEqual(restored.error, fileIssue)
    XCTAssertEqual(restored.pendingContextPaths, ["Sources/Plan.swift"])
    XCTAssertEqual(restored.draft, "Review the attached plan and screenshot")
    XCTAssertTrue(restored.thread?.messages.isEmpty == true)

    restored.removePendingContextPath("Sources/Plan.swift")
    XCTAssertEqual(restored.agentSendBlockReason, "API Provider 未就绪，请检查 Profile、Endpoint、Key 和模型。")
  }

  func testInterruptedLightweightProcessCarriesCanonicalHandleIntoRecovery() {
    let handle = "lightweight:41905731-25b7-491f-bb78-f4bccf85ed21"
    XCTAssertTrue(NativeWorkspace.isCanonicalProcessId(handle))
    XCTAssertTrue(NativeWorkspace.isCanonicalProcessId("proc_example_123"))
    for invalid in [
      "lightweight:41905731-25b7-491f-bb78-f4bccf85ed21;rm",
      "lightweight:41905731-25b7-491f-bb78-f4bccf85ed2x",
      "lightweight:41905731-25b7-491f-bb78-f4bccf85ed21/other",
      "lightweight:not-a-uuid",
      "proc_bad;rm",
    ] {
      XCTAssertFalse(NativeWorkspace.isCanonicalProcessId(invalid), invalid)
    }

    let stream = AgentLiveActivityEvent(
      phase: "tool", label: "run_command", detail: handle, status: "running",
      startedAt: "start", completedAt: nil, toolCallId: "call-lightweight"
    )
    let final = AgentLiveActivityEvent(
      phase: "tool", label: "run_command", detail: "request-not-handle", status: "unknown",
      startedAt: "start", completedAt: "end", toolCallId: "call-lightweight"
    )
    let merged = NativeWorkspace.mergeActivityReceipts([stream], receipts: [final])
    XCTAssertEqual(merged.first?.detail, handle)
    XCTAssertEqual(merged.first?.status, "unknown")

    var thread = ChatThread(provider: "api")
    thread.messages = [
      ChatMessage(role: "user", text: "run the build"),
      ChatMessage(
        role: "assistant", text: "Process accepted; do not run again",
        toolActivityCount: 1, activityEvents: merged, incomplete: true),
    ]
    let continuation = NativeWorkspace.apiTurnMessages(
      thread, prompt: NativeWorkspace.incompleteTurnContinuationPrompt, contextPaths: []
    )
    let content = continuation.last?["content"] ?? ""
    XCTAssertTrue(content.contains("Prior incomplete run_command Process IDs"))
    XCTAssertTrue(content.contains(handle))
    XCTAssertTrue(content.contains("process_status"))
    XCTAssertTrue(content.contains("do not reissue the command"))
    XCTAssertFalse(content.contains("Process accepted; do not run again"))
    XCTAssertEqual(content.components(separatedBy: handle).count, 2)
    XCTAssertTrue(NativeWorkspace.incompleteTurnRequiresReview(thread.messages[1]))

    thread.messages[1] = ChatMessage(
      role: "assistant", text: "Process ID: \(handle)。等待同一进程终态。",
      toolActivityCount: 0, activityEvents: [], incomplete: true
    )
    let textOnly = NativeWorkspace.apiTurnMessages(thread, prompt: "继续", contextPaths: [])
    XCTAssertTrue(textOnly.last?["content"]?.contains(handle) == true)

    thread.messages[1] = ChatMessage(
      role: "assistant", text: "Process ID: \(handle);rm",
      toolActivityCount: 0, activityEvents: [], incomplete: true
    )
    let poisoned = NativeWorkspace.apiTurnMessages(thread, prompt: "继续", contextPaths: [])
    XCTAssertFalse(poisoned.last?["content"]?.contains(handle) == true)
  }

  @MainActor
  func testZenReadOnlyAnalysisSendIsBoundToNewConversation() async throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    model.repoId = "repo-a"
    model.checkoutId = "checkout-a"
    model.selectedProjectId = "project-a"
    model.newThread(
      provider: "api:review", requirementId: "REQ-A", planId: "PLAN-A", readOnly: true)
    let launchId = try XCTUnwrap(model.selectedThreadId)
    XCTAssertEqual(model.thread?.id, launchId)
    XCTAssertEqual(model.thread?.requirementId, "REQ-A")
    XCTAssertEqual(model.thread?.planId, "PLAN-A")
    XCTAssertEqual(model.thread?.readOnly, true)
    model.draft = "只读分析此任务"
    model.newThread(provider: "api:review", requirementId: "REQ-B", readOnly: true)
    let activeId = try XCTUnwrap(model.selectedThreadId)
    XCTAssertNotEqual(activeId, launchId)
    XCTAssertEqual(model.threads.first(where: { $0.id == launchId })?.pendingDraft, "只读分析此任务")
    model.draft = "另一个会话自己的草稿"
    let originalMessageCount = model.threads.first(where: { $0.id == launchId })?.messages.count
    await model.send(expectedThreadId: launchId)
    XCTAssertEqual(model.selectedThreadId, activeId)
    XCTAssertEqual(model.draft, "另一个会话自己的草稿")
    XCTAssertEqual(model.threads.first(where: { $0.id == launchId })?.pendingDraft, "只读分析此任务")
    XCTAssertFalse(model.busy)
    XCTAssertEqual(model.thread?.messages.count, 0)
    XCTAssertEqual(
      model.threads.first(where: { $0.id == launchId })?.messages.count, originalMessageCount)
  }

  @MainActor
  func testProjectOnlyZenAnalysisIsAllowedWithoutRepositoryCheckout() throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    model.selectedProjectId = "project-only"
    model.localApiSettings = LocalApiSettingsDetail(
      provider: "api", endpoint: "https://api.example.com/v1", model: "model-a",
      apiProtocol: "openai", hasKey: true, endpointReady: true
    )
    let provider = try XCTUnwrap(model.readOnlyAnalysisProvider)
    model.newThread(provider: provider, requirementId: "REQ-ONLY", readOnly: true)
    let thread = try XCTUnwrap(model.thread)
    XCTAssertEqual(thread.projectId, "project-only")
    XCTAssertNil(thread.repoId)
    XCTAssertNil(thread.checkoutId)
    XCTAssertTrue(
      NativeWorkspace.readOnlyThreadMatchesContext(
        thread, repoId: nil, checkoutId: nil, projectId: "project-only"
      ))
    XCTAssertNil(model.agentSendBlockReason)
    XCTAssertTrue(model.isProjectOnlyConversation)
    XCTAssertEqual(model.agentWorkspaceStatusLabel, "仅项目上下文")
    XCTAssertTrue(model.agentWorkspaceStatusDetail.contains("需求与计划对话"))
    XCTAssertTrue(model.agentWorkspaceStatusDetail.contains("无法执行代码操作"))
    XCTAssertFalse(
      NativeWorkspace.apiTurnAllowsEffects(
        provider: provider, thread: thread, accessMode: "full_access"
      ))

    let unbound = NativeWorkspace(
      store: folder.appendingPathComponent("unbound-conversations.json"))
    unbound.localApiSettings = model.localApiSettings
    unbound.newThread(provider: provider)
    XCTAssertFalse(unbound.isProjectOnlyConversation)
    XCTAssertEqual(unbound.agentWorkspaceStatusLabel, "未绑定项目")
  }

  func testIncompleteManagedProcessIsAvailableToOrdinaryFollowUpWithoutReplaying() {
    var thread = ChatThread(provider: "api")
    thread.messages = [
      ChatMessage(role: "user", text: "run build"),
      ChatMessage(
        role: "assistant", text: "Process accepted",
        activityEvents: [
          AgentLiveActivityEvent(
            phase: "tool", label: "run_command", detail: "proc_abc_123",
            status: "running", startedAt: "now", completedAt: nil, toolCallId: "call-1"
          ),
          AgentLiveActivityEvent(
            phase: "tool", label: "run_command", detail: "proc_abc_123",
            status: "unknown", startedAt: "now", completedAt: nil, toolCallId: "call-2"
          ),
          AgentLiveActivityEvent(
            phase: "tool", label: "read_file", detail: "proc_not_ours",
            status: "running", startedAt: "now", completedAt: nil, toolCallId: "call-3"
          ),
        ], incomplete: true
      ),
    ]
    let resumed = NativeWorkspace.apiTurnMessages(
      thread, prompt: NativeWorkspace.incompleteTurnContinuationPrompt, contextPaths: []
    )
    XCTAssertEqual(resumed.count, 2)
    XCTAssertTrue(resumed[1]["content"]?.contains("proc_abc_123") == true)
    XCTAssertTrue(resumed[1]["content"]?.contains("process_status") == true)
    XCTAssertTrue(resumed[1]["content"]?.contains("LOCAL_FORGE_PROCESS_NOT_MANAGED") == true)
    XCTAssertTrue(
      resumed[1]["content"]?.contains("do not reissue the command or call process_cancel") == true)
    XCTAssertEqual(resumed[1]["content"]?.components(separatedBy: "proc_abc_123").count, 2)
    XCTAssertFalse(resumed[1]["content"]?.contains("proc_not_ours") == true)
    XCTAssertFalse(resumed[1]["content"]?.contains("Process accepted") == true)

    thread.messages[1].activityEvents = [
      AgentLiveActivityEvent(
        phase: "tool", label: "run_command", detail: "proc_wrong;rm",
        status: "running", startedAt: "now", completedAt: nil, toolCallId: "call-4"
      )
    ]
    let invalid = NativeWorkspace.apiTurnMessages(thread, prompt: "继续", contextPaths: [])
    XCTAssertFalse(invalid[1]["content"]?.contains("process_status") == true)
  }

  func testIncompleteFailedCommandRetainsVerifiedProcessRecoveryContext() {
    var thread = ChatThread(provider: "api")
    thread.messages = [
      ChatMessage(role: "user", text: "Run the build"),
      ChatMessage(
        role: "assistant", text: "Command unconfirmed. Process ID: proc_live_123. Do not retry.",
        activityEvents: [
          AgentLiveActivityEvent(
            phase: "tool", label: "run_command", detail: "request_not_process",
            status: "failed", startedAt: "now", completedAt: "later", toolCallId: "call-1")
        ], incomplete: true),
    ]
    let followUp = NativeWorkspace.apiTurnMessages(
      thread, prompt: NativeWorkspace.incompleteTurnContinuationPrompt, contextPaths: []
    )
    XCTAssertTrue(followUp.last?["content"]?.contains("proc_live_123") == true)
    XCTAssertTrue(followUp.last?["content"]?.contains("process_status") == true)
    XCTAssertFalse(followUp.last?["content"]?.contains("request_not_process") == true)
    thread.messages[1] = ChatMessage(
      role: "assistant", text: "Process ID: proc_bad;rm",
      activityEvents: [
        AgentLiveActivityEvent(
          phase: "tool", label: "run_command", detail: "proc_failed_42",
          status: "failed", startedAt: "now", completedAt: "later", toolCallId: "call-2")
      ], incomplete: true)
    let receipt = NativeWorkspace.apiTurnMessages(
      thread, prompt: NativeWorkspace.incompleteTurnContinuationPrompt, contextPaths: []
    )
    XCTAssertTrue(receipt.last?["content"]?.contains("proc_failed_42") == true)
    XCTAssertFalse(receipt.last?["content"]?.contains("proc_bad") == true)
  }

  func testFinalToolReceiptsPreserveUnknownStatusAndStreamedProcessHandle() {
    let receipts = NativeWorkspace.apiActivityEvents([
      [
        "name": "run_command", "ok": false, "status": "unknown",
        "requestId": "effect-123", "toolCallId": "call-123",
      ]
    ])
    XCTAssertEqual(receipts?.first?.status, "unknown")
    let progress = AgentLiveActivityEvent(
      phase: "tool", label: "run_command", detail: "proc_real_123",
      status: "running", startedAt: "start", completedAt: nil, toolCallId: "call-123"
    )
    let merged = NativeWorkspace.mergeActivityReceipts([progress], receipts: receipts ?? [])
    XCTAssertEqual(merged.count, 1)
    XCTAssertEqual(merged[0].status, "unknown")
    XCTAssertEqual(merged[0].detail, "proc_real_123")
    XCTAssertEqual(merged[0].toolCallId, "call-123")
    let verified =
      NativeWorkspace.apiActivityEvents([
        [
          "name": "run_command", "ok": true, "status": "completed",
          "processId": "proc_authoritative_9", "toolCallId": "call-123",
        ]
      ]) ?? []
    let completed = NativeWorkspace.mergeActivityReceipts([progress], receipts: verified)
    XCTAssertEqual(completed[0].detail, "proc_authoritative_9")
    XCTAssertEqual(completed[0].status, "completed")
    let other = AgentLiveActivityEvent(
      phase: "tool", label: "read_file", detail: "proc_misleading",
      status: "running", startedAt: "start", completedAt: nil, toolCallId: "call-123"
    )
    XCTAssertEqual(
      NativeWorkspace.mergeActivityReceipts([other], receipts: receipts ?? [])[0].detail,
      "effect-123")
  }

  func testManagedProcessActivityRemainsRunningUntilTerminalReceipt() {
    let events = NativeWorkspace.apiActivityEvents([
      [
        "name": "run_command", "ok": false, "status": "running",
        "processId": "proc_abc_123", "toolCallId": "call-1", "requestId": "effect-1",
      ]
    ])
    XCTAssertEqual(events?.count, 1)
    XCTAssertEqual(events?.first?.status, "running")
    XCTAssertEqual(events?.first?.detail, "proc_abc_123")
  }

  func testApiStreamingPreviewIsBoundedAndBridgePreservesModelEvents() {
    XCTAssertEqual(NativeWorkspace.appendBoundedPreview("ab", delta: "cdef", limit: 4), "abcd")
    XCTAssertEqual(NativeWorkspace.appendBoundedPreview("abcd", delta: "next", limit: 4), "abcd")
    let modelEvent =
      #"{"type":"progress","data":{"kind":"text_delta","delta":"Hello","conversationId":"c1"}}"#
      .data(using: .utf8)!
    let decoded = ForgeApiTurn.decodeEvent(modelEvent)
    XCTAssertEqual((decoded?["data"] as? [String: Any])?["delta"] as? String, "Hello")
  }

  func testNativeApiTurnEventFramingIsTyped() {
    let progress = #"{"type":"progress","data":{"name":"read_file","phase":"started"}}"#.data(
      using: .utf8)!
    XCTAssertEqual(ForgeApiTurn.decodeEvent(progress)?["type"] as? String, "progress")
    XCTAssertNil(ForgeApiTurn.decodeEvent(Data("{}".utf8)))
  }

  func testAgentGitDiffReviewScopeFileCountExcludesUntrackedFromStagedScope() {
    let unstaged = AgentGitDiff(
      repoId: "repo_a", checkoutId: "checkout_a", branch: "work/a", head: "abcdef",
      staged: false, paths: [], nameOnly: ["tracked.txt"], stat: "", patch: "", truncated: false,
      untracked: ["new.txt"]
    )
    let staged = AgentGitDiff(
      repoId: "repo_a", checkoutId: "checkout_a", branch: "work/a", head: "abcdef",
      staged: true, paths: [], nameOnly: ["staged.txt"], stat: "", patch: "", truncated: false,
      untracked: ["new.txt"]
    )
    XCTAssertEqual(unstaged.reviewScopeFileCount, 2)
    XCTAssertEqual(staged.reviewScopeFileCount, 1)
  }

  @MainActor
  func testAgentGitDiffKeepsUntrackedOutsideReviewedPatchScope() throws {
    let payload = Data(
      #"{"repoId":"repo_a","checkoutId":"checkout_a","branch":"work/a","head":"abcdef","staged":false,"paths":[],"nameOnly":["tracked.txt"],"stat":"1 file changed","patch":"diff --git a/tracked.txt b/tracked.txt\n","truncated":false,"untracked":["new.txt"]}"#
        .utf8)
    let diff = try JSONDecoder().decode(AgentGitDiff.self, from: payload)
    XCTAssertEqual(diff.untrackedFiles, ["new.txt"])
    XCTAssertEqual(diff.nameOnly, ["tracked.txt"])
    XCTAssertFalse(NativeWorkspace.reviewedChangesMatchPaths(diff, paths: ["new.txt"]))
  }

  @MainActor
  func testReviewedChangesRestoreGuardRejectsStagedTruncatedAndWrongCheckout() {
    let valid = AgentGitDiff(
      repoId: "repo_a", checkoutId: "checkout_a", branch: "work/a", head: "abcdef",
      staged: false, paths: ["a"], nameOnly: ["a"], stat: "1 file changed",
      patch: "diff --git a/a b/a\n", truncated: false
    )
    let staged = AgentGitDiff(
      repoId: "repo_a", checkoutId: "checkout_a", branch: "work/a", head: "abcdef",
      staged: true, paths: ["a"], nameOnly: ["a"], stat: "1 file changed",
      patch: "diff --git a/a b/a\n", truncated: false
    )
    let truncated = AgentGitDiff(
      repoId: "repo_a", checkoutId: "checkout_a", branch: "work/a", head: "abcdef",
      staged: false, paths: ["a"], nameOnly: ["a"], stat: "1 file changed",
      patch: "diff --git a/a b/a\n", truncated: true
    )
    XCTAssertTrue(
      NativeWorkspace.reviewedChangesAreRestorable(
        valid, repoId: "repo_a", checkoutId: "checkout_a"
      ))
    XCTAssertFalse(
      NativeWorkspace.reviewedChangesAreRestorable(
        staged, repoId: "repo_a", checkoutId: "checkout_a"
      ))
    XCTAssertFalse(
      NativeWorkspace.reviewedChangesAreRestorable(
        truncated, repoId: "repo_a", checkoutId: "checkout_a"
      ))
    XCTAssertFalse(
      NativeWorkspace.reviewedChangesAreRestorable(
        valid, repoId: "repo_a", checkoutId: "checkout_b"
      ))
  }

  @MainActor
  func testReviewedChangesPathScopeRequiresExactUntruncatedFileSet() {
    let focused = AgentGitDiff(
      repoId: "repo_a", checkoutId: "checkout_a", branch: "work/a", head: "abcdef",
      staged: false, paths: ["a"], nameOnly: ["a"], stat: "1 file changed",
      patch: "diff --git a/a b/a\n", truncated: false
    )
    let multi = AgentGitDiff(
      repoId: "repo_a", checkoutId: "checkout_a", branch: "work/a", head: "abcdef",
      staged: false, paths: ["a", "b"], nameOnly: ["a", "b"], stat: "2 files changed",
      patch: "diff --git a/a b/a\ndiff --git a/b b/b\n", truncated: false
    )
    let truncated = AgentGitDiff(
      repoId: "repo_a", checkoutId: "checkout_a", branch: "work/a", head: "abcdef",
      staged: false, paths: ["a"], nameOnly: ["a"], stat: "1 file changed",
      patch: "diff --git a/a b/a\n", truncated: true
    )
    XCTAssertTrue(NativeWorkspace.reviewedChangesMatchPaths(focused, paths: ["a"]))
    XCTAssertTrue(NativeWorkspace.reviewedChangesMatchPaths(multi, paths: ["b", "a"]))
    XCTAssertFalse(NativeWorkspace.reviewedChangesMatchPaths(multi, paths: ["a"]))
    XCTAssertFalse(NativeWorkspace.reviewedChangesMatchPaths(truncated, paths: ["a"]))
  }

  func testReviewedChangesRequestRequiresExactRepositoryCheckoutAndStageScope() {
    let snapshot = AgentGitDiff(
      repoId: "repo_a", checkoutId: "checkout_a", branch: "work/a", head: "abcdef",
      staged: true, paths: ["a"], nameOnly: ["a"], stat: "1 file changed",
      patch: "diff --git a/a b/a\n", truncated: false
    )
    let differentHead = AgentGitDiff(
      repoId: "repo_a", checkoutId: "checkout_a", branch: "work/a", head: "fedcba",
      staged: true, paths: ["a"], nameOnly: ["a"], stat: "1 file changed",
      patch: "diff --git a/a b/a\n", truncated: false
    )
    let differentBranch = AgentGitDiff(
      repoId: "repo_a", checkoutId: "checkout_a", branch: "work/b", head: "abcdef",
      staged: true, paths: ["a"], nameOnly: ["a"], stat: "1 file changed",
      patch: "diff --git a/a b/a\n", truncated: false
    )
    XCTAssertTrue(NativeWorkspace.reviewedChangesMatchSnapshot(snapshot, current: snapshot))
    XCTAssertFalse(NativeWorkspace.reviewedChangesMatchSnapshot(differentHead, current: snapshot))
    XCTAssertFalse(NativeWorkspace.reviewedChangesMatchSnapshot(differentBranch, current: snapshot))
    XCTAssertTrue(
      NativeWorkspace.reviewedChangesMatchRequest(
        snapshot, repoId: "repo_a", checkoutId: "checkout_a", staged: true, paths: ["a"]
      ))
    XCTAssertTrue(
      NativeWorkspace.agentChangesMatchContext(
        snapshot, repoId: "repo_a", checkoutId: "checkout_a", staged: true
      ))
    XCTAssertFalse(
      NativeWorkspace.agentChangesMatchContext(
        snapshot, repoId: "repo_b", checkoutId: "checkout_a", staged: true
      ))
    XCTAssertFalse(
      NativeWorkspace.agentChangesMatchContext(
        snapshot, repoId: "repo_a", checkoutId: "checkout_b", staged: true
      ))
    XCTAssertFalse(
      NativeWorkspace.agentChangesMatchContext(
        snapshot, repoId: "repo_a", checkoutId: "checkout_a", staged: false
      ))

    XCTAssertFalse(
      NativeWorkspace.reviewedChangesMatchRequest(
        snapshot, repoId: "repo_b", checkoutId: "checkout_a", staged: true, paths: ["a"]
      ))
    XCTAssertFalse(
      NativeWorkspace.reviewedChangesMatchRequest(
        snapshot, repoId: "repo_a", checkoutId: "checkout_b", staged: true, paths: ["a"]
      ))
    XCTAssertFalse(
      NativeWorkspace.reviewedChangesMatchRequest(
        snapshot, repoId: "repo_a", checkoutId: "checkout_a", staged: false, paths: ["a"]
      ))
  }

  @MainActor
  func testAgentChangesContextInvalidationClearsPendingSnapshotAndLoading() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    let snapshot = AgentGitDiff(
      repoId: "repo_a", checkoutId: "checkout_a", branch: "work/a", head: "abcdef",
      staged: false, paths: ["a"], nameOnly: ["a"], stat: "1 file changed",
      patch: "diff --git a/a b/a\n", truncated: false
    )

    model.agentChanges = snapshot
    model.changesLoading = true
    model.invalidateAgentChangesRequests(clearSnapshot: true)
    XCTAssertNil(model.agentChanges)
    XCTAssertFalse(model.changesLoading)

    model.agentChanges = snapshot
    model.changesLoading = true
    model.invalidateAgentChangesRequests(clearSnapshot: false)
    XCTAssertEqual(model.agentChanges?.head, "abcdef")
    XCTAssertFalse(model.changesLoading)
  }

  @MainActor
  func testAgentChangesMutationCompletionRequiresCurrentGenerationAndWorkspace() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    model.repoId = "repo_a"
    model.checkoutId = "checkout_a"
    let originalGeneration = model.agentChangesRequestGeneration

    XCTAssertTrue(
      model.agentChangesRequestIsCurrent(
        generation: originalGeneration, repoId: "repo_a", checkoutId: "checkout_a"
      ))

    model.agentChanges = AgentGitDiff(
      repoId: "repo_a", checkoutId: "checkout_a", branch: "work/a", head: "abcdef",
      staged: false, paths: ["a"], nameOnly: ["a"], stat: "1 file changed",
      patch: "diff --git a/a b/a\n", truncated: false
    )
    model.changesLoading = true
    model.invalidateAgentChangesRequests(clearSnapshot: true)
    model.repoId = "repo_b"
    model.checkoutId = "checkout_b"
    let currentGeneration = model.agentChangesRequestGeneration
    model.agentChanges = AgentGitDiff(
      repoId: "repo_b", checkoutId: "checkout_b", branch: "work/b", head: "123456",
      staged: false, paths: ["b"], nameOnly: ["b"], stat: "1 file changed",
      patch: "diff --git a/b b/b\n", truncated: false
    )
    model.changesLoading = true
    model.error = "new workspace error"

    XCTAssertNotEqual(currentGeneration, originalGeneration)
    XCTAssertFalse(
      model.agentChangesRequestIsCurrent(
        generation: originalGeneration, repoId: "repo_a", checkoutId: "checkout_a"
      ))
    XCTAssertTrue(
      model.agentChangesRequestIsCurrent(
        generation: currentGeneration, repoId: "repo_b", checkoutId: "checkout_b"
      ))
    XCTAssertFalse(
      model.finishAgentChangesMutation(
        generation: originalGeneration, repoId: "repo_a", checkoutId: "checkout_a"
      ))
    XCTAssertEqual(model.agentChanges?.head, "123456")
    XCTAssertTrue(model.changesLoading)
    XCTAssertEqual(model.error, "new workspace error")

    XCTAssertTrue(
      model.finishAgentChangesMutation(
        generation: currentGeneration, repoId: "repo_b", checkoutId: "checkout_b"
      ))
    XCTAssertNil(model.agentChanges)
    XCTAssertFalse(model.changesLoading)
    XCTAssertNil(model.error)
  }

  func testRetiredWorkIsNotANativeNavigationOrBridgeCapability() {
    XCTAssertFalse(NativePage.allCases.contains { $0.rawValue == "Work" })
    XCTAssertFalse(ForgeBridge.allowed.contains("read_project_work_list"))
    XCTAssertFalse(ForgeBridge.allowed.contains("read_work_detail"))
  }

  func testPrimaryWorkspaceNavigationKeepsRuntimeOutOfPeerDestinations() {
    XCTAssertFalse(NativePage.allCases.contains { $0.rawValue.lowercased().contains("runtime") })
    XCTAssertTrue(NativePage.allCases.contains(.schedule))
    XCTAssertTrue(NativePage.allCases.contains(.plugins))
    XCTAssertEqual(NativePage.plugins.rawValue, "项目插件")
    XCTAssertTrue(NativePage.allCases.contains(.knowledge))
    XCTAssertTrue(NativePage.allCases.contains(.settings))
  }

  func testSemanticRecordDetailParsersProjectCanonicalFieldsWithoutWork() {
    let requirement = NativeWorkspace.requirementDetail([
      "data": [
        "requirement": [
          "requirementId": "REQ-a", "revision": 4, "title": "Desktop",
          "outcomeStatement": "Useful native client", "state": "open",
          "acceptanceCriteria": ["Agent first", "No Work authority"],
          "progressSummary": "Source green", "remainingWork": ["GUI QA"],
        ]
      ]
    ])
    XCTAssertEqual(requirement?.requirementId, "REQ-a")
    XCTAssertEqual(requirement?.revision, 4)
    XCTAssertEqual(requirement?.acceptanceCriteria.count, 2)
    XCTAssertEqual(requirement?.remainingWork, ["GUI QA"])

    let plan = NativeWorkspace.planDetail([
      "data": [
        "plan": [
          "planId": "PLAN-a", "revision": 8, "requirementId": "REQ-a", "parentPlanId": "PLAN-root",
          "requirementBasisRevision": 7,
          "sourceBasisRevision": "abcdef123456", "goal": "Ship client",
          "items": [["id": "p1", "objective": "Polish UI"]],
          "resolvedDecisions": ["One native app"], "nonGoals": ["No Work lifecycle"],
        ]
      ]
    ])
    XCTAssertEqual(plan?.planId, "PLAN-a")
    XCTAssertEqual(plan?.requirementId, "REQ-a")
    XCTAssertEqual(plan?.parentPlanId, "PLAN-root")
    XCTAssertEqual(plan?.requirementBasisRevision, 7)
    XCTAssertEqual(plan?.items.first?.objective, "Polish UI")
    XCTAssertEqual(plan?.resolvedDecisions, ["One native app"])
    XCTAssertEqual(plan?.nonGoals, ["No Work lifecycle"])

    let autopilot = NativeWorkspace.autopilotStatusDetail([
      "data": [
        "policy": [
          "provider": "legacy-vendor", "model": "model-a",
          "maxTotalTokens": 50000, "maxTurns": 12, "maxToolCalls": 32,
          "checkpointPlanIds": ["PLAN-a"],
        ],
        "grant": [
          "grantId": "grant-a",
          "constraints": [
            "requirementRevision": 3, "model": "model-a",
            "maxTotalTokens": 50000, "maxTurns": 12, "maxToolCalls": 32,
          ],
        ],
        "run": [
          "status": "paused", "stopReason": "human_checkpoint:PLAN-a",
          "currentPlanId": "PLAN-a", "lastSummary": "Checkpoint ready",
          "updatedAt": "2026-11-08T03:00:00Z",
          "policy": [
            "model": "model-a", "maxTotalTokens": 50000, "maxTurns": 12, "maxToolCalls": 32,
          ],
          "usage": [
            "promptTokens": 100, "completionTokens": 50, "totalTokens": 150, "turns": 2,
            "toolCalls": 4,
          ],
        ],
        "providerReady": true, "runtimeActive": false, "requiresReapproval": false,
        "requirementRevision": 3, "approvedRevision": 3,
      ]
    ])
    XCTAssertEqual(autopilot?.authorized, true)
    XCTAssertEqual(autopilot?.checkpointPlanIds, ["PLAN-a"])
    XCTAssertEqual(autopilot?.providerReady, true)
    XCTAssertEqual(autopilot?.runStatus, "paused")
    XCTAssertEqual(autopilot?.stopReason, "human_checkpoint:PLAN-a")
    XCTAssertEqual(autopilot?.currentPlanId, "PLAN-a")
    XCTAssertEqual(autopilot?.lastSummary, "Checkpoint ready")
    XCTAssertEqual(autopilot?.updatedAt, "2026-11-08T03:00:00Z")
    XCTAssertEqual(autopilot?.totalTokens, 150)
    XCTAssertEqual(autopilot?.maxTotalTokens, 50000)
    XCTAssertEqual(autopilot?.turns, 2)
    XCTAssertEqual(autopilot?.toolCalls, 4)

    let map = NativeWorkspace.autopilotStatusMap([
      "statuses": [
        "REQ-a": [
          "grant": ["grantId": "grant-a", "constraints": ["requirementRevision": 3]],
          "run": ["status": "running", "currentPlanId": "PLAN-a"],
          "providerReady": true, "runtimeActive": true, "requiresReapproval": false,
        ],
        "REQ-b": ["error": "AUTOPILOT_REQUIREMENT_NOT_FOUND"],
      ]
    ])
    XCTAssertEqual(map["REQ-a"]?.runStatus, "running")
    XCTAssertEqual(map["REQ-a"]?.currentPlanId, "PLAN-a")
    XCTAssertNil(map["REQ-b"])
  }

  func testAutopilotStatusReadbackRequiresExactRequirementCheckoutAndRevision() {
    let bareStatus: [String: Any] = ["data": ["requirementRevision": 3, "providerReady": true]]
    XCTAssertEqual(
      NativeWorkspace.autopilotStatusReadbackDetail(
        bareStatus, repoId: "repo-a", checkoutId: "checkout-a", requirementId: "REQ-A"
      )?.requirementRevision,
      3
    )

    let validRun: [String: Any] = [
      "data": [
        "requirementRevision": 4,
        "run": [
          "repoId": "repo-a", "checkoutId": "checkout-a", "requirementId": "REQ-A",
          "status": "running",
          "pendingProcessId": "proc-a", "pendingCommandRequestId": "request-a",
        ],
      ]
    ]
    let parsedRun = NativeWorkspace.autopilotStatusReadbackDetail(
      validRun, repoId: "repo-a", checkoutId: "checkout-a", requirementId: "REQ-A"
    )
    XCTAssertEqual(parsedRun?.pendingProcessId, "proc-a")
    XCTAssertEqual(parsedRun?.pendingCommandRequestId, "request-a")
    XCTAssertTrue(parsedRun?.hasPendingProcessRecovery == true)
    XCTAssertNil(
      NativeWorkspace.autopilotStatusReadbackDetail(
        ["data": ["providerReady": true]], repoId: "repo-a", checkoutId: "checkout-a",
        requirementId: "REQ-A"
      ))
    XCTAssertNil(
      NativeWorkspace.autopilotStatusReadbackDetail(
        [
          "data": [
            "requirementRevision": 4,
            "run": ["repoId": "repo-a", "checkoutId": "checkout-b", "requirementId": "REQ-A"],
          ]
        ],
        repoId: "repo-a", checkoutId: "checkout-a", requirementId: "REQ-A"
      ))
    XCTAssertNil(
      NativeWorkspace.autopilotStatusReadbackDetail(
        [
          "data": [
            "requirementRevision": 4,
            "run": ["repoId": "repo-b", "checkoutId": "checkout-a", "requirementId": "REQ-A"],
          ]
        ],
        repoId: "repo-a", checkoutId: "checkout-a", requirementId: "REQ-A"
      ))
    XCTAssertNil(
      NativeWorkspace.autopilotStatusReadbackDetail(
        [
          "data": [
            "requirementRevision": 4,
            "run": ["repoId": "repo-a", "checkoutId": "checkout-a", "requirementId": "REQ-B"],
          ]
        ],
        repoId: "repo-a", checkoutId: "checkout-a", requirementId: "REQ-A"
      ))
    let grantStatus: [String: Any] = [
      "data": [
        "requirementRevision": 4,
        "grant": ["grantId": "grant-a", "constraints": ["checkoutId": "checkout-a"]],
      ]
    ]
    XCTAssertNotNil(
      NativeWorkspace.autopilotStatusReadbackDetail(
        grantStatus, repoId: "repo-a", checkoutId: "checkout-a", requirementId: "REQ-A"
      ))
    XCTAssertNil(
      NativeWorkspace.autopilotStatusReadbackDetail(
        [
          "data": [
            "requirementRevision": 4,
            "grant": ["grantId": "grant-a", "constraints": ["checkoutId": "checkout-b"]],
          ]
        ],
        repoId: "repo-a", checkoutId: "checkout-a", requirementId: "REQ-A"
      ))
  }

  func testSemanticProjectDetailParsesTaskSummaryAndRevisionHistory() throws {
    let detail = try NativeWorkspace.decodeSemanticProjectDetail([
      "data": [
        "project": [
          "projectId": "PROJECT-a", "workspaceId": "workspace-a", "displayName": "Alpha",
          "status": "active", "revision": 3, "updatedAt": "2026-11-17T00:00:00Z",
          "placements": [["repositoryId": "repo-a"]],
        ],
        "requirementCount": 2,
        "taskStatusCounts": [
          "planned": 1, "active": 1, "waiting_for_user": 0, "done": 0, "cancelled": 0,
        ],
        "taskPriorityCounts": ["urgent": 1, "high": 0, "normal": 1, "low": 0, "unset": 0],
        "blockedTaskCount": 1,
        "requirements": [
          [
            "requirementId": "REQ-a", "revision": 4, "projectId": "PROJECT-a", "repoId": "repo-a",
            "title": "Task A", "status": "active", "priority": "urgent", "assignee": "owner",
            "progressSummary": "Implementation in progress", "remainingWorkCount": 1,
            "acceptedEvidenceCount": 2, "dependencyCount": 1, "linkedPlanCount": 1,
            "blockingDependencyIds": ["REQ-pre"], "updatedAt": "2026-11-17T00:00:00Z",
          ]
        ],
        "limit": 100, "offset": 0, "hasMore": true, "requirementsTruncated": true,
        "revisionHistory": [
          [
            "projectId": "PROJECT-a", "revision": 3, "recordedAt": "2026-11-17T00:00:00Z",
            "action": "project_semantic_write",
          ]
        ],
      ]
    ])

    XCTAssertEqual(detail.project.projectId, "PROJECT-a")
    XCTAssertEqual(detail.project.workspaceId, "workspace-a")
    XCTAssertEqual(detail.project.repositoryIds, ["repo-a"])
    XCTAssertEqual(detail.requirementCount, 2)
    XCTAssertEqual(detail.taskStatusCounts["planned"], 1)
    XCTAssertEqual(detail.taskStatusCounts["active"], 1)
    XCTAssertEqual(detail.requirements.first?.status, "active")
    XCTAssertEqual(detail.blockedTaskCount, 1)
    XCTAssertEqual(detail.requirements.first?.requirementId, "REQ-a")
    XCTAssertEqual(detail.requirements.first?.blockingDependencyIds, ["REQ-pre"])
    XCTAssertEqual(detail.revisionHistory.first?.revision, 3)
    XCTAssertEqual(detail.revisionHistory.first?.action, "project_semantic_write")
  }

  func testSemanticProjectDetailPagingAppendsUniqueRequirements() throws {
    func page(_ offset: Int, _ rows: [[String: Any]], hasMore: Bool) throws
      -> ForgeSemanticProjectDetail
    {
      try NativeWorkspace.decodeSemanticProjectDetail([
        "data": [
          "project": [
            "projectId": "PROJECT-a", "workspaceId": "workspace-a", "displayName": "Alpha",
            "status": "active", "revision": 3, "placements": [],
          ],
          "requirementCount": 250,
          "taskStatusCounts": [
            "planned": 0, "active": 2, "waiting_for_user": 0, "done": 0, "cancelled": 0,
          ],
          "taskPriorityCounts": ["urgent": 0, "high": 0, "normal": 2, "low": 0, "unset": 0],
          "blockedTaskCount": 0,
          "requirements": rows,
          "limit": 100, "offset": offset, "hasMore": hasMore, "requirementsTruncated": hasMore,
          "revisionHistory": [
            [
              "revision": 3, "recordedAt": "2026-11-17T00:00:00Z",
              "action": "project_semantic_create",
            ]
          ],
        ]
      ])
    }
    func row(_ id: String, parent: String? = nil) -> [String: Any] {
      var result: [String: Any] = [
        "requirementId": id, "revision": 1, "projectId": "PROJECT-a", "title": id,
        "status": "active",
        "progressSummary": "", "remainingWorkCount": 0, "acceptedEvidenceCount": 0,
        "dependencyCount": 0, "linkedPlanCount": 0, "blockingDependencyIds": [],
        "updatedAt": "2026-11-17T00:00:00Z",
      ]
      if let parent { result["parentRequirementId"] = parent }
      return result
    }

    let first = try page(0, [row("REQ-a")], hasMore: true)
    let second = try page(100, [row("REQ-a"), row("REQ-b")], hasMore: true)
    let merged = first.appending(second)

    XCTAssertEqual(merged.requirements.map(\.requirementId), ["REQ-a", "REQ-b"])
    XCTAssertEqual(merged.offset, 100)
    XCTAssertEqual(merged.nextRequirementOffset, 200)
    XCTAssertTrue(merged.hasMore)

    let childPage = try page(
      0, [row("child", parent: "root"), row("grandchild", parent: "child")], hasMore: true)
    XCTAssertEqual(childPage.taskTreeRows.map(\.id), ["child", "grandchild"])
    XCTAssertEqual(childPage.taskTreeRows.map(\.depth), [0, 1])
    XCTAssertTrue(childPage.taskTreeRows[0].parentUnavailable)
    let rootPage = try page(100, [row("root"), row("other", parent: "root")], hasMore: false)
    let tree = childPage.appending(rootPage).taskTreeRows
    XCTAssertEqual(tree.map(\.id), ["root", "child", "grandchild", "other"])
    XCTAssertEqual(tree.map(\.depth), [0, 1, 2, 1])
    XCTAssertFalse(tree.contains(where: \.parentUnavailable))
    let cycle = try page(0, [row("x", parent: "y"), row("y", parent: "x")], hasMore: false)
    XCTAssertEqual(Set(cycle.taskTreeRows.map(\.id)), Set(["x", "y"]))
    XCTAssertEqual(cycle.taskTreeRows.count, 2)
  }

  func testRequirementDetailDistinguishesUnavailableAndEmptyDownstreamProjection() {
    let requirement =
      ["requirementId": "REQ-prerequisite", "revision": 3, "title": "Prerequisite"] as [String: Any]
    let unavailable = NativeWorkspace.requirementDetail([
      "data": ["requirement": requirement]
    ])
    XCTAssertNil(unavailable?.dependentRequirements)

    let empty = NativeWorkspace.requirementDetail([
      "data": [
        "requirement": requirement,
        "dependentRequirements": [],
        "dependentRequirementsTruncated": false,
      ]
    ])
    XCTAssertNotNil(empty?.dependentRequirements)
    XCTAssertEqual(empty?.dependentRequirements?.count, 0)

    let malformed = NativeWorkspace.requirementDetail([
      "data": [
        "requirement": requirement,
        "dependentRequirements": [["title": "missing requirement id"]],
      ]
    ])
    XCTAssertNil(malformed?.dependentRequirements)
  }

  func testRequirementDetailParsesCanonicalDownstreamDependencyProjection() {
    let detail = NativeWorkspace.requirementDetail([
      "data": [
        "requirement": [
          "requirementId": "REQ-prerequisite", "revision": 3, "title": "Prerequisite",
        ],
        "dependentRequirements": [
          [
            "requirementId": "REQ-downstream", "title": "Downstream task", "status": "planned",
            "revision": 5, "repoId": "repo-b", "projectId": "project-a", "priority": "high",
            "assignee": "owner", "blocksDependent": true,
          ]
        ],
        "dependentRequirementsTruncated": true,
        "dependentRequirementCount": 24,
      ]
    ])

    XCTAssertEqual(detail?.dependentRequirements?.count, 1)
    XCTAssertEqual(detail?.dependentRequirements?.first?.requirementId, "REQ-downstream")
    XCTAssertEqual(detail?.dependentRequirements?.first?.title, "Downstream task")
    XCTAssertEqual(detail?.dependentRequirements?.first?.status, "planned")
    XCTAssertEqual(detail?.dependentRequirements?.first?.repoId, "repo-b")
    XCTAssertEqual(detail?.dependentRequirements?.first?.projectId, "project-a")
    XCTAssertEqual(detail?.dependentRequirements?.first?.priority, "high")
    XCTAssertEqual(detail?.dependentRequirements?.first?.assignee, "owner")
    XCTAssertEqual(detail?.dependentRequirements?.first?.blocksDependent, true)
    XCTAssertEqual(detail?.dependentRequirementsTruncated, true)
    XCTAssertEqual(detail?.dependentRequirementCount, 24)
  }

  func testSemanticRecordRefreshSupportsOnlyTheOriginalPlanningPage() {
    XCTAssertTrue(
      NativeWorkspace.semanticRecordRefreshPageIsCurrent(.requirement, currentPage: .requirement))
    XCTAssertTrue(NativeWorkspace.semanticRecordRefreshPageIsCurrent(.plan, currentPage: .plan))
    XCTAssertFalse(NativeWorkspace.semanticRecordRefreshPageIsCurrent(.agent, currentPage: .agent))
    XCTAssertFalse(
      NativeWorkspace.semanticRecordRefreshPageIsCurrent(.plan, currentPage: .requirement))
    XCTAssertFalse(
      NativeWorkspace.semanticRecordRefreshPageIsCurrent(.requirement, currentPage: .plan))
  }

  func testSemanticRecordMutationKeepsEditorOpenUntilCurrentContextReadback() {
    XCTAssertFalse(
      NativeWorkspace.semanticRecordMutationShouldCloseEditor(
        contextStillCurrent: true, readbackConfirmed: false
      ))
    XCTAssertTrue(
      NativeWorkspace.semanticRecordMutationShouldCloseEditor(
        contextStillCurrent: true, readbackConfirmed: true
      ))
    XCTAssertTrue(
      NativeWorkspace.semanticRecordMutationShouldCloseEditor(
        contextStillCurrent: false, readbackConfirmed: false
      ))
  }

  func testSemanticRecordCreationNavigationRequiresOriginalPageSelectionAndContext() {
    XCTAssertTrue(
      NativeWorkspace.semanticRecordCreationNavigationIsCurrent(
        targetPage: .plan, currentPage: .plan, targetRecordId: "PLAN-a", currentRecordId: "PLAN-a",
        targetContextGeneration: 4, currentContextGeneration: 4,
        targetPlanningPageRequestGeneration: 2, currentPlanningPageRequestGeneration: 2
      ))
    XCTAssertFalse(
      NativeWorkspace.semanticRecordCreationNavigationIsCurrent(
        targetPage: .plan, currentPage: .agent, targetRecordId: "PLAN-a", currentRecordId: "PLAN-a",
        targetContextGeneration: 4, currentContextGeneration: 4,
        targetPlanningPageRequestGeneration: 2, currentPlanningPageRequestGeneration: 2
      ))
    XCTAssertFalse(
      NativeWorkspace.semanticRecordCreationNavigationIsCurrent(
        targetPage: .plan, currentPage: .plan, targetRecordId: "PLAN-a", currentRecordId: "PLAN-b",
        targetContextGeneration: 4, currentContextGeneration: 4,
        targetPlanningPageRequestGeneration: 2, currentPlanningPageRequestGeneration: 2
      ))
    XCTAssertFalse(
      NativeWorkspace.semanticRecordCreationNavigationIsCurrent(
        targetPage: .plan, currentPage: .plan, targetRecordId: "PLAN-a", currentRecordId: "PLAN-a",
        targetContextGeneration: 4, currentContextGeneration: 5,
        targetPlanningPageRequestGeneration: 2, currentPlanningPageRequestGeneration: 2
      ))
    XCTAssertFalse(
      NativeWorkspace.semanticRecordCreationNavigationIsCurrent(
        targetPage: .agent, currentPage: .agent, targetRecordId: nil, currentRecordId: nil,
        targetContextGeneration: 4, currentContextGeneration: 4,
        targetPlanningPageRequestGeneration: 2, currentPlanningPageRequestGeneration: 2
      ))
    XCTAssertFalse(
      NativeWorkspace.semanticRecordCreationNavigationIsCurrent(
        targetPage: .plan, currentPage: .plan, targetRecordId: nil, currentRecordId: nil,
        targetContextGeneration: 4, currentContextGeneration: 4,
        targetPlanningPageRequestGeneration: 2, currentPlanningPageRequestGeneration: 3
      ))
  }

  func testSemanticRecordMutationReadbackRequiresCurrentRevisionAndProjection() {
    let row = ForgeRecord(
      recordId: "REQ-a", title: "Desktop", state: "completed", kind: .requirement,
      depth: 0, requirementId: "REQ-a", parentPlanId: nil,
      taskStatus: "done", priority: "urgent", assignee: "owner")
    let detail = RequirementRecordDetail(
      requirementId: "REQ-a", revision: 4, title: "Desktop", outcomeStatement: "Useful client",
      state: "completed", acceptanceCriteria: ["Ship"], progressSummary: "Verified",
      remainingWork: [], acceptedEvidenceRefs: ["git:commit:abc"], taskStatus: "done",
      priority: "urgent", assignee: "owner", dependencyRequirementIds: [],
      dependencyRequirements: [], blockingDependencyIds: [], dependentRequirements: [],
      dependentRequirementsTruncated: false, dependentRequirementCount: nil
    )
    XCTAssertTrue(
      NativeWorkspace.semanticRecordReadbackConfirmed(
        record: row, detail: .requirement(detail), kind: .requirement, id: "REQ-a", revision: 4,
        state: "completed"))
    XCTAssertFalse(
      NativeWorkspace.semanticRecordReadbackConfirmed(
        record: row, detail: .requirement(detail), kind: .requirement, id: "REQ-a", revision: 3,
        state: "completed"))
    XCTAssertFalse(
      NativeWorkspace.semanticRecordReadbackConfirmed(
        record: row, detail: .requirement(detail), kind: .requirement, id: "REQ-a", revision: 4,
        state: "open"))
    let staleRow = ForgeRecord(
      recordId: "REQ-a", title: "Old", state: "completed", kind: .requirement,
      depth: 0, requirementId: "REQ-a", parentPlanId: nil,
      taskStatus: "done", priority: "urgent", assignee: "owner")
    XCTAssertFalse(
      NativeWorkspace.semanticRecordReadbackConfirmed(
        record: staleRow, detail: .requirement(detail), kind: .requirement, id: "REQ-a",
        revision: 4, state: "completed"))
    let planRow = ForgeRecord(
      recordId: "PLAN-a", title: "Ship", state: "Plan", kind: .plan,
      depth: 1, requirementId: "REQ-a", parentPlanId: "PLAN-root")
    let plan = PlanRecordDetail(
      planId: "PLAN-a", revision: 8, requirementId: "REQ-a",
      parentPlanId: "PLAN-root", requirementBasisRevision: nil,
      sourceBasisRevision: nil, goal: "Ship",
      items: [], resolvedDecisions: [], nonGoals: [])
    XCTAssertTrue(
      NativeWorkspace.semanticRecordReadbackConfirmed(
        record: planRow, detail: .plan(plan), kind: .plan, id: "PLAN-a", revision: 8))
  }

  func testSemanticRecordIdsAreBoundedAndTyped() {
    let uuid = UUID(uuidString: "01234567-89AB-CDEF-0123-456789ABCDEF")!
    XCTAssertEqual(NativeWorkspace.semanticRecordId(prefix: "REQ", uuid: uuid), "REQ-0123456789ab")
    XCTAssertEqual(
      NativeWorkspace.semanticRecordId(prefix: "PLAN", uuid: uuid), "PLAN-0123456789ab")
  }

  func testProjectRepositorySelectionAndAgentContextRemainBoundToOneProject() {
    XCTAssertEqual(
      NativeWorkspace.projectRepositorySelection(
        currentRepoId: "repo-a", requestedRepoId: nil, availableRepoIds: ["repo-a", "repo-b"]
      ), "repo-a")
    XCTAssertEqual(
      NativeWorkspace.projectRepositorySelection(
        currentRepoId: "repo-old", requestedRepoId: nil, availableRepoIds: ["repo-a", "repo-b"]
      ), nil)
    XCTAssertNil(
      NativeWorkspace.projectRepositorySelection(
        currentRepoId: "repo-a", requestedRepoId: nil, availableRepoIds: ["repo-a", "repo-b"],
        projectScope: true
      ))
    XCTAssertEqual(
      NativeWorkspace.projectRepositorySelection(
        currentRepoId: "repo-old", requestedRepoId: "repo-b",
        availableRepoIds: ["repo-a", "repo-b"]
      ), "repo-b")
    XCTAssertNil(
      NativeWorkspace.projectRepositorySelection(
        currentRepoId: "repo-old", requestedRepoId: "repo-c",
        availableRepoIds: ["repo-a", "repo-b"]
      ))

    let thread = ChatThread(repoId: "repo-a", checkoutId: "checkout-a", projectId: "PROJECT-a")
    XCTAssertTrue(
      NativeWorkspace.agentThreadMatchesContext(
        thread, repoId: "repo-a", checkoutId: "checkout-a", projectId: "PROJECT-a"
      ))
    XCTAssertFalse(
      NativeWorkspace.agentThreadMatchesContext(
        thread, repoId: nil, checkoutId: nil, projectId: "PROJECT-b"
      ))
    XCTAssertFalse(
      NativeWorkspace.agentThreadMatchesContext(
        thread, repoId: "repo-b", checkoutId: "checkout-b", projectId: "PROJECT-a"
      ))
  }

  func testRequirementCreationUsesCanonicalProjectHierarchy() throws {
    let empty = try NativeWorkspace.decodeSemanticProject([
      "project": [
        "projectId": "PROJECT-a", "displayName": "Project", "status": "active", "revision": 1,
        "placements": [], "requirementCount": 0,
      ]
    ])
    XCTAssertNil(empty.rootRequirementId)
    XCTAssertEqual(
      NativeWorkspace.requirementCreationHierarchy(
        project: empty, parentRequirementId: nil, createProjectRoot: true
      )?["isProjectRoot"] as? Bool, true)
    XCTAssertNil(
      NativeWorkspace.requirementCreationHierarchy(
        project: empty, parentRequirementId: "REQ-parent", createProjectRoot: false
      ))
    XCTAssertNil(
      NativeWorkspace.requirementCreationHierarchy(
        project: empty, parentRequirementId: nil, createProjectRoot: false
      ))
    let rooted = try NativeWorkspace.decodeSemanticProject([
      "project": [
        "projectId": "PROJECT-a", "displayName": "Project", "status": "active", "revision": 2,
        "rootRequirementId": "REQ-root", "placements": [], "requirementCount": 1,
      ]
    ])
    XCTAssertEqual(rooted.rootRequirementId, "REQ-root")
    let implicitChild = NativeWorkspace.requirementCreationHierarchy(
      project: rooted, parentRequirementId: nil, createProjectRoot: nil
    )
    XCTAssertEqual(implicitChild?["parentRequirementId"] as? String, "REQ-root")
    XCTAssertEqual(implicitChild?["expectedRootRequirementId"] as? String, "REQ-root")
    XCTAssertEqual(implicitChild?["isProjectRoot"] as? Bool, false)
    XCTAssertEqual(
      NativeWorkspace.requirementCreationHierarchy(
        project: rooted, parentRequirementId: "REQ-parent", createProjectRoot: false
      )?["parentRequirementId"] as? String, "REQ-parent")
    XCTAssertNil(
      NativeWorkspace.requirementCreationHierarchy(
        project: rooted, parentRequirementId: nil, createProjectRoot: true
      ))
    XCTAssertNil(
      NativeWorkspace.requirementCreationHierarchy(
        project: rooted, parentRequirementId: "  ", createProjectRoot: false
      ))
  }

  func testProjectTaskPlacementCanBeBrowsedWithoutLocalCheckout() {
    let project = ForgeSemanticProject(
      projectId: "PROJECT-active", workspaceId: nil, displayName: "Active", status: "active",
      revision: 1, placements: [ForgeSemanticProjectPlacement(repositoryId: "repo-a")],
      requirementCount: 0
    )
    let selectedRepository = NativeWorkspace.projectRepositorySelection(
      currentRepoId: nil, requestedRepoId: "repo-a", availableRepoIds: project.repositoryIds
    )
    XCTAssertEqual(selectedRepository, "repo-a")
    XCTAssertTrue(
      NativeWorkspace.projectDetailRequirementScopeIsValid(
        project: project, repositoryId: selectedRepository
      ))
    XCTAssertNil(
      NativeWorkspace.registeredProjectRepository(for: selectedRepository, repositories: []))

    let registeredWithoutCheckout = ForgeProject(
      repoId: "repo-a", displayName: "Repo A", localRoot: nil, checkoutId: nil,
      remoteUrl: nil, defaultBranch: nil
    )
    XCTAssertNotNil(
      NativeWorkspace.registeredProjectRepository(
        for: selectedRepository, repositories: [registeredWithoutCheckout]
      ))
    XCTAssertNil(
      NativeWorkspace.registeredProjectRepository(
        for: selectedRepository, repositories: [registeredWithoutCheckout]
      )?.checkoutId)
  }

  func testTaskWritesAndProjectDetailRequireAnActiveProjectAndValidPlacement() {
    let active = ForgeSemanticProject(
      projectId: "PROJECT-active", workspaceId: nil, displayName: "Active", status: "active",
      revision: 1, placements: [ForgeSemanticProjectPlacement(repositoryId: "repo-a")],
      requirementCount: 0
    )
    let archived = ForgeSemanticProject(
      projectId: "PROJECT-archived", workspaceId: nil, displayName: "Archived", status: "archived",
      revision: 2, placements: [ForgeSemanticProjectPlacement(repositoryId: "repo-a")],
      requirementCount: 4
    )
    XCTAssertEqual(
      NativeWorkspace.writableSemanticProjectId(
        selectedProjectId: "PROJECT-active", projects: [active, archived]
      ),
      "PROJECT-active"
    )
    XCTAssertNil(
      NativeWorkspace.writableSemanticProjectId(
        selectedProjectId: "PROJECT-archived", projects: [active, archived]
      )
    )
    XCTAssertNil(
      NativeWorkspace.writableSemanticProjectId(
        selectedProjectId: "PROJECT-missing", projects: [active, archived]
      )
    )
    XCTAssertNil(
      NativeWorkspace.writableSemanticProjectId(
        selectedProjectId: nil, projects: [active, archived]
      )
    )
    XCTAssertTrue(
      NativeWorkspace.projectDetailRequirementScopeIsValid(project: active, repositoryId: nil))
    XCTAssertTrue(
      NativeWorkspace.projectDetailRequirementScopeIsValid(project: active, repositoryId: "repo-a"))
    XCTAssertFalse(
      NativeWorkspace.projectDetailRequirementScopeIsValid(project: active, repositoryId: "repo-b"))
    XCTAssertFalse(
      NativeWorkspace.projectDetailRequirementScopeIsValid(project: archived, repositoryId: nil))
  }

  func testPlanningScopeArgumentsKeepProjectAndOptionalRepositoryDistinct() {
    XCTAssertTrue(
      NativeWorkspace.projectPlanningScopeMatches(
        requestedProjectId: "PROJECT-standalone", currentProjectId: "PROJECT-standalone",
        requestedRepoId: nil, currentRepoId: nil
      ))
    XCTAssertFalse(
      NativeWorkspace.projectPlanningScopeMatches(
        requestedProjectId: "PROJECT-standalone", currentProjectId: "PROJECT-standalone",
        requestedRepoId: nil, currentRepoId: "repo-previous"
      ))
    XCTAssertFalse(
      NativeWorkspace.projectPlanningScopeMatches(
        requestedProjectId: "PROJECT-a", currentProjectId: "PROJECT-b",
        requestedRepoId: "repo-a", currentRepoId: "repo-a"
      ))
    XCTAssertTrue(
      NativeWorkspace.projectPlanningScopeMatches(
        requestedProjectId: "PROJECT-a", currentProjectId: "PROJECT-a",
        requestedRepoId: "repo-a", currentRepoId: "repo-a"
      ))

    let standalone = NativeWorkspace.planningScopeArguments(projectId: "PROJECT-a", repoId: nil)
    XCTAssertEqual(standalone["projectId"] as? String, "PROJECT-a")
    XCTAssertNil(standalone["repoId"])

    let placed = NativeWorkspace.planningScopeArguments(projectId: "PROJECT-b", repoId: "repo-b")
    XCTAssertEqual(placed["projectId"] as? String, "PROJECT-b")
    XCTAssertEqual(placed["repoId"] as? String, "repo-b")
  }

  func testProjectCreationCanExplicitlyAttachOnlyAnUnplacedRepository() {
    let repositories = [
      ForgeProject(
        repoId: "repo-b", displayName: "Beta", localRoot: nil, checkoutId: nil, remoteUrl: nil,
        defaultBranch: nil),
      ForgeProject(
        repoId: "repo-a", displayName: "Alpha", localRoot: nil, checkoutId: nil, remoteUrl: nil,
        defaultBranch: nil),
    ]
    let projects = [
      ForgeSemanticProject(
        projectId: "PROJECT-existing", workspaceId: nil, displayName: "Existing", status: "active",
        revision: 1,
        placements: [ForgeSemanticProjectPlacement(repositoryId: "repo-b")], requirementCount: 0
      )
    ]
    XCTAssertEqual(
      NativeWorkspace.availableProjectPlacementRepositories(
        repositories: repositories, semanticProjects: projects
      ).map(\.repoId),
      ["repo-a"]
    )
    let standalone = NativeWorkspace.semanticProjectCreationArguments(
      projectId: "PROJECT-new", displayName: "Personal", repositoryId: nil
    )
    XCTAssertEqual(standalone["projectId"] as? String, "PROJECT-new")
    XCTAssertNil(standalone["repoId"])
    let placed = NativeWorkspace.semanticProjectCreationArguments(
      projectId: "PROJECT-new", displayName: "Work", repositoryId: "repo-a"
    )
    XCTAssertEqual(placed["repoId"] as? String, "repo-a")
  }

  func testSemanticProjectCreationReadbackRequiresExactIdentityAndPlacement() {
    let standalone = ForgeSemanticProject(
      projectId: "PROJECT-standalone", workspaceId: "workspace-personal",
      displayName: "Personal", status: "active", revision: 1, placements: nil, requirementCount: 0
    )
    XCTAssertTrue(
      NativeWorkspace.semanticProjectCreationReadbackMatches(
        standalone, projectId: "PROJECT-standalone", displayName: "Personal", repositoryId: nil
      ))
    XCTAssertFalse(
      NativeWorkspace.semanticProjectCreationReadbackMatches(
        standalone, projectId: "PROJECT-standalone", displayName: "Personal", repositoryId: "repo-a"
      ))

    let placed = ForgeSemanticProject(
      projectId: "PROJECT-placed", workspaceId: "workspace-personal",
      displayName: "Work", status: "active", revision: 1,
      placements: [ForgeSemanticProjectPlacement(repositoryId: "repo-a")], requirementCount: 0
    )
    XCTAssertTrue(
      NativeWorkspace.semanticProjectCreationReadbackMatches(
        placed, projectId: "PROJECT-placed", displayName: "Work", repositoryId: "repo-a"
      ))
    XCTAssertFalse(
      NativeWorkspace.semanticProjectCreationReadbackMatches(
        placed, projectId: "PROJECT-placed", displayName: "Work", repositoryId: nil
      ))
    XCTAssertFalse(
      NativeWorkspace.semanticProjectCreationReadbackMatches(
        placed, projectId: "PROJECT-placed", displayName: "Renamed", repositoryId: "repo-a"
      ))

    let extraPlacement = ForgeSemanticProject(
      projectId: "PROJECT-placed", workspaceId: "workspace-personal",
      displayName: "Work", status: "active", revision: 1,
      placements: [
        ForgeSemanticProjectPlacement(repositoryId: "repo-a"),
        ForgeSemanticProjectPlacement(repositoryId: "repo-b"),
      ], requirementCount: 0
    )
    XCTAssertFalse(
      NativeWorkspace.semanticProjectCreationReadbackMatches(
        extraPlacement, projectId: "PROJECT-placed", displayName: "Work", repositoryId: "repo-a"
      ))
  }

  func testSemanticProjectDirectoryPreservesStandaloneAndRepositoryIdentity() throws {
    let projects = try NativeWorkspace.decodeSemanticProjects([
      "projects": [
        [
          "projectId": "PROJECT-standalone", "displayName": "Personal",
          "status": "active", "revision": 1, "requirementCount": 2,
        ],
        [
          "projectId": "PROJECT-repository", "displayName": "Forge",
          "status": "archived", "revision": 3, "requirementCount": 4,
          "placements": [["repositoryId": "repo-forge"]],
        ],
      ]
    ])
    XCTAssertEqual(projects.map(\.projectId), ["PROJECT-standalone", "PROJECT-repository"])
    XCTAssertEqual(projects[0].repositoryIds, [])
    XCTAssertEqual(projects[0].requirementCount, 2)
    XCTAssertEqual(projects[1].repositoryIds, ["repo-forge"])
    XCTAssertEqual(projects[1].status, "archived")
  }

  @MainActor
  func testZenProjectSelectionSurvivesRestartWithoutRebindingAgentThread() throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let url = folder.appendingPathComponent("conversations.json")
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: url)
    let originalThreadId = model.threads[0].id
    model.threads[0].projectId = "PROJECT-a"
    model.threads[0].repoId = "repo-a"
    model.threads[0].checkoutId = "checkout-a"
    model.newThread()
    model.selectThread(originalThreadId)
    model.selectedProjectId = "PROJECT-b"
    model.repoId = "repo-b"
    model.checkoutId = "checkout-b"
    model.persist()

    let restored = NativeWorkspace(store: url)
    XCTAssertEqual(restored.selectedProjectId, "PROJECT-b")
    XCTAssertEqual(restored.thread?.id, originalThreadId)
    XCTAssertEqual(restored.threads.count, 2)
    XCTAssertEqual(restored.repoId, "repo-b")
    XCTAssertEqual(restored.checkoutId, "checkout-b")
    XCTAssertEqual(restored.thread?.projectId, "PROJECT-a")
    XCTAssertEqual(restored.thread?.repoId, "repo-a")
  }

  func testWorkspaceStorePreservesExplicitNilAndMigratesLegacyConversationArray() throws {
    let thread = ChatThread(repoId: "repo-a", checkoutId: "checkout-a", projectId: "PROJECT-a")
    let current = NativeWorkspaceStore(
      threads: [thread], selectedProjectId: nil, repoId: nil, checkoutId: nil
    )
    let restoredCurrent = try NativeWorkspaceStore.decode(JSONEncoder().encode(current))
    XCTAssertNil(restoredCurrent.selectedProjectId)
    XCTAssertNil(restoredCurrent.repoId)
    XCTAssertNil(restoredCurrent.checkoutId)

    let restoredLegacy = try NativeWorkspaceStore.decode(JSONEncoder().encode([thread]))
    XCTAssertEqual(restoredLegacy.selectedThreadId, thread.id)
    XCTAssertEqual(restoredLegacy.selectedProjectId, "PROJECT-a")
    XCTAssertEqual(restoredLegacy.repoId, "repo-a")
    XCTAssertEqual(restoredLegacy.checkoutId, "checkout-a")
    XCTAssertEqual(restoredLegacy.threads.first?.id, thread.id)
  }

  func testPlanningTreeKeepsRequirementOptionalAndNestsChildPlans() {
    let rows = NativeWorkspace.planningRecords(
      requirementRows: [
        ["requirementId": "REQ-a", "title": "Desktop", "state": "open"]
      ],
      planRows: [
        [
          "planId": "PLAN-child", "requirementId": "REQ-a", "parentPlanId": "PLAN-root",
          "goal": "Child",
        ],
        ["planId": "PLAN-root", "requirementId": "REQ-a", "goal": "Root"],
        ["planId": "PLAN-free", "goal": "Standalone"],
      ]
    )
    XCTAssertEqual(rows.map(\.recordId), ["REQ-a", "PLAN-root", "PLAN-child", "PLAN-free"])
    XCTAssertEqual(rows.map(\.depth), [0, 1, 2, 0])
    XCTAssertEqual(rows[0].kind, .requirement)
    XCTAssertEqual(rows[1].kind, .plan)
    XCTAssertNil(rows.last?.requirementId)
  }

  func testMcpShellPathQuotingPreservesSpacesAndEmbeddedQuotes() {
    XCTAssertEqual(
      shellQuotedMcpPath("/DEMO_HOME/Dev Projects/forge"),
      "'/DEMO_HOME/Dev Projects/forge'"
    )
    XCTAssertEqual(
      shellQuotedMcpPath("/DEMO_HOME/Dev/grey's repo"),
      "'/DEMO_HOME/Dev/grey'\\''s repo'"
    )
  }

  func testRuntimeAndConnectionProjectionsUseCanonicalAuthorityFields() {
    let runtime = NativeWorkspace.runtimeStatusDetail([
      "running": true, "ready": true, "stale": false,
      "reasonCodes": ["one"],
      "snapshot": [
        "pid": 123, "releaseId": "release-a", "endpoint": "http://127.0.0.1:4317",
        "observedAt": "now",
      ],
    ])
    XCTAssertTrue(runtime.running)
    XCTAssertTrue(runtime.ready)
    XCTAssertEqual(runtime.label, "运行时正常")
    XCTAssertEqual(runtime.pid, 123)
    XCTAssertEqual(runtime.releaseId, "release-a")
    XCTAssertEqual(runtime.reasonCount, 1)

    let diagnostics = NativeWorkspace.runtimeDiagnosticsDetail([
      "ok": false, "at": "now",
      "probes": ["runtime_status": ["ok": true], "mcp_tools_list": ["ok": false]],
    ])
    XCTAssertEqual(diagnostics.passed, 1)
    XCTAssertEqual(diagnostics.failed, 1)
    XCTAssertEqual(diagnostics.probes.count, 2)

    let connection = NativeWorkspace.controllerConnectionDetail([
      "connection": [
        "configured": true, "ready": false,
        "controller": ["ready": true, "title": "Controller ready", "detail": "local"],
        "tunnel": ["ready": false, "title": "Tunnel degraded", "detail": "reconnect"],
        "repair": ["available": true, "label": "Refresh Forge Connector"],
        "setup": [
          "status": "open",
          "nextAction": [
            "id": "runtime.install",
            "summary": "Install Forge Runtime",
            "risk": "workspace_write",
            "requiresUser": false,
          ],
        ],
      ]
    ])
    XCTAssertEqual(connection?.controller.ready, true)
    XCTAssertEqual(connection?.tunnel.ready, false)
    XCTAssertEqual(connection?.repairAvailable, true)
    XCTAssertEqual(connection?.repairLabel, "Refresh Forge Connector")
    XCTAssertEqual(connection?.setup?.status, "open")
    XCTAssertEqual(connection?.setup?.id, "runtime.install")
    XCTAssertEqual(connection?.setup?.summary, "Install Forge Runtime")
    XCTAssertEqual(connection?.setup?.risk, "workspace_write")
    XCTAssertEqual(connection?.setup?.requiresUser, false)
    XCTAssertEqual(NativeWorkspace.connectionLabel(connection), "远程连接未就绪")
    let configuredConnection = NativeWorkspace.controllerConnectionDetail([
      "connection": [
        "configured": true, "ready": true,
        "controller": ["ready": true, "title": "Controller configured", "detail": "setup"],
        "tunnel": ["ready": true, "title": "Transport configured", "detail": "setup"],
      ]
    ])
    XCTAssertEqual(NativeWorkspace.connectionLabel(configuredConnection), "配置已就绪")
    let unconfiguredConnection = NativeWorkspace.controllerConnectionDetail([
      "connection": [
        "configured": false, "ready": false,
        "controller": ["ready": false, "title": "Not configured", "detail": ""],
        "tunnel": ["ready": false, "title": "No transport", "detail": ""],
      ]
    ])
    XCTAssertEqual(NativeWorkspace.connectionLabel(unconfiguredConnection), "尚未配置连接")
    let localUnavailableConnection = NativeWorkspace.controllerConnectionDetail([
      "connection": [
        "configured": true, "ready": false,
        "controller": ["ready": false, "title": "Unavailable", "detail": "local"],
        "tunnel": ["ready": true, "title": "Transport ready", "detail": "remote"],
      ]
    ])
    XCTAssertEqual(NativeWorkspace.connectionLabel(localUnavailableConnection), "本机连接未就绪")
    let authFailedConnection = NativeWorkspace.controllerConnectionDetail([
      "connection": [
        "configured": true, "ready": false,
        "controller": ["ready": true, "title": "Controller ready", "detail": "local"],
        "tunnel": ["ready": false, "title": "认证失败", "detail": "远程 MCP 凭据无效"],
        "repair": ["available": true],
      ]
    ])
    XCTAssertEqual(authFailedConnection?.tunnel.title, "认证失败")
    XCTAssertEqual(authFailedConnection?.tunnel.detail, "远程 MCP 凭据无效")
    XCTAssertEqual(authFailedConnection?.repairAvailable, true)
    XCTAssertEqual(authFailedConnection?.repairLabel, "重新连接")
    XCTAssertEqual(NativeWorkspace.connectionLabel(authFailedConnection), "远程连接未就绪")
    XCTAssertEqual(NativeWorkspace.connectionLabel(nil), "连接状态未知")
    XCTAssertEqual(NativeWorkspace.connectionLabel(nil, loading: true), "正在读取连接")
    XCTAssertEqual(NativeWorkspace.runtimeLabel(nil, loading: false), "Runtime 暂不可用")
    XCTAssertEqual(NativeWorkspace.runtimeLabel(nil, loading: true), "正在读取运行时")
    XCTAssertEqual(
      NativeWorkspace.runtimeDescription(nil, loading: false), "暂时无法读取 Runtime 状态；可刷新或运行诊断。")
    XCTAssertEqual(NativeWorkspace.runtimeDescription(nil, loading: true), "正在读取主运行时状态。")
    XCTAssertNil(NativeWorkspace.controllerConnectionDetail(["unexpected": true]))
  }

  @MainActor
  func testUnavailableStatusLabelsAreDerivedFromCanonicalWorkspaceState() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))

    XCTAssertEqual(model.connection, "连接状态未知")
    XCTAssertEqual(model.runtimeLabel, "Runtime 暂不可用")
    XCTAssertEqual(model.runtimeDescription, "暂时无法读取 Runtime 状态；可刷新或运行诊断。")

    model.connectionLoading = true
    model.runtimeLoading = true
    XCTAssertEqual(model.connection, "正在读取连接")
    XCTAssertEqual(model.runtimeLabel, "正在读取运行时")
    XCTAssertEqual(model.runtimeDescription, "正在读取主运行时状态。")
  }

  @MainActor
  func testRuntimePageRefreshDoesNotOverlapDiagnosisOrConnectionOperation() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))

    model.runtimeLoading = true
    XCTAssertFalse(model.beginRuntimePageRefresh())
    model.runtimeLoading = false
    model.connectionLoading = true
    XCTAssertFalse(model.beginRuntimePageRefresh())
    model.connectionLoading = false

    XCTAssertTrue(model.beginRuntimePageRefresh())
    XCTAssertTrue(model.runtimeLoading)
    XCTAssertTrue(model.connectionLoading)
    model.finishRuntimePageRefresh()
    XCTAssertFalse(model.runtimeLoading)
    XCTAssertFalse(model.connectionLoading)
  }

  @MainActor
  func testScheduleRefreshAndControlKeepProjectScopedLoadingIndependent() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    model.page = .schedule
    model.repoId = "repo_a"

    let older = model.beginSchedulePageRefresh(repoId: "repo_a")!
    model.repoId = "repo_b"
    let newer = model.beginSchedulePageRefresh(repoId: "repo_b")!
    XCTAssertFalse(model.schedulePageRequestIsCurrent(older, repoId: "repo_a"))
    XCTAssertTrue(model.schedulePageRequestIsCurrent(newer, repoId: "repo_b"))
    model.finishSchedulePageRefresh(older)
    XCTAssertTrue(model.schedulesLoading)
    XCTAssertFalse(model.beginScheduleControl(repoId: "repo_b"))
    model.finishSchedulePageRefresh(newer)
    XCTAssertFalse(model.schedulesLoading)

    XCTAssertTrue(model.beginScheduleControl(repoId: "repo_a"))
    XCTAssertNil(model.beginSchedulePageRefresh(repoId: "repo_a"))
    let otherProjectRead = model.beginSchedulePageRefresh(repoId: "repo_b")!
    model.finishSchedulePageRefresh(otherProjectRead)
    XCTAssertTrue(model.schedulesLoading)
    model.finishScheduleControl(repoId: "repo_a")
    XCTAssertFalse(model.schedulesLoading)
    XCTAssertNil(model.scheduleActionRepoId)
  }

  func testKnowledgeProjectionDecodesCanonicalReadOnlyAudit() {
    let result = NativeWorkspace.knowledgeAuditDetail([
      "readonly": true, "advisoryOnly": true,
      "scopes": [["kind": "project", "id": "repo-a"]],
      "items": [
        [
          "memory": [
            "id": "mem-a", "revision": 2, "canonicalText": "Keep one authority",
            "concepts": ["authority"], "facets": ["architecture"], "confidence": 0.9,
            "scope": ["kind": "project", "id": "repo-a"],
            "provenance": ["sourceKind": "learning", "recordedAt": "2026-11-07T00:00:00Z"],
          ]
        ]
      ],
      "inspected": 4, "truncated": false, "gaps": [],
    ])
    XCTAssertEqual(result?.readonly, true)
    XCTAssertEqual(result?.advisoryOnly, true)
    XCTAssertEqual(result?.inspected, 4)
    XCTAssertEqual(result?.items.first?.memory.canonicalText, "Keep one authority")
    XCTAssertEqual(result?.items.first?.memory.scope.kind, "project")
  }

  func testSavedApiProfileProjectionAndBridgeBoundary() {
    let settings = NativeWorkspace.localApiSettingsDetail([
      "schemaVersion": 2,
      "defaultProvider": "api:primary",
      "profiles": [
        [
          "id": "primary", "providerId": "api:primary", "label": "Primary",
          "endpoint": "https://api-one.example.invalid/v1", "model": "model-a",
          "apiProtocol": "openai", "credentialRef": "cred_fixture",
          "hasKey": true, "endpointReady": true,
        ],
        [
          "id": "openai", "providerId": "api:openai", "label": "OpenAI",
          "endpoint": "https://api.openai.com/v1", "model": "gpt-test",
          "apiProtocol": "responses", "hasKey": true, "endpointReady": true,
        ],
      ],
    ])
    XCTAssertEqual(settings?.schemaVersion, 2)
    XCTAssertEqual(settings?.defaultProvider, "api:primary")
    XCTAssertEqual(settings?.profiles.count, 2)
    XCTAssertEqual(settings?.profile(providerId: "api:primary")?.model, "model-a")
    XCTAssertEqual(settings?.profile(providerId: "api:openai")?.apiProtocol, "responses")
    XCTAssertEqual(settings?.provider, "api")
    XCTAssertEqual(settings?.endpoint, "https://api-one.example.invalid/v1")
    XCTAssertEqual(settings?.credentialRef, "cred_fixture")
    XCTAssertEqual(settings?.hasKey, true)
    XCTAssertEqual(settings?.endpointReady, true)
    XCTAssertFalse(ForgeBridge.allowed.contains("send_local_api_conversation"))

    let credential = NativeWorkspace.managedCredentialDetail([
      "credentialRef": "cred_fixture",
      "label": "Fixture",
      "endpoint": "https://api.example.com/v1",
      "hasSecret": true,
      "authorized": true,
      "expiresAt": "2026-12-01T00:00:00.000Z",
    ])
    XCTAssertEqual(credential?.credentialRef, "cred_fixture")
    XCTAssertEqual(credential?.label, "Fixture")
    XCTAssertEqual(credential?.authorized, true)
    XCTAssertEqual(credential?.hasSecret, true)
    XCTAssertEqual(credential?.expiresAt, "2026-12-01T00:00:00.000Z")
  }

  @MainActor
  func testApiProfileThreadOwnsProfileAndSnapshotsConfiguredModel() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    model.localApiSettings = LocalApiSettingsDetail(
      provider: "api", endpoint: "https://api.example.com/v1",
      model: "api-model", apiProtocol: "openai", hasKey: true, endpointReady: true
    )

    model.newThread(provider: "api:legacy-api")
    XCTAssertEqual(model.thread?.provider, "api:legacy-api")
    XCTAssertEqual(model.thread?.model, "api-model")
    XCTAssertEqual(model.selectedApiModel, "api-model")
    XCTAssertTrue(model.selectedProviderReady)
    XCTAssertTrue(
      NativeWorkspace.repositoryAccessAllowsEffects(
        provider: "api:legacy-api", accessMode: "full_access", repoId: "repo", checkoutId: "checkout"))
  }

  func testApiProfileConnectionProbeHasNoRepositoryOrEffectAuthority() {
    let profile = ApiProviderProfileDetail(
      id: "openai", providerId: "api:openai", label: "OpenAI",
      endpoint: "https://api.openai.com/v1", model: "gpt-test",
      apiProtocol: "responses", credentialRef: nil, hasKey: true, endpointReady: true
    )
    let payload = NativeWorkspace.apiProfileProbeArguments(profile: profile)
    XCTAssertEqual(payload["provider"] as? String, "api:openai")
    XCTAssertEqual(payload["model"] as? String, "gpt-test")
    XCTAssertEqual(payload["allowEffects"] as? Bool, false)
    XCTAssertNil(payload["repoId"])
    XCTAssertNil(payload["checkoutId"])
    let messages = payload["messages"] as? [[String: String]]
    XCTAssertEqual(messages?.count, 1)
    XCTAssertEqual(messages?.first?["role"], "user")
    XCTAssertEqual(messages?.first?["content"], "Reply with OK.")
    XCTAssertTrue((payload["conversationId"] as? String)?.hasPrefix("profile-check-") == true)
  }

  func testApiProfileProbeRejectsIncompleteAndToolActivity() {
    XCTAssertTrue(
      NativeWorkspace.apiProfileProbeSucceeded([
        "output": "OK", "toolActivityCount": 0, "incomplete": false,
      ]))
    XCTAssertFalse(
      NativeWorkspace.apiProfileProbeSucceeded([
        "output": "partial reply", "toolActivityCount": 0, "incomplete": true,
      ]))
    XCTAssertFalse(
      NativeWorkspace.apiProfileProbeSucceeded([
        "output": "OK", "toolActivityCount": 1, "incomplete": false,
      ]))
    XCTAssertFalse(
      NativeWorkspace.apiProfileProbeSucceeded([
        "output": "  ", "toolActivityCount": 0,
      ]))
    XCTAssertFalse(
      NativeWorkspace.apiProfileProbeSucceeded([
        "toolActivityCount": 0
      ]))
  }

  @MainActor
  func testApiThreadReadinessUsesThreadModelAndSharedEndpoint() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    model.localApiSettings = LocalApiSettingsDetail(
      provider: "api", endpoint: "https://api.example.com/v1",
      model: "", apiProtocol: "openai", hasKey: true, endpointReady: true
    )
    model.threads[0].provider = "api"
    model.threads[0].model = "thread-model"
    XCTAssertFalse(model.apiProfileReady)
    XCTAssertTrue(model.selectedProviderReady)

    model.localApiSettings = LocalApiSettingsDetail(
      provider: "api", endpoint: "",
      model: "", apiProtocol: "openai", hasKey: true, endpointReady: false
    )
    XCTAssertFalse(model.selectedProviderReady)
  }

  @MainActor
  func testApiReadinessFailsClosedWhenEndpointAuthIsNotReady() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    model.localApiSettings = LocalApiSettingsDetail(
      provider: "api", endpoint: "https://api.example.com/v1",
      model: "model-a", apiProtocol: "openai", hasKey: false, endpointReady: false
    )
    model.threads[0].provider = "api"
    model.threads[0].model = "model-a"
    XCTAssertFalse(model.apiProfileReady)
    XCTAssertFalse(model.selectedProviderReady)

    model.localApiSettings = LocalApiSettingsDetail(
      provider: "api", endpoint: "http://127.0.0.1:11434/v1",
      model: "model-a", apiProtocol: "openai", hasKey: false, endpointReady: true
    )
    XCTAssertTrue(model.apiProfileReady)
    XCTAssertTrue(model.selectedProviderReady)
  }

  @MainActor
  func testApiThreadSnapshotsConfiguredModelInsteadOfFollowingLaterProfileChanges() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    model.localApiSettings = LocalApiSettingsDetail(
      provider: "api", endpoint: "https://api.example.com/v1",
      model: "model-a", apiProtocol: "openai", hasKey: true, endpointReady: true
    )

    model.newThread(provider: "api")
    XCTAssertEqual(model.thread?.model, "model-a")
    XCTAssertEqual(model.selectedApiModel, "model-a")

    model.localApiSettings = LocalApiSettingsDetail(
      provider: "api", endpoint: "https://api.example.com/v1",
      model: "model-b", apiProtocol: "openai", hasKey: true, endpointReady: true
    )
    XCTAssertEqual(model.thread?.model, "model-a")
    XCTAssertEqual(model.selectedApiModel, "model-a")
  }

  @MainActor
  func testAgentComposerDraftBelongsToConversationAndSurvivesRestart() async throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let store = folder.appendingPathComponent("conversations.json")
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: store)
    let first = try XCTUnwrap(model.selectedThreadId)

    model.draft = "First conversation, unsent"
    model.newThread()
    let second = try XCTUnwrap(model.selectedThreadId)
    XCTAssertEqual(model.draft, "")
    model.draft = "Second conversation, unsent"
    model.selectThread(first)
    XCTAssertEqual(model.draft, "First conversation, unsent")
    model.selectThread(second)
    XCTAssertEqual(model.draft, "Second conversation, unsent")

    // The existing atomic conversation store also preserves drafts after restart.
    try await Task.sleep(for: .milliseconds(650))
    let restored = NativeWorkspace(store: store)
    restored.selectThread(first)
    XCTAssertEqual(restored.draft, "First conversation, unsent")
    restored.selectThread(second)
    XCTAssertEqual(restored.draft, "Second conversation, unsent")

    restored.draft = ""
    try await Task.sleep(for: .milliseconds(650))
    let afterClearing = NativeWorkspace(store: store)
    afterClearing.selectThread(second)
    XCTAssertEqual(afterClearing.draft, "")
  }

  @MainActor
  func testAgentUnsentAttachmentsStayWithConversationAcrossSwitchAndRestart() async throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let store = folder.appendingPathComponent("conversations.json")
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: store)
    let first = try XCTUnwrap(model.selectedThreadId)
    let screenshot = folder.appendingPathComponent("first.png")
    let secondImage = folder.appendingPathComponent("second.jpg")
    model.draft = "First task"
    model.pendingImageURLs = [screenshot]
    model.pendingContextPaths = ["Sources/First.swift"]

    model.newThread()
    let second = try XCTUnwrap(model.selectedThreadId)
    XCTAssertEqual(model.draft, "")
    XCTAssertTrue(model.pendingImageURLs.isEmpty)
    XCTAssertTrue(model.pendingContextPaths.isEmpty)
    model.draft = "Second task"
    model.pendingImageURLs = [secondImage]
    model.pendingContextPaths = ["Sources/Second.swift"]

    model.selectThread(first)
    XCTAssertEqual(model.draft, "First task")
    XCTAssertEqual(model.pendingImageURLs, [screenshot])
    XCTAssertEqual(model.pendingContextPaths, ["Sources/First.swift"])
    model.selectThread(second)
    XCTAssertEqual(model.draft, "Second task")
    XCTAssertEqual(model.pendingImageURLs, [secondImage])
    XCTAssertEqual(model.pendingContextPaths, ["Sources/Second.swift"])

    try await Task.sleep(for: .milliseconds(650))
    let restored = NativeWorkspace(store: store)
    restored.selectThread(first)
    XCTAssertEqual(restored.draft, "First task")
    XCTAssertEqual(restored.pendingImageURLs, [screenshot])
    XCTAssertEqual(restored.pendingContextPaths, ["Sources/First.swift"])
    restored.selectThread(second)
    XCTAssertEqual(restored.draft, "Second task")
    XCTAssertEqual(restored.pendingImageURLs, [secondImage])
    XCTAssertEqual(restored.pendingContextPaths, ["Sources/Second.swift"])

    restored.pendingImageURLs = []
    restored.pendingContextPaths = []
    try await Task.sleep(for: .milliseconds(650))
    let cleared = NativeWorkspace(store: store)
    cleared.selectThread(second)
    XCTAssertEqual(cleared.draft, "Second task")
    XCTAssertTrue(cleared.pendingImageURLs.isEmpty)
    XCTAssertTrue(cleared.pendingContextPaths.isEmpty)
    cleared.selectThread(first)
    XCTAssertEqual(cleared.pendingImageURLs, [screenshot])
  }

  @MainActor
  func testUnsentAgentDraftIsSearchableAndMarkedAfterRestart() async throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let store = folder.appendingPathComponent("conversations.json")
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: store)
    let first = try XCTUnwrap(model.selectedThreadId)
    model.draft = "Review the medication schedule before leaving"
    XCTAssertTrue(try XCTUnwrap(model.thread).hasUnsentContent)
    model.newThread()
    let second = try XCTUnwrap(model.selectedThreadId)
    XCTAssertFalse(try XCTUnwrap(model.thread).hasUnsentContent)

    model.search = "MEDICATION SCHEDULE"
    XCTAssertEqual(model.visibleThreads.map(\.id), [first])
    try await Task.sleep(for: .milliseconds(650))
    let restored = NativeWorkspace(store: store)
    restored.search = "medication schedule"
    XCTAssertEqual(restored.visibleThreads.map(\.id), [first])
    restored.selectThread(first)
    XCTAssertTrue(try XCTUnwrap(restored.thread).hasUnsentContent)
    restored.draft = ""
    XCTAssertFalse(try XCTUnwrap(restored.thread).hasUnsentContent)
    restored.search = "medication schedule"
    XCTAssertTrue(restored.visibleThreads.isEmpty)
    restored.pendingContextPaths = ["Sources/Plan.swift"]
    XCTAssertTrue(try XCTUnwrap(restored.thread).hasUnsentContent)
    restored.selectThread(second)
    XCTAssertFalse(try XCTUnwrap(restored.thread).hasUnsentContent)
  }

  @MainActor
  func testThreadRenamePersistsWithoutChangingConversationBinding() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let store = folder.appendingPathComponent("conversations.json")
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: store)
    let id = model.threads[0].id
    model.threads[0].repoId = "repo_a"
    model.threads[0].checkoutId = "checkout_a"

    model.renameThread(id, to: "  Agent lifecycle polish  ")

    XCTAssertEqual(model.threads[0].title, "Agent lifecycle polish")
    XCTAssertEqual(model.threads[0].repoId, "repo_a")
    XCTAssertEqual(model.threads[0].checkoutId, "checkout_a")
    let restored = NativeWorkspace(store: store)
    XCTAssertEqual(restored.threads.first?.title, "Agent lifecycle polish")
  }

  @MainActor
  func testBusyTurnBlocksConversationAndProjectRebinding() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    let first = model.selectedThreadId!
    model.newThread()
    let second = model.selectedThreadId!
    model.selectThread(first)
    model.repoId = "repo_a"
    model.busy = true

    model.selectThread(second)
    XCTAssertEqual(model.selectedThreadId, first)
    model.newThread()
    XCTAssertEqual(model.threads.count, 2)
    model.selectProject("repo_b")
    XCTAssertEqual(model.repoId, "repo_a")
    XCTAssertTrue(model.error?.contains("停止正在运行") == true)
  }

  func testProjectDetailNavigationCapturesOriginWhenProjectChangesOnSamePage() {
    XCTAssertTrue(
      NativeWorkspace.projectNavigationContextChanged(
        currentProjectId: "PROJECT-A", currentRepoId: "repo-a",
        targetProjectId: "PROJECT-A", targetRepoId: nil
      ))
    XCTAssertTrue(
      NativeWorkspace.projectNavigationContextChanged(
        currentProjectId: "PROJECT-A", currentRepoId: nil,
        targetProjectId: "PROJECT-A", targetRepoId: "repo-a"
      ))
    XCTAssertTrue(
      NativeWorkspace.projectNavigationContextChanged(
        currentProjectId: "PROJECT-A", currentRepoId: "repo-a",
        targetProjectId: "PROJECT-A", targetRepoId: "repo-b"
      ))
    XCTAssertFalse(
      NativeWorkspace.projectNavigationContextChanged(
        currentProjectId: "PROJECT-A", currentRepoId: nil,
        targetProjectId: "PROJECT-A", targetRepoId: nil
      ))
    XCTAssertTrue(
      NativeWorkspace.shouldPushNavigationOrigin(
        currentPage: .requirement, targetPage: .requirement, contextChanged: true
      ))
    XCTAssertFalse(
      NativeWorkspace.shouldPushNavigationOrigin(
        currentPage: .requirement, targetPage: .requirement, contextChanged: false
      ))
    XCTAssertTrue(
      NativeWorkspace.shouldPushNavigationOrigin(
        currentPage: .requirement, targetPage: .requirement, contextChanged: false,
        preserveSource: true
      ))
    XCTAssertTrue(
      NativeWorkspace.shouldPushNavigationOrigin(
        currentPage: .agent, targetPage: .requirement, contextChanged: false
      ))
  }

  @MainActor
  func testContextNavigationKeepsOriginAndSupportsBack() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))

    let threadId = model.selectedThreadId
    model.page = .agent
    model.show(.knowledge)
    XCTAssertEqual(model.page, .knowledge)
    XCTAssertEqual(
      model.navigationBackStack,
      [
        NativeNavigationEntry(page: .agent, threadId: threadId, recordId: nil)
      ])
    XCTAssertTrue(model.canNavigateBack)
    XCTAssertEqual(model.navigationBackLabel, NativePage.agent.rawValue)

    model.show(.requirement)
    XCTAssertEqual(
      model.navigationBackStack,
      [
        NativeNavigationEntry(page: .agent, threadId: threadId, recordId: nil),
        NativeNavigationEntry(page: .knowledge, threadId: threadId, recordId: nil),
      ])
    model.goBack()
    XCTAssertEqual(model.page, .knowledge)
    model.goBack()
    XCTAssertEqual(model.page, .agent)
    XCTAssertFalse(model.canNavigateBack)
  }

  @MainActor
  func testBackToZenBoardClearsRequirementSelectionOpenedAfterSourceEntry() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    let threadId = model.selectedThreadId

    model.page = .requirement
    model.zenMode = true
    model.zenScreen = .board
    model.selectedRecord = nil
    model.show(.knowledge)
    XCTAssertEqual(
      model.navigationBackStack.last,
      NativeNavigationEntry(
        page: .requirement, threadId: threadId, recordId: nil,
        zenMode: true, zenScreen: .board, focusedRequirementId: nil))

    model.selectedRecord = "REQ-OPENED"
    model.goBack()

    XCTAssertEqual(model.page, .requirement)
    XCTAssertEqual(model.zenScreen, .board)
    XCTAssertNil(model.selectedRecord)
  }

  @MainActor
  func testOpeningConversationFromProjectScopedPagePreservesReturnPath() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    let threadId = model.selectedThreadId!

    model.page = .knowledge
    model.selectThread(threadId)

    XCTAssertEqual(model.page, .agent)
    XCTAssertEqual(
      model.navigationBackStack,
      [
        NativeNavigationEntry(page: .knowledge, threadId: threadId, recordId: nil)
      ])
    model.goBack()
    XCTAssertEqual(model.page, .knowledge)
  }

  @MainActor
  func testNavigationEntryPreservesPlanningSelection() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    let threadId = model.selectedThreadId

    // 2B: Requirement planning selection is captured from the workbench
    // presentation, not from Agent cold-start defaults.
    model.page = .requirement
    model.zenMode = true
    model.selectedRecord = "plan:PLAN-123"
    model.show(.knowledge)

    XCTAssertEqual(
      model.navigationBackStack.last,
      NativeNavigationEntry(
        page: .requirement, threadId: threadId, recordId: "plan:PLAN-123",
        zenMode: true, zenScreen: .board, focusedRequirementId: nil))
  }

  @MainActor
  func testBackRestoresZenPresentationAndCanvasTaskFocus() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    model.page = .requirement
    model.zenMode = true
    model.zenScreen = .canvas
    model.zenFocusedRequirementId = "REQ-CURRENT"
    model.selectedRecord = "requirement:REQ-CURRENT"

    model.show(.knowledge)
    XCTAssertFalse(model.zenMode)
    XCTAssertEqual(model.navigationBackStack.last?.zenMode, true)
    XCTAssertEqual(model.navigationBackStack.last?.zenScreen, .canvas)
    XCTAssertEqual(model.navigationBackStack.last?.focusedRequirementId, "REQ-CURRENT")

    model.goBack()

    XCTAssertEqual(model.page, .requirement)
    XCTAssertTrue(model.zenMode)
    XCTAssertEqual(model.zenScreen, .canvas)
    XCTAssertEqual(model.zenFocusedRequirementId, "REQ-CURRENT")
    XCTAssertNil(model.selectedRecord)
  }

  @MainActor
  func testShowAssetsFromZenCanvasPreservesWorkbenchPresentationOnBack() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    model.page = .requirement
    model.zenMode = true
    model.zenScreen = .canvas
    model.zenFocusedRequirementId = "REQ-CURRENT"
    model.selectedRecord = "requirement:REQ-CURRENT"

    model.show(.assets)
    XCTAssertFalse(model.zenMode)
    XCTAssertEqual(model.navigationBackStack.last?.zenMode, true)
    XCTAssertEqual(model.navigationBackStack.last?.zenScreen, .canvas)
    XCTAssertEqual(model.navigationBackStack.last?.focusedRequirementId, "REQ-CURRENT")

    model.goBack()
    XCTAssertEqual(model.page, .requirement)
    XCTAssertTrue(model.zenMode)
    XCTAssertEqual(model.zenScreen, .canvas)
    XCTAssertEqual(model.zenFocusedRequirementId, "REQ-CURRENT")
  }

  @MainActor
  func testNewThreadFromZenCanvasPreservesWorkbenchPresentationOnBack() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    model.page = .requirement
    model.zenMode = true
    model.zenScreen = .canvas
    model.zenFocusedRequirementId = "REQ-CURRENT"
    model.selectedRecord = "requirement:REQ-CURRENT"

    model.newThread()
    XCTAssertEqual(model.page, .agent)
    XCTAssertFalse(model.zenMode)
    XCTAssertEqual(model.navigationBackStack.last?.zenMode, true)
    XCTAssertEqual(model.navigationBackStack.last?.zenScreen, .canvas)
    XCTAssertEqual(model.navigationBackStack.last?.focusedRequirementId, "REQ-CURRENT")
    XCTAssertTrue(model.canNavigateBack)
    XCTAssertEqual(model.navigationBackLabel, NativePage.requirement.rawValue)

    model.goBack()
    XCTAssertFalse(model.canNavigateBack)
    XCTAssertEqual(model.page, .requirement)
    XCTAssertTrue(model.zenMode)
    XCTAssertEqual(model.zenScreen, .canvas)
    XCTAssertEqual(model.zenFocusedRequirementId, "REQ-CURRENT")
  }

  @MainActor
  func testBackRestoresSourceConversationProjectAfterCrossProjectJump() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))

    model.threads[0].repoId = "repo_a"
    model.threads[0].checkoutId = "checkout_a"
    let threadA = model.threads[0].id

    model.repoId = "repo_b"
    model.checkoutId = "checkout_b"
    model.newThread()
    let threadB = model.selectedThreadId!

    model.selectThread(threadA)
    model.page = .knowledge
    model.selectThread(threadB)

    XCTAssertEqual(model.page, .agent)
    XCTAssertEqual(model.repoId, "repo_b")
    XCTAssertEqual(
      model.navigationBackStack.last,
      NativeNavigationEntry(
        page: .knowledge, threadId: threadA, recordId: nil, repoId: "repo_a",
        checkoutId: "checkout_a"))

    model.goBack()

    XCTAssertEqual(model.page, .knowledge)
    XCTAssertEqual(model.selectedThreadId, threadA)
    XCTAssertEqual(model.repoId, "repo_a")
    XCTAssertEqual(model.checkoutId, "checkout_a")
  }

  @MainActor
  func testZenWorkspaceContextSurvivesAgentThreadSwitchAndAgentReentry() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    let threadA = model.threads[0].id
    model.threads[0].projectId = "PROJECT-A"
    model.threads[0].repoId = "repo-a"
    model.threads[0].checkoutId = "checkout-a"
    let threadC = ChatThread(repoId: "repo-c", checkoutId: "checkout-c", projectId: "PROJECT-C")
    model.threads.append(threadC)
    model.selectedThreadId = threadA
    model.selectedProjectId = "PROJECT-B"
    model.repoId = "repo-b"
    model.checkoutId = "checkout-b"
    model.page = .requirement
    model.zenMode = true

    model.show(.agent)
    XCTAssertEqual(
      model.navigationBackStack.last,
      NativeNavigationEntry(
        page: .requirement, threadId: threadA, recordId: nil,
        projectId: "PROJECT-B", repoId: "repo-b", checkoutId: "checkout-b",
        zenMode: true, zenScreen: .board, focusedRequirementId: nil))
    XCTAssertEqual(model.repoId, "repo-a")
    XCTAssertEqual(model.selectedProjectId, "PROJECT-A")
    model.selectThread(threadC.id)
    model.goBack()

    XCTAssertEqual(model.page, .requirement)
    XCTAssertTrue(model.zenMode)
    XCTAssertEqual(model.selectedThreadId, threadA)
    XCTAssertEqual(model.selectedProjectId, "PROJECT-B")
    XCTAssertEqual(model.repoId, "repo-b")
    XCTAssertEqual(model.checkoutId, "checkout-b")
    XCTAssertEqual(model.thread?.projectId, "PROJECT-A")
    XCTAssertEqual(model.thread?.repoId, "repo-a")
    XCTAssertEqual(model.thread?.checkoutId, "checkout-a")

    model.show(.agent)
    XCTAssertEqual(model.selectedProjectId, "PROJECT-A")
    XCTAssertEqual(model.repoId, "repo-a")
    XCTAssertEqual(model.checkoutId, "checkout-a")
    XCTAssertTrue(
      NativeWorkspace.agentThreadMatchesContext(
        model.thread, repoId: model.repoId, checkoutId: model.checkoutId,
        projectId: model.selectedProjectId
      ))
  }

  @MainActor
  func testBackToAgentRefreshesThreadCheckoutAfterZenProjectSwitch() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    let threadId = model.selectedThreadId!
    model.threads[0].projectId = "PROJECT-A"
    model.threads[0].repoId = "repo-a"
    model.threads[0].checkoutId = "checkout-a"
    model.selectedProjectId = "PROJECT-A"
    model.repoId = "repo-a"
    model.checkoutId = "checkout-a"
    model.page = .agent
    model.zenMode = false

    model.openWorkbench()
    model.selectedProjectId = "PROJECT-B"
    model.repoId = "repo-b"
    model.checkoutId = "checkout-b"
    model.invalidateProjectContextRequests()
    model.goBack()

    XCTAssertEqual(model.page, .agent)
    XCTAssertEqual(model.selectedThreadId, threadId)
    XCTAssertEqual(model.selectedProjectId, "PROJECT-A")
    XCTAssertEqual(model.repoId, "repo-a")
    XCTAssertEqual(model.checkoutId, "checkout-a")
    XCTAssertTrue(model.checkoutContextLoading)
  }

  @MainActor
  func testOpenProjectReusesMostRecentBoundConversation() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    model.threads[0].repoId = "repo_a"
    model.threads[0].checkoutId = "checkout_a"
    model.threads[0].updatedAt = Date(timeIntervalSince1970: 10)
    let older = model.threads[0].id

    model.repoId = "repo_a"
    model.checkoutId = "checkout_a"
    model.newThread()
    let newer = model.selectedThreadId!
    model.threads[0].updatedAt = Date(timeIntervalSince1970: 20)
    model.repoId = "repo_b"
    model.checkoutId = "checkout_b"
    model.newThread()
    let beforeCount = model.threads.count

    model.openProject("repo_a")

    XCTAssertEqual(model.selectedThreadId, newer)
    XCTAssertNotEqual(model.selectedThreadId, older)
    XCTAssertEqual(model.threads.count, beforeCount)
    XCTAssertEqual(model.repoId, "repo_a")
    XCTAssertEqual(model.checkoutId, "checkout_a")
  }

  @MainActor
  func testOpeningCheckoutReusesConversationFromExactWorktreeOnly() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    model.repoId = "repo_a"
    model.checkoutId = "checkout_primary"
    model.newThread()
    let primaryThread = model.selectedThreadId!
    model.repoId = "repo_a"
    model.checkoutId = "checkout_linked"
    model.newThread()
    let linkedThread = model.selectedThreadId!
    let originalCount = model.threads.count
    model.openCheckout(inProject: "repo_a", checkoutId: "checkout_primary")
    XCTAssertEqual(model.selectedThreadId, primaryThread)
    XCTAssertNotEqual(model.selectedThreadId, linkedThread)
    XCTAssertEqual(model.checkoutId, "checkout_primary")
    XCTAssertEqual(model.threads.count, originalCount)
  }

  @MainActor
  func testNewThreadInCurrentProjectUsesExistingCheckoutWithoutSecondRegistryPath() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    model.repoId = "repo_a"
    model.checkoutId = "checkout_a"
    let beforeCount = model.threads.count

    model.newThread(inProject: "repo_a")

    XCTAssertEqual(model.threads.count, beforeCount + 1)
    XCTAssertEqual(model.thread?.repoId, "repo_a")
    XCTAssertEqual(model.thread?.checkoutId, "checkout_a")
  }

  @MainActor
  func testStandaloneRequirementHandoffKeepsProjectWithoutRepository() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    model.selectedProjectId = "PROJECT-standalone"
    model.repoId = nil
    model.checkoutId = nil
    model.page = .agent
    model.zenMode = false
    model.newThreadForRequirement("REQ-standalone")
    XCTAssertEqual(model.thread?.projectId, "PROJECT-standalone")
    XCTAssertEqual(model.thread?.requirementId, "REQ-standalone")
    XCTAssertNil(model.thread?.repoId)
    XCTAssertNil(model.thread?.checkoutId)
    XCTAssertTrue(
      NativeWorkspace.agentThreadMatchesContext(
        model.thread, repoId: nil, checkoutId: nil, projectId: "PROJECT-standalone"))
  }

  @MainActor
  func testPlanningContextBindingRejectsMismatchedProjectAndRepository() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    let thread = ChatThread(repoId: "repo-a", checkoutId: "checkout-a", projectId: "PROJECT-A")
    model.threads = [thread]
    model.selectedThreadId = thread.id

    model.selectedProjectId = "PROJECT-B"
    model.repoId = "repo-b"
    model.bindCurrentThreadPlanningContext(
      requirementId: "REQ-b", planId: nil, projectId: "PROJECT-B", repoId: "repo-b"
    )
    XCTAssertNil(model.thread?.requirementId)
    XCTAssertNotNil(model.error)

    model.bindCurrentThreadPlanningContext(
      requirementId: "REQ-b", planId: nil, projectId: "PROJECT-A", repoId: "repo-b"
    )
    XCTAssertNil(model.thread?.requirementId)
    XCTAssertNotNil(model.error)

    // The Agent inspector uses the conversation's own scope even while
    // the global Project picker still points at another Project.
    model.bindCurrentThreadPlanningContext(
      requirementId: "REQ-a", planId: nil, projectId: "PROJECT-A", repoId: "repo-a"
    )
    XCTAssertEqual(model.thread?.requirementId, "REQ-a")
    XCTAssertNil(model.error)
  }

  @MainActor
  func testProjectContextSwitchInvalidatesPendingCheckoutResolutionWithoutChangingConversation() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    let sourceThreadId = model.selectedThreadId
    let requestGeneration = model.projectContextGeneration

    XCTAssertTrue(
      model.projectContextRequestIsCurrent(
        generation: requestGeneration, sourceThreadId: sourceThreadId
      ))

    // Zen can change repository/checkout context without changing the
    // selected Agent conversation. A pending Agent checkout lookup must
    // still become stale when that happens.
    model.invalidateProjectContextRequests()

    XCTAssertEqual(model.selectedThreadId, sourceThreadId)
    XCTAssertFalse(
      model.projectContextRequestIsCurrent(
        generation: requestGeneration, sourceThreadId: sourceThreadId
      ))
  }

  @MainActor
  func testProjectListRefreshGenerationRejectsStaleResponses() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    let older = model.beginProjectListRefresh()
    let newer = model.beginProjectListRefresh()
    XCTAssertFalse(model.projectListRequestIsCurrent(older))
    XCTAssertTrue(model.projectListRequestIsCurrent(newer))
  }

  @MainActor
  func testWorkspaceRefreshGenerationRejectsStaleResponses() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    let older = model.beginWorkspaceRefresh()
    let newer = model.beginWorkspaceRefresh()
    XCTAssertFalse(model.workspaceRefreshRequestIsCurrent(older))
    XCTAssertTrue(model.workspaceRefreshRequestIsCurrent(newer))
  }

  @MainActor
  func testSettingsOperationsInvalidatePendingWorkspaceRefreshes() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    let pendingRefresh = model.beginWorkspaceRefresh()

    model.invalidateWorkspaceRefreshRequests()
    XCTAssertFalse(model.workspaceRefreshRequestIsCurrent(pendingRefresh))

    let currentRefresh = model.beginWorkspaceRefresh()
    XCTAssertTrue(model.workspaceRefreshRequestIsCurrent(currentRefresh))
  }

  func testAutopilotStatusReadbackTreatsExplicitPreviousCheckoutAsReapproval() throws {
    func payload(
      runCheckoutId: String,
      grantCheckoutId: String,
      requiresReapproval: Bool,
      runtimeActive: Bool
    ) -> [String: Any] {
      let policy: [String: Any] = [
        "provider": "legacy-vendor",
        "model": "model-b",
        "maxTurns": 12,
        "maxToolCalls": 32,
        "checkpointPlanIds": [],
      ]
      let run: [String: Any] = [
        "repoId": "repo-a",
        "checkoutId": runCheckoutId,
        "requirementId": "REQ-A",
        "runId": "run-a",
        "status": "paused",
        "requirementRevision": 1,
        "stopReason": "max_turns_reached",
        "policy": policy,
        "usage": ["turns": 12, "toolCalls": 4, "totalTokens": 900],
        "evidenceRefs": [],
      ]
      let grant: [String: Any] = [
        "grantId": "grant-a",
        "constraints": ["checkoutId": grantCheckoutId] as [String: Any],
      ]
      return [
        "data": [
          "repoId": "repo-a",
          "requirementId": "REQ-A",
          "requirementRevision": 2,
          "approvedRevision": 1,
          "requiresReapproval": requiresReapproval,
          "provider": "legacy-vendor",
          "providerReady": true,
          "runtimeActive": runtimeActive,
          "policy": policy,
          "run": run,
          "grant": grant,
        ] as [String: Any]
      ]
    }

    let previousCheckout = try XCTUnwrap(
      NativeWorkspace.autopilotStatusReadbackDetail(
        payload(
          runCheckoutId: "checkout-old",
          grantCheckoutId: "checkout-old",
          requiresReapproval: true,
          runtimeActive: true
        ),
        repoId: "repo-a",
        checkoutId: "checkout-current",
        requirementId: "REQ-A"
      )
    )
    XCTAssertTrue(previousCheckout.requiresReapproval)
    XCTAssertFalse(previousCheckout.authorized)
    XCTAssertFalse(previousCheckout.runtimeActive)
    XCTAssertEqual(previousCheckout.runStatus, "paused")
    XCTAssertEqual(previousCheckout.runId, "run-a")
    XCTAssertEqual(previousCheckout.nextExecutionOperation(), "authorize")

    // The observed production response has a stale paused Run but no active Grant.
    // Its previous-checkout liveness must still never leak into this checkout.
    let previousCheckoutWithoutGrant = try XCTUnwrap(
      NativeWorkspace.autopilotStatusReadbackDetail(
        [
          "data": [
            "repoId": "repo-a",
            "requirementId": "REQ-A",
            "requirementRevision": 2,
            "requiresReapproval": true,
            "providerReady": true,
            "runtimeActive": true,
            "run": [
              "repoId": "repo-a",
              "checkoutId": "checkout-old",
              "requirementId": "REQ-A",
              "runId": "run-old",
              "status": "paused",
              "usage": ["turns": 12, "toolCalls": 4, "totalTokens": 900],
              "evidenceRefs": [],
            ],
          ] as [String: Any]
        ],
        repoId: "repo-a",
        checkoutId: "checkout-current",
        requirementId: "REQ-A"
      )
    )
    XCTAssertFalse(previousCheckoutWithoutGrant.authorized)
    XCTAssertFalse(previousCheckoutWithoutGrant.runtimeActive)
    XCTAssertTrue(previousCheckoutWithoutGrant.requiresReapproval)
    XCTAssertEqual(previousCheckoutWithoutGrant.nextExecutionOperation(), "authorize")

    let mismatchedGrant = try XCTUnwrap(
      NativeWorkspace.autopilotStatusReadbackDetail(
        payload(
          runCheckoutId: "checkout-current",
          grantCheckoutId: "checkout-old",
          requiresReapproval: true,
          runtimeActive: true
        ),
        repoId: "repo-a",
        checkoutId: "checkout-current",
        requirementId: "REQ-A"
      )
    )
    XCTAssertFalse(mismatchedGrant.authorized)
    XCTAssertFalse(mismatchedGrant.runtimeActive)
    XCTAssertTrue(mismatchedGrant.requiresReapproval)

    XCTAssertNil(
      NativeWorkspace.autopilotStatusReadbackDetail(
        payload(
          runCheckoutId: "checkout-old",
          grantCheckoutId: "checkout-old",
          requiresReapproval: false,
          runtimeActive: true
        ),
        repoId: "repo-a",
        checkoutId: "checkout-current",
        requirementId: "REQ-A"
      )
    )
  }

  func testAutopilotStatusReadbackPreservesCurrentCheckoutAuthority() throws {
    let policy: [String: Any] = [
      "provider": "legacy-vendor",
      "model": "model-b",
      "maxTurns": 12,
      "maxToolCalls": 32,
      "checkpointPlanIds": [],
    ]
    let value: [String: Any] = [
      "data": [
        "repoId": "repo-a",
        "requirementId": "REQ-A",
        "requirementRevision": 2,
        "approvedRevision": 2,
        "requiresReapproval": false,
        "providerReady": true,
        "runtimeActive": true,
        "policy": policy,
        "run": [
          "repoId": "repo-a",
          "checkoutId": "checkout-current",
          "requirementId": "REQ-A",
          "runId": "run-current",
          "status": "running",
          "policy": policy,
          "usage": ["turns": 2, "toolCalls": 3, "totalTokens": 100],
          "evidenceRefs": [],
        ],
        "grant": [
          "grantId": "grant-current",
          "constraints": ["checkoutId": "checkout-current"],
        ],
      ] as [String: Any]
    ]
    let status = try XCTUnwrap(
      NativeWorkspace.autopilotStatusReadbackDetail(
        value, repoId: "repo-a", checkoutId: "checkout-current", requirementId: "REQ-A"
      )
    )
    XCTAssertTrue(status.authorized)
    XCTAssertTrue(status.runtimeActive)
    XCTAssertFalse(status.requiresReapproval)
    XCTAssertEqual(status.nextExecutionOperation(), "pause")
  }

  @MainActor
  func testAutopilotRequestsAreFencedByProjectCheckoutAndContextGeneration() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    model.repoId = "repo_a"
    model.checkoutId = "checkout_a"
    let contextGeneration = model.projectContextGeneration
    let older = model.beginAutopilotRequest()

    XCTAssertTrue(
      NativeWorkspace.autopilotRequestIsCurrent(
        requestRepoId: "repo_a", currentRepoId: model.repoId,
        requestCheckoutId: "checkout_a", currentCheckoutId: model.checkoutId,
        requestGeneration: older, currentGeneration: model.autopilotRequestGeneration,
        requestContextGeneration: contextGeneration,
        currentContextGeneration: model.projectContextGeneration
      ))

    model.checkoutId = "checkout_b"
    XCTAssertFalse(
      NativeWorkspace.autopilotRequestIsCurrent(
        requestRepoId: "repo_a", currentRepoId: model.repoId,
        requestCheckoutId: "checkout_a", currentCheckoutId: model.checkoutId,
        requestGeneration: older, currentGeneration: model.autopilotRequestGeneration,
        requestContextGeneration: contextGeneration,
        currentContextGeneration: model.projectContextGeneration
      ))

    model.checkoutId = "checkout_a"
    model.clearRecordSelection()
    XCTAssertFalse(
      NativeWorkspace.autopilotRequestIsCurrent(
        requestRepoId: "repo_a", currentRepoId: model.repoId,
        requestCheckoutId: "checkout_a", currentCheckoutId: model.checkoutId,
        requestGeneration: older, currentGeneration: model.autopilotRequestGeneration,
        requestContextGeneration: contextGeneration,
        currentContextGeneration: model.projectContextGeneration
      ))

    let current = model.beginAutopilotRequest()
    model.invalidateProjectContextRequests()
    XCTAssertFalse(
      NativeWorkspace.autopilotRequestIsCurrent(
        requestRepoId: "repo_a", currentRepoId: model.repoId,
        requestCheckoutId: "checkout_a", currentCheckoutId: model.checkoutId,
        requestGeneration: current, currentGeneration: model.autopilotRequestGeneration,
        requestContextGeneration: contextGeneration,
        currentContextGeneration: model.projectContextGeneration
      ))
  }

  @MainActor
  func testSupersededAutopilotControlCannotUnlockNewContextRequest() throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    model.repoId = "repo_a"
    model.checkoutId = "checkout_a"
    let oldContextGeneration = model.projectContextGeneration
    let oldRequest = try XCTUnwrap(model.beginAutopilotControlRequest())
    XCTAssertTrue(model.autopilotLoading)
    XCTAssertTrue(model.autopilotControlPending)

    model.repoId = "repo_b"
    model.checkoutId = "checkout_b"
    model.invalidateProjectContextRequests()
    model.invalidateAutopilotRequests()
    XCTAssertFalse(model.autopilotLoading)
    XCTAssertFalse(model.autopilotControlPending)

    let newContextGeneration = model.projectContextGeneration
    let newRequest = try XCTUnwrap(model.beginAutopilotControlRequest())
    XCTAssertTrue(model.autopilotLoading)
    XCTAssertTrue(model.autopilotControlPending)

    model.finishAutopilotControlRequest(
      oldRequest, repoId: "repo_a", checkoutId: "checkout_a",
      contextGeneration: oldContextGeneration
    )
    XCTAssertTrue(model.autopilotLoading)
    XCTAssertTrue(model.autopilotControlPending)

    model.finishAutopilotControlRequest(
      newRequest, repoId: "repo_b", checkoutId: "checkout_b",
      contextGeneration: newContextGeneration
    )
    XCTAssertFalse(model.autopilotLoading)
    XCTAssertFalse(model.autopilotControlPending)
  }

  @MainActor
  func testAutopilotUnknownOutcomeIsScopedToRequirementAndExecutionContext() throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    model.selectedProjectId = "project-a"
    model.repoId = "repo-a"
    model.checkoutId = "checkout-a"

    model.markAutopilotOutcomeUnknown(
      projectId: "project-a", repoId: "repo-a", checkoutId: "checkout-a", requirementId: "REQ-A"
    )
    model.markAutopilotOutcomeUnknown(
      projectId: "project-a", repoId: "repo-a", checkoutId: "checkout-a", requirementId: "REQ-B"
    )
    XCTAssertTrue(model.autopilotOutcomeUnknown(for: "REQ-A"))
    XCTAssertFalse(model.autopilotOutcomeUnknown(for: "REQ-C"))
    XCTAssertEqual(model.unresolvedAutopilotRequirementIds, Set(["REQ-A", "REQ-B"]))

    // A successful readback for another Requirement must not clear REQ-A.
    model.resolveAutopilotOutcomeUnknown(
      projectId: "project-a", repoId: "repo-a", checkoutId: "checkout-a", requirementId: "REQ-B"
    )
    XCTAssertTrue(model.autopilotOutcomeUnknown(for: "REQ-A"))
    XCTAssertEqual(model.unresolvedAutopilotRequirementIds, Set(["REQ-A"]))

    // Selection and page/context request invalidation are not execution readbacks.
    model.selectedRecord = "requirement-b"
    model.invalidateAutopilotRequests()
    model.invalidateProjectContextRequests()
    XCTAssertTrue(model.autopilotOutcomeUnknown(for: "REQ-A"))

    // The marker is hidden in a different project context, but retained for return.
    model.selectedProjectId = "project-b"
    XCTAssertFalse(model.autopilotOutcomeUnknown(for: "REQ-A"))
    XCTAssertTrue(model.unresolvedAutopilotRequirementIds.isEmpty)
    model.selectedProjectId = "project-a"
    XCTAssertTrue(model.autopilotOutcomeUnknown(for: "REQ-A"))
    model.repoId = "repo-b"
    XCTAssertFalse(model.autopilotOutcomeUnknown(for: "REQ-A"))
    model.repoId = "repo-a"
    XCTAssertTrue(model.autopilotOutcomeUnknown(for: "REQ-A"))
    model.checkoutId = "checkout-b"
    XCTAssertFalse(model.autopilotOutcomeUnknown(for: "REQ-A"))
    model.checkoutId = "checkout-a"
    XCTAssertTrue(model.autopilotOutcomeUnknown(for: "REQ-A"))

    // Only an exact context + Requirement readback resolves the marker.
    model.resolveAutopilotOutcomeUnknown(
      projectId: "project-b", repoId: "repo-a", checkoutId: "checkout-a", requirementId: "REQ-A"
    )
    XCTAssertTrue(model.autopilotOutcomeUnknown(for: "REQ-A"))
    model.resolveAutopilotOutcomeUnknown(
      projectId: "project-a", repoId: "repo-a", checkoutId: "checkout-a", requirementId: "REQ-A"
    )
    XCTAssertFalse(model.autopilotOutcomeUnknown(for: "REQ-A"))
    XCTAssertTrue(model.unresolvedAutopilotRequirementIds.isEmpty)
  }

  @MainActor
  func testKnowledgeSearchGenerationRejectsSupersededQueriesAndContextChanges() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    model.repoId = "repo_a"
    model.checkoutId = "checkout_a"
    model.page = .knowledge
    model.knowledgeQuery = "first"
    let contextGeneration = model.projectContextGeneration
    let older = model.beginKnowledgeSearch()

    model.knowledgeQuery = "latest"
    let latest = model.beginKnowledgeSearch()
    XCTAssertFalse(
      model.knowledgeSearchRequestIsCurrent(
        older, repoId: "repo_a", checkoutId: "checkout_a", query: "first",
        contextGeneration: contextGeneration
      ))
    XCTAssertTrue(
      model.knowledgeSearchRequestIsCurrent(
        latest, repoId: "repo_a", checkoutId: "checkout_a", query: "latest",
        contextGeneration: contextGeneration
      ))

    model.checkoutId = "checkout_b"
    XCTAssertFalse(
      model.knowledgeSearchRequestIsCurrent(
        latest, repoId: "repo_a", checkoutId: "checkout_a", query: "latest",
        contextGeneration: contextGeneration
      ))
    model.checkoutId = "checkout_a"
    model.knowledgeLoading = true
    model.invalidateProjectContextRequests()
    XCTAssertFalse(model.knowledgeLoading)
    XCTAssertFalse(
      model.knowledgeSearchRequestIsCurrent(
        latest, repoId: "repo_a", checkoutId: "checkout_a", query: "latest",
        contextGeneration: contextGeneration
      ))

    let currentContext = model.projectContextGeneration
    let current = model.beginKnowledgeSearch()
    XCTAssertTrue(
      model.knowledgeSearchRequestIsCurrent(
        current, repoId: "repo_a", checkoutId: "checkout_a", query: "latest",
        contextGeneration: currentContext
      ))
    model.page = .agent
    XCTAssertFalse(
      model.knowledgeSearchRequestIsCurrent(
        current, repoId: "repo_a", checkoutId: "checkout_a", query: "latest",
        contextGeneration: currentContext
      ))
    model.repoId = "repo_b"
    XCTAssertFalse(
      model.knowledgeSearchRequestIsCurrent(
        current, repoId: "repo_a", checkoutId: "checkout_a", query: "latest",
        contextGeneration: currentContext
      ))
  }

  @MainActor
  func testProjectAndPlanningRefreshFencesRejectStaleResponses() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    model.repoId = "repo_a"
    model.checkoutId = "checkout_a"
    let oldRepository = model.beginProjectRepositoryRefresh()
    let currentRepository = model.beginProjectRepositoryRefresh()
    XCTAssertFalse(
      model.projectRepositoryRequestIsCurrent(
        oldRepository, repoId: "repo_a", requestedCheckoutId: "checkout_a"
      ))
    XCTAssertTrue(
      model.projectRepositoryRequestIsCurrent(
        currentRepository, repoId: "repo_a", requestedCheckoutId: "checkout_a"
      ))
    model.checkoutId = "checkout_b"
    XCTAssertFalse(
      model.projectRepositoryRequestIsCurrent(
        currentRepository, repoId: "repo_a", requestedCheckoutId: "checkout_a"
      ))
    let latestRepository = model.beginProjectRepositoryRefresh()
    XCTAssertTrue(
      model.projectRepositoryRequestIsCurrent(
        latestRepository, repoId: "repo_a", requestedCheckoutId: "checkout_b"
      ))
    model.repoId = "repo_b"
    XCTAssertFalse(
      model.projectRepositoryRequestIsCurrent(
        latestRepository, repoId: "repo_a", requestedCheckoutId: "checkout_b"
      ))

    model.repoId = "repo_a"
    model.page = .requirement
    let contextGeneration = model.projectContextGeneration
    let oldPage = model.beginPlanningPageRefresh()
    let currentPage = model.beginPlanningPageRefresh()
    XCTAssertFalse(
      model.planningPageRequestIsCurrent(
        oldPage, repoId: "repo_a", page: .requirement, contextGeneration: contextGeneration
      ))
    XCTAssertTrue(
      model.planningPageRequestIsCurrent(
        currentPage, repoId: "repo_a", page: .requirement, contextGeneration: contextGeneration
      ))
    model.page = .plan
    XCTAssertFalse(
      model.planningPageRequestIsCurrent(
        currentPage, repoId: "repo_a", page: .requirement, contextGeneration: contextGeneration
      ))
    model.page = .requirement
    model.invalidateProjectContextRequests()
    XCTAssertFalse(
      model.planningPageRequestIsCurrent(
        currentPage, repoId: "repo_a", page: .requirement, contextGeneration: contextGeneration
      ))
    let latestPage = model.beginPlanningPageRefresh()
    XCTAssertTrue(
      model.planningPageRequestIsCurrent(
        latestPage, repoId: "repo_a", page: .requirement,
        contextGeneration: model.projectContextGeneration
      ))
    model.repoId = "repo_b"
    XCTAssertFalse(
      model.planningPageRequestIsCurrent(
        latestPage, repoId: "repo_a", page: .requirement,
        contextGeneration: model.projectContextGeneration
      ))
  }

  func testProjectCheckoutRequestFenceRejectsCollapsedAndReopenedSameRepository() {
    XCTAssertTrue(
      NativeWorkspace.projectCheckoutRequestIsCurrent(
        requestGeneration: 7, currentGeneration: 7, requestedRepoId: "repo_a",
        expandedRepoId: "repo_a"
      ))
    XCTAssertFalse(
      NativeWorkspace.projectCheckoutRequestIsCurrent(
        requestGeneration: 7, currentGeneration: 8, requestedRepoId: "repo_a",
        expandedRepoId: "repo_a"
      ))
    XCTAssertFalse(
      NativeWorkspace.projectCheckoutRequestIsCurrent(
        requestGeneration: 7, currentGeneration: 7, requestedRepoId: "repo_a", expandedRepoId: nil
      ))
  }

  @MainActor
  func testZenGitHubBoardRefreshGenerationRejectsStaleResultsAndCleanup() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    model.repoId = "repo_a"
    let older = model.beginZenGitHubBoardRefresh()
    let newer = model.beginZenGitHubBoardRefresh()

    XCTAssertFalse(model.zenGitHubBoardRequestIsCurrent(older, repoId: "repo_a"))
    XCTAssertTrue(model.zenGitHubBoardRequestIsCurrent(newer, repoId: "repo_a"))
    model.finishZenGitHubBoardRefresh(older)
    XCTAssertTrue(model.zenGitHubBoardLoading)
    model.repoId = "repo_b"
    XCTAssertFalse(model.zenGitHubBoardRequestIsCurrent(newer, repoId: "repo_a"))
    model.finishZenGitHubBoardRefresh(newer)
    XCTAssertFalse(model.zenGitHubBoardLoading)
  }

  @MainActor
  func testPluginsPageRefreshGenerationLoadsLatestProjectAndCleansStaleState() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    model.page = .plugins
    model.repoId = "repo_a"
    let older = model.beginPluginsPageRefresh()
    let newer = model.beginPluginsPageRefresh()

    XCTAssertFalse(model.pluginsPageRequestIsCurrent(older, repoId: "repo_a"))
    XCTAssertTrue(model.pluginsPageRequestIsCurrent(newer, repoId: "repo_a"))
    model.finishPluginsPageRefresh(older)
    XCTAssertTrue(model.pluginsLoading)
    model.repoId = "repo_b"
    XCTAssertFalse(model.pluginsPageRequestIsCurrent(newer, repoId: "repo_a"))
    model.finishPluginsPageRefresh(newer)
    XCTAssertFalse(model.pluginsLoading)
  }

  @MainActor
  func testPageTransitionClearsOnlyStalePageError() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    model.page = .agent
    model.error = "agent error"

    model.show(.agent)
    XCTAssertEqual(model.error, "agent error")

    model.show(.settings)
    XCTAssertNil(model.error)
  }

  @MainActor
  func testConversationSearchToggleOwnsNavigationAndClearSemantics() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    model.page = .settings
    model.search = "provider"

    model.toggleConversationSearch()
    XCTAssertEqual(model.page, .agent)
    XCTAssertTrue(model.showSearch)
    XCTAssertEqual(model.search, "provider")

    model.toggleConversationSearch()
    XCTAssertFalse(model.showSearch)
    XCTAssertEqual(model.search, "")
  }

  @MainActor
  func testNewThreadLeavesGlobalSearchAndSelectsVisibleDraft() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    model.showSearch = true
    model.search = "no-matching-title"

    model.newThread()

    XCTAssertFalse(model.showSearch)
    XCTAssertEqual(model.search, "")
    XCTAssertEqual(model.visibleThreads.first?.id, model.selectedThreadId)
  }

  @MainActor
  func testThreadDeleteOnlyRemovesLocalTargetAndKeepsSelectionDeterministic() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    let first = model.selectedThreadId!
    model.threads[0].repoId = "repo_a"
    model.threads[0].checkoutId = "checkout_a"
    model.newThread()
    let selected = model.selectedThreadId!
    model.threads[0].repoId = "repo_b"
    model.threads[0].checkoutId = "checkout_b"

    model.deleteThread(first)
    XCTAssertEqual(model.threads.count, 1)
    XCTAssertEqual(model.selectedThreadId, selected)
    XCTAssertEqual(model.threads[0].id, selected)

    model.draft = "stale draft"
    model.agentChanges = AgentGitDiff(
      repoId: "repo_b", checkoutId: "checkout_b", branch: "main", head: "abc",
      staged: false, paths: [], nameOnly: ["A.swift"],
      stat: "", patch: "diff", truncated: false, untracked: []
    )
    model.changesLoading = true
    model.knowledgeLoading = true
    model.threads.append(ChatThread(repoId: "repo_c", checkoutId: "checkout_c"))
    let fallback = model.threads.last!.id
    model.deleteThread(selected)
    XCTAssertEqual(model.selectedThreadId, fallback)
    XCTAssertEqual(model.repoId, "repo_c")
    XCTAssertEqual(model.checkoutId, "checkout_c")
    XCTAssertEqual(model.draft, "")
    XCTAssertNil(model.agentChanges)
    XCTAssertFalse(model.changesLoading)
    XCTAssertFalse(model.knowledgeLoading)

    model.deleteThread(fallback)
    XCTAssertEqual(model.threads.count, 1)
    XCTAssertNotEqual(model.selectedThreadId, fallback)
    XCTAssertTrue(model.threads[0].messages.isEmpty)
  }

  func testAgentTurnFailureSeparatesSafeCancelFromEffectReconciliation() {
    let cancelled = NativeWorkspace.agentTurnFailure("FORGE_DESKTOP_API_TURN_CANCELLED")
    XCTAssertEqual(cancelled.message, "请求已取消。")
    XCTAssertFalse(cancelled.effectReviewRequired)

    let afterTool = NativeWorkspace.agentTurnFailure(
      "FORGE_DESKTOP_API_TURN_CANCELLED_AFTER_TOOL:forge-desktop-api-42"
    )
    XCTAssertTrue(afterTool.message.contains("forge-desktop-api-42"))
    XCTAssertTrue(afterTool.effectReviewRequired)

    let failedAfterTool = NativeWorkspace.agentTurnFailure(
      "FORGE_DESKTOP_API_TURN_FAILED_AFTER_TOOL:forge-desktop-api-77:FORGE_DESKTOP_API_HTTP_503"
    )
    XCTAssertTrue(failedAfterTool.message.contains("forge-desktop-api-77"))
    XCTAssertFalse(failedAfterTool.message.contains("HTTP_503"))
    XCTAssertTrue(failedAfterTool.effectReviewRequired)

    let reconcile = NativeWorkspace.agentTurnFailure(
      "FORGE_DESKTOP_LOCAL_EFFECT_RECONCILIATION_REQUIRED:forge-desktop-api-99:timeout"
    )
    XCTAssertTrue(reconcile.message.contains("forge-desktop-api-99"))
    XCTAssertFalse(reconcile.message.contains("timeout"))
    XCTAssertTrue(reconcile.effectReviewRequired)

    let readOnlyTimeout = NativeWorkspace.agentTurnFailure(
      "FORGE_DESKTOP_LOCAL_TOOL_OUTCOME_UNKNOWN", toolName: "git_status"
    )
    XCTAssertTrue(readOnlyTimeout.message.contains("git_status"))
    XCTAssertTrue(readOnlyTimeout.message.contains("结果未确认"))
    let readTimeout = NativeWorkspace.agentTurnFailure(
      "FORGE_DESKTOP_LOCAL_TOOL_TIMEOUT", toolName: "git_status"
    )
    XCTAssertTrue(readTimeout.message.contains("只读查询超时"))
    XCTAssertFalse(readTimeout.effectReviewRequired)
    XCTAssertFalse(readOnlyTimeout.effectReviewRequired)

    let effectTimeout = NativeWorkspace.agentTurnFailure(
      "FORGE_DESKTOP_LOCAL_EFFECT_RECONCILIATION_REQUIRED:forge-desktop-api-101:FORGE_DESKTOP_LOCAL_TOOL_OUTCOME_UNKNOWN",
      toolName: "apply_patch"
    )
    XCTAssertTrue(effectTimeout.message.contains("forge-desktop-api-101"))
    XCTAssertTrue(effectTimeout.effectReviewRequired)

    let unknown = NativeWorkspace.agentTurnFailure("CUSTOM_PROVIDER_ERROR")
    XCTAssertEqual(unknown.message, "CUSTOM_PROVIDER_ERROR")
    XCTAssertTrue(unknown.effectReviewRequired)
  }

  func testApiToolProgressEventsReconcileByToolCallId() {
    let started = NativeWorkspace.apiToolProgressEvents(
      [],
      payload: ["name": "git_status", "phase": "started", "toolCallId": "call-1"],
      now: "started-at"
    )
    XCTAssertEqual(started.count, 1)
    XCTAssertEqual(started.first?.status, "running")

    let output = NativeWorkspace.apiToolProgressEvents(
      started,
      payload: [
        "name": "git_status", "phase": "output", "toolCallId": "call-1",
        "output": "{\"stdoutTail\":\"Tests passed\"}",
      ],
      now: "output-at"
    )
    XCTAssertEqual(output.count, 1)
    XCTAssertEqual(output.first?.status, "output")
    XCTAssertNil(output.first?.completedAt)
    XCTAssertEqual(output.first?.output, "{\"stdoutTail\":\"Tests passed\"}")
    XCTAssertEqual(output.first?.outputTruncated, false)

    let finished = NativeWorkspace.apiToolProgressEvents(
      output,
      payload: ["name": "git_status", "phase": "unknown", "toolCallId": "call-1"],
      now: "finished-at"
    )
    XCTAssertEqual(finished.count, 1)
    XCTAssertEqual(finished.first?.status, "unknown")
    XCTAssertEqual(finished.first?.startedAt, "started-at")
    XCTAssertEqual(finished.first?.completedAt, "finished-at")
    XCTAssertEqual(finished.first?.toolCallId, "call-1")

    let terminalReceipt = NativeWorkspace.apiToolProgressEvents(
      output,
      payload: ["name": "git_status", "phase": "completed", "toolCallId": "call-1"],
      now: "completed-at"
    )
    XCTAssertEqual(terminalReceipt.count, 1)
    XCTAssertEqual(terminalReceipt.first?.status, "completed")
    XCTAssertEqual(terminalReceipt.first?.startedAt, "started-at")
    XCTAssertEqual(terminalReceipt.first?.completedAt, "completed-at")
    XCTAssertEqual(terminalReceipt.first?.output, "{\"stdoutTail\":\"Tests passed\"}")

    let canonicalReceipts =
      NativeWorkspace.apiActivityEvents(
        [
          ["name": "git_status", "ok": true, "toolCallId": "call-1"]
        ] as [[String: Any]]) ?? []
    let mergedReceipts = NativeWorkspace.mergeActivityReceipts(
      terminalReceipt, receipts: canonicalReceipts
    )
    XCTAssertEqual(mergedReceipts.first?.output, "{\"stdoutTail\":\"Tests passed\"}")

    let truncatedStreaming = AgentLiveActivityEvent(
      phase: "tool", label: "read_file", detail: "README.md", status: "completed",
      startedAt: "start", completedAt: "end", toolCallId: "call-truncated",
      output: String(repeating: "x", count: 2_000), outputTruncated: true
    )
    let canonicalReceipt = AgentLiveActivityEvent(
      phase: "tool", label: "read_file", detail: "README.md", status: "completed",
      startedAt: "receipt-start", completedAt: "receipt-end", toolCallId: "call-truncated",
      output: "canonical output"
    )
    let mergedTruncation = NativeWorkspace.mergeActivityReceipts(
      [truncatedStreaming], receipts: [canonicalReceipt]
    )
    XCTAssertEqual(mergedTruncation.first?.outputTruncated, true)

    let oversized = NativeWorkspace.apiToolProgressEvents(
      [],
      payload: [
        "name": "git_status", "phase": "output", "toolCallId": "call-large",
        "output": String(repeating: "x", count: 2_500),
      ],
      now: "large-output-at"
    )
    XCTAssertEqual(oversized.first?.output?.count, 2_000)
    XCTAssertEqual(oversized.first?.outputTruncated, true)
    let atLimit = NativeWorkspace.apiToolProgressEvents(
      [],
      payload: [
        "name": "read_file", "phase": "output", "toolCallId": "call-limit",
        "output": String(repeating: "z", count: 2_000),
      ], now: "at-limit"
    )
    XCTAssertEqual(atLimit.first?.outputTruncated, false)
    XCTAssertEqual(
      NativeWorkspace.activityOutputTruncationLabel(for: try XCTUnwrap(atLimit.first)),
      "输出达到 2,000 字符上限，可能已截断"
    )

    let canonicalOversized =
      NativeWorkspace.apiActivityEvents(
        [
          [
            "name": "read_file", "ok": true, "output": String(repeating: "y", count: 2_500),
          ]
        ] as [[String: Any]]) ?? []
    XCTAssertEqual(canonicalOversized.first?.output?.count, 2_000)
    XCTAssertEqual(canonicalOversized.first?.outputTruncated, true)

    let distinct = NativeWorkspace.apiToolProgressEvents(
      finished,
      payload: ["name": "git_status", "phase": "started", "toolCallId": "call-2"],
      now: "second-start"
    )
    XCTAssertEqual(distinct.count, 2)
    XCTAssertNotEqual(distinct[0].id, distinct[1].id)

    let pending = NativeWorkspace.apiToolProgressEvents(
      [],
      payload: [
        "name": "run_command", "phase": "running",
        "processId": "proc_abc_123", "requestId": "effect-1", "toolCallId": "call-3",
      ],
      now: "pending-at"
    )
    XCTAssertEqual(pending.first?.detail, "proc_abc_123")
    let completed = NativeWorkspace.apiToolProgressEvents(
      pending,
      payload: [
        "name": "run_command", "phase": "completed",
        "processId": "proc_abc_123", "requestId": "effect-1", "toolCallId": "call-3",
      ],
      now: "completed-at"
    )
    XCTAssertEqual(completed.count, 1)
    XCTAssertEqual(completed.first?.detail, "proc_abc_123")
    XCTAssertEqual(completed.first?.status, "completed")
  }

  func testApiActivityReceiptsPreserveRecordedTimingForCallDisplay() throws {
    let startedAt = "2026-11-25T00:00:00.000Z"
    let completedAt = "2026-11-25T00:00:01.260Z"
    let receipt = NativeWorkspace.apiActivityEvents(
      [
        [
          "name": "read_file", "ok": true, "toolCallId": "call-timed",
          "startedAt": startedAt, "completedAt": completedAt,
        ]
      ] as [[String: Any]]
    )
    let event = try XCTUnwrap(receipt?.first)
    XCTAssertEqual(event.startedAt, startedAt)
    XCTAssertEqual(event.completedAt, completedAt)
    XCTAssertEqual(event.durationLabel, "1.3 s")

    let fastEvent = AgentLiveActivityEvent(
      phase: "tool", label: "git_status", detail: nil, status: "completed",
      startedAt: "2026-11-25T00:00:00.000Z",
      completedAt: "2026-11-25T00:00:00.350Z", toolCallId: "call-fast"
    )
    XCTAssertEqual(fastEvent.durationLabel, "350 ms")

    let runningEvent = AgentLiveActivityEvent(
      phase: "tool", label: "git_status", detail: nil, status: "running",
      startedAt: startedAt, completedAt: nil, toolCallId: "call-running"
    )
    XCTAssertNil(runningEvent.durationLabel)

    let legacyReceipt = NativeWorkspace.apiActivityEvents(
      [["name": "git_status", "ok": true]] as [[String: Any]]
    )
    XCTAssertNil(legacyReceipt?.first?.durationLabel)
  }

  func testCommandActivityOutputSeparatesStdoutStderrAndProcessResult() {
    let event = AgentLiveActivityEvent(
      phase: "tool", label: "run_command", detail: "lightweight:process-id",
      status: "completed", startedAt: "start", completedAt: "end", toolCallId: "call-1",
      output: """
        {"ok":true,"result":{"status":"failed","exitCode":2,"timedOut":true,"cancelled":false,"stdoutTail":"Build started","stderrTail":"Compiler error"}}
        """
    )
    XCTAssertEqual(
      NativeWorkspace.activityOutputText(for: event),
      "stdout\nBuild started\n\nstderr\nCompiler error\n\nProcess: failed\n\nExit code: 2\n\nTimed out"
    )
    XCTAssertNil(NativeWorkspace.activityOutputTruncationLabel(for: event))
  }

  func testCommandActivityOutputMarksTransformedTextTruncation() throws {
    let payload: [String: Any] = [
      "ok": true, "result": ["stdoutTail": String(repeating: "x", count: 2_100)],
    ]
    let data = try JSONSerialization.data(withJSONObject: payload)
    let output = try XCTUnwrap(String(data: data, encoding: .utf8))
    let event = AgentLiveActivityEvent(
      phase: "tool", label: "run_command", detail: "proc-1", status: "completed",
      startedAt: "start", completedAt: "end", toolCallId: "call-long",
      output: output, outputTruncated: false
    )
    let presentation = try XCTUnwrap(NativeWorkspace.activityOutputPresentation(for: event))
    XCTAssertEqual(presentation.text.count, 2_000)
    XCTAssertEqual(presentation.truncationLabel, "输出已截断 · 仅保留前 2,000 字符")
  }

  func testOtherToolActivityOutputRemainsUnchanged() {
    let event = AgentLiveActivityEvent(
      phase: "tool", label: "read_file", detail: "README.md",
      status: "completed", startedAt: "start", completedAt: "end", toolCallId: "call-2",
      output: "{\"ok\":true,\"result\":{\"content\":\"hello\"}}"
    )
    XCTAssertEqual(
      NativeWorkspace.activityOutputText(for: event),
      "{\"ok\":true,\"result\":{\"content\":\"hello\"}}"
    )
  }

  func testLegacyAgentActivityEventDecodesWithoutOutput() throws {
    let data = Data(
      #"{"phase":"tool","label":"git_status","detail":null,"status":"completed","startedAt":"start","completedAt":null,"toolCallId":"legacy"}"#
        .utf8)
    let event = try JSONDecoder().decode(AgentLiveActivityEvent.self, from: data)
    XCTAssertNil(event.output)
    XCTAssertNil(event.outputTruncated)
  }

  func testFailedToolProgressIsPersistableAsUnknown() {
    let running = AgentLiveActivityEvent(
      phase: "tool", label: "apply_patch", detail: "request-1",
      status: "running", startedAt: "started-at", completedAt: nil,
      toolCallId: "call-1"
    )
    let finalized = NativeWorkspace.finalizeFailedToolEvents([running], now: "failed-at")
    XCTAssertEqual(finalized.count, 1)
    XCTAssertEqual(finalized.first?.status, "unknown")
    XCTAssertEqual(finalized.first?.completedAt, "failed-at")
    XCTAssertEqual(finalized.first?.detail, "request-1")

    let output = AgentLiveActivityEvent(
      phase: "tool", label: "apply_patch", detail: "request-2",
      status: "output", startedAt: "started-at", completedAt: nil, toolCallId: "call-2",
      output: "bounded tool result", outputTruncated: true
    )
    let outputFinalized = NativeWorkspace.finalizeFailedToolEvents([output], now: "failed-at")
    XCTAssertEqual(outputFinalized.first?.status, "unknown")
    XCTAssertEqual(outputFinalized.first?.completedAt, "failed-at")
    XCTAssertEqual(outputFinalized.first?.output, "bounded tool result")
    XCTAssertEqual(outputFinalized.first?.outputTruncated, true)
  }

  @MainActor
  func testInterruptedEffectDoesNotRefillOriginalExecutionPrompt() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    let id = model.selectedThreadId!
    let running = AgentLiveActivityEvent(
      phase: "tool", label: "run_command", detail: "proc_example_123",
      status: "running", startedAt: "t1", completedAt: nil, toolCallId: "call-1"
    )
    let unknown = NativeWorkspace.finalizeFailedToolEvents([running], now: "failed-at")
    let incomplete = ChatMessage(
      role: "assistant", text: "Process ID: proc_example_123",
      toolActivityCount: 1, activityEvents: unknown, incomplete: true)
    let requiresReview = NativeWorkspace.failedTurnNeedsReview(
      incomplete, effectReviewRequired: true)
    XCTAssertTrue(requiresReview)
    XCTAssertFalse(
      model.restoreFailedComposer(
        conversationId: id, prompt: "run command again", imageURLs: [],
        contextPaths: [], requiresReview: requiresReview
      ))
    XCTAssertEqual(model.draft, "")
    XCTAssertEqual(model.pendingContextPaths, [])
    XCTAssertEqual(model.pendingImageURLs, [])
    XCTAssertTrue(NativeWorkspace.incompleteTurnRequiresReview(incomplete))
    XCTAssertTrue(NativeWorkspace.incompleteTurnContinuationPrompt.contains("不要重放"))

    // Even fully completed tool receipts may have already changed files;
    // only a failed turn with verified no-tool coverage can be refilled.
    let completed = AgentLiveActivityEvent(
      phase: "tool", label: "apply_patch", detail: "request-1", status: "completed",
      startedAt: "t1", completedAt: "t2", toolCallId: "call-2"
    )
    let finished = ChatMessage(
      role: "assistant", text: "interrupted",
      toolActivityCount: 1, activityEvents: [completed], incomplete: true)
    XCTAssertTrue(NativeWorkspace.failedTurnNeedsReview(finished, effectReviewRequired: false))
    let noTools = ChatMessage(
      role: "assistant", text: "no tools ran",
      toolActivityCount: 0, activityEvents: [], incomplete: true)
    XCTAssertFalse(NativeWorkspace.failedTurnNeedsReview(noTools, effectReviewRequired: false))
    XCTAssertTrue(
      model.restoreFailedComposer(
        conversationId: id, prompt: "retry read-only", imageURLs: [],
        contextPaths: [], requiresReview: false
      ))
    XCTAssertEqual(model.draft, "retry read-only")
  }

  @MainActor
  func testFailedComposerRecoveryNeverOverwritesNewInput() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    let id = model.selectedThreadId!
    let image = URL(fileURLWithPath: "/tmp/example.png")

    XCTAssertTrue(
      model.restoreFailedComposer(
        conversationId: id, prompt: "retry me", imageURLs: [image],
        contextPaths: ["Sources/App.swift"]
      ))
    XCTAssertEqual(model.draft, "retry me")
    XCTAssertEqual(model.pendingImageURLs, [image])
    XCTAssertEqual(model.pendingContextPaths, ["Sources/App.swift"])

    model.draft = "new user input"
    model.pendingImageURLs = []
    model.pendingContextPaths = []
    XCTAssertFalse(
      model.restoreFailedComposer(
        conversationId: id, prompt: "stale failed prompt", imageURLs: [], contextPaths: []
      ))
    XCTAssertEqual(model.draft, "new user input")
  }

  @MainActor
  func testReeditRestoresValidRepositoryContextButNeverFabricatesImages() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let nested = root.appendingPathComponent("Sources")
    let file = nested.appendingPathComponent("Agent.swift")
    defer { try? FileManager.default.removeItem(at: root) }
    try FileManager.default.createDirectory(at: nested, withIntermediateDirectories: true)
    try Data("source".utf8).write(to: file)

    let model = NativeWorkspace(store: root.appendingPathComponent("conversations.json"))
    model.checkoutRoot = root
    let message = ChatMessage(
      role: "user", text: "change this",
      attachmentNames: ["screen.png"], contextPaths: ["Sources/Agent.swift"]
    )

    model.reeditMessage(message)

    XCTAssertEqual(model.draft, "change this")
    XCTAssertEqual(model.pendingContextPaths, ["Sources/Agent.swift"])
    XCTAssertTrue(model.pendingImageURLs.isEmpty)
    XCTAssertTrue(model.error?.contains("重新附加图片") == true)

    model.busy = true
    model.draft = "keep current"
    model.reeditMessage(ChatMessage(role: "user", text: "must not overwrite"))
    XCTAssertEqual(model.draft, "keep current")
  }

  @MainActor
  func testReeditRestoresOnlyExistingExplicitImagePathsAndRespectsProviderCapability() throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    let image = folder.appendingPathComponent("screen.png")
    try Data("image".utf8).write(to: image)
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    let message = ChatMessage(
      role: "user", text: "inspect this image",
      attachmentNames: ["screen.png"], attachmentPaths: [image.path]
    )

    model.reeditMessage(message)
    XCTAssertEqual(model.pendingImageURLs, [image])
    XCTAssertTrue(model.error?.contains("Forge Native Agent 暂不支持图片输入") == true)
  }

  @MainActor
  func testReeditReportsMissingExplicitImagePathsInsteadOfRestoringThem() throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let missing = folder.appendingPathComponent("missing.png")
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    model.reeditMessage(
      ChatMessage(
        role: "user", text: "inspect this image",
        attachmentNames: ["missing.png"], attachmentPaths: [missing.path]
      ))
    XCTAssertTrue(model.pendingImageURLs.isEmpty)
    XCTAssertTrue(model.error?.contains("已移动、删除") == true)
  }

  @MainActor
  func testAttachmentSelectionRejectsUnsupportedImagesAndAcceptsCheckoutFiles() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let nested = root.appendingPathComponent("Sources")
    let first = nested.appendingPathComponent("First.swift")
    let second = nested.appendingPathComponent("Second.swift")
    defer { try? FileManager.default.removeItem(at: root) }
    try FileManager.default.createDirectory(at: nested, withIntermediateDirectories: true)
    try Data("one".utf8).write(to: first)
    try Data("two".utf8).write(to: second)

    let model = NativeWorkspace(store: root.appendingPathComponent("conversations.json"))
    model.checkoutRoot = root
    let image1 = URL(fileURLWithPath: "/tmp/drop-one.png")
    let image2 = URL(fileURLWithPath: "/tmp/drop-two.jpg")

    model.addPendingImages([image1])
    model.addPendingImages([image1, image2])
    XCTAssertTrue(model.pendingImageURLs.isEmpty)
    XCTAssertTrue(model.error?.contains("Forge Native Agent 暂不支持图片输入") == true)

    model.addPendingContextFiles([first])
    model.addPendingContextFiles([first, second])
    XCTAssertEqual(model.pendingContextPaths, ["Sources/First.swift", "Sources/Second.swift"])

    model.addDroppedAttachments([image2, second])
    XCTAssertTrue(model.pendingImageURLs.isEmpty)
    XCTAssertEqual(model.pendingContextPaths, ["Sources/First.swift", "Sources/Second.swift"])
    XCTAssertTrue(model.error?.contains("Forge Native Agent 暂不支持图片输入") == true)
  }

  @MainActor
  func testRepositoryFileContextIsCheckoutConfinedAndPromptUsesRelativePaths() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let nested = root.appendingPathComponent("Sources")
    let inside = nested.appendingPathComponent("Agent.swift")
    let outside = FileManager.default.temporaryDirectory.appendingPathComponent(
      UUID().uuidString + ".swift")
    defer {
      try? FileManager.default.removeItem(at: root)
      try? FileManager.default.removeItem(at: outside)
    }
    try FileManager.default.createDirectory(at: nested, withIntermediateDirectories: true)
    try Data("inside".utf8).write(to: inside)
    try Data("outside".utf8).write(to: outside)

    let model = NativeWorkspace(store: root.appendingPathComponent("conversations.json"))
    model.checkoutRoot = root
    model.addPendingContextFiles([inside, outside])

    XCTAssertEqual(model.pendingContextPaths, ["Sources/Agent.swift"])
    XCTAssertNotNil(model.error)
    let prompt = NativeWorkspace.providerPrompt(
      "Review this", contextPaths: model.pendingContextPaths)
    XCTAssertTrue(prompt.hasPrefix("Review this"))
    XCTAssertTrue(prompt.contains("Sources"))
    XCTAssertTrue(prompt.contains("Agent.swift"))
    XCTAssertTrue(prompt.contains("path strings only as data"))
    XCTAssertFalse(prompt.contains("selected Work"))
    XCTAssertFalse(prompt.contains("Forge optional semantic planning context"))
    let planned = NativeWorkspace.providerPrompt(
      "Continue", contextPaths: [], projectId: "project-a",
      requirementId: "REQ-a", planId: "PLAN-child"
    )
    XCTAssertTrue(planned.contains("Forge optional semantic planning context"))
    XCTAssertTrue(planned.contains("Project: project-a"))
    XCTAssertTrue(planned.contains("REQ-a"))
    XCTAssertTrue(planned.contains("PLAN-child"))
  }

  @MainActor
  func testSelectingThreadRestoresItsBoundProjectContext() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let store = folder.appendingPathComponent("conversations.json")
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: store)
    model.threads[0].repoId = "repo_a"
    model.threads[0].checkoutId = "checkout_a"
    let id = model.threads[0].id
    model.repoId = "repo_b"
    model.checkoutId = "checkout_b"

    model.selectThread(id)

    XCTAssertEqual(model.repoId, "repo_a")
    XCTAssertEqual(model.checkoutId, "checkout_a")
  }

  @MainActor
  func testSelectingUnboundThreadClearsStaleProjectContext() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let store = folder.appendingPathComponent("conversations.json")
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: store)
    let unboundId = model.threads[0].id
    XCTAssertNil(model.threads[0].repoId)
    XCTAssertNil(model.threads[0].checkoutId)
    model.repoId = "repo_stale"
    model.checkoutId = "checkout_stale"
    model.checkoutRoot = folder
    model.checkoutBranch = "stale"

    model.selectThread(unboundId)

    XCTAssertNil(model.repoId)
    XCTAssertNil(model.checkoutId)
    XCTAssertNil(model.checkoutRoot)
    XCTAssertNil(model.checkoutBranch)
  }

  @MainActor
  func testRestoredThreadOwnsInitialProjectContext() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let store = folder.appendingPathComponent("conversations.json")
    defer { try? FileManager.default.removeItem(at: folder) }
    let source = NativeWorkspace(store: store)
    source.threads[0].repoId = "repo_saved"
    source.threads[0].checkoutId = "checkout_saved"
    source.persist()

    let restored = NativeWorkspace(store: store)

    XCTAssertEqual(restored.repoId, "repo_saved")
    XCTAssertEqual(restored.checkoutId, "checkout_saved")
    XCTAssertEqual(restored.thread?.repoId, "repo_saved")
    XCTAssertEqual(restored.thread?.checkoutId, "checkout_saved")
  }

  func testRepositoryCheckoutContextUsesRequestedOrActiveCheckoutWithoutFabricatingState() {
    let result: [String: Any] = [
      "repository": [
        "activeCheckoutId": "checkout_active",
        "checkouts": [
          ["checkoutId": "checkout_active", "path": "/tmp/active", "branch": "main"],
          ["checkoutId": "checkout_requested", "path": "/tmp/requested", "branch": "feature"],
          [
            "checkoutId": "checkout_removed", "path": "/tmp/removed", "branch": "old",
            "lifecycle": "removed",
          ],
        ],
      ]
    ]
    let active = NativeWorkspace.repositoryCheckoutContext(result, requestedCheckoutId: nil)
    XCTAssertEqual(active.checkoutId, "checkout_active")
    XCTAssertEqual(active.checkoutBranch, "main")
    XCTAssertEqual(active.checkoutRoot?.path, "/tmp/active")

    let requested = NativeWorkspace.repositoryCheckoutContext(
      result, requestedCheckoutId: "checkout_requested")
    XCTAssertEqual(requested.checkoutId, "checkout_requested")
    XCTAssertEqual(requested.checkoutBranch, "feature")
    XCTAssertEqual(requested.checkoutRoot?.path, "/tmp/requested")

    let removed = NativeWorkspace.repositoryCheckoutContext(
      result, requestedCheckoutId: "checkout_removed")
    XCTAssertNil(removed.checkoutRoot)
    XCTAssertNil(removed.checkoutBranch)
  }

  func testRepositoryCheckoutLabelsIdentifyBranchesAndDisambiguateSameBranchWorktrees() {
    let result: [String: Any] = [
      "repository": [
        "checkouts": [
          ["checkoutId": "checkout_main", "path": "/tmp/main", "branch": "main"],
          [
            "checkoutId": "checkout_feature_a", "path": "/tmp/worktree-a",
            "branch": "feature/agent",
          ],
          [
            "checkoutId": "checkout_feature_b", "path": "/tmp/worktree-b",
            "branch": "feature/agent",
          ],
          ["checkoutId": "checkout_no_branch", "path": "/tmp/review", "branch": ""],
          [
            "checkoutId": "checkout_removed", "path": "/tmp/removed", "branch": "old",
            "lifecycle": "removed",
          ],
        ]
      ]
    ]
    let labels = NativeWorkspace.repositoryCheckoutLabels(
      result,
      requestedCheckoutIds: [
        "checkout_main", "checkout_feature_a", "checkout_feature_b",
        "checkout_no_branch", "checkout_removed",
      ]
    )

    XCTAssertEqual(labels["checkout_main"], "main")
    XCTAssertEqual(labels["checkout_feature_a"], "feature/agent · worktree-a")
    XCTAssertEqual(labels["checkout_feature_b"], "feature/agent · worktree-b")
    XCTAssertEqual(labels["checkout_no_branch"], "review")
    XCTAssertNil(labels["checkout_removed"])
    XCTAssertEqual(labels.count, 4)
  }

  func testCheckoutPathValidationRequiresGitMetadata() throws {
    let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: root) }

    XCTAssertFalse(NativeWorkspace.checkoutPathIsGitWorktree(root))
    try Data("gitdir: /tmp/worktree".utf8).write(to: root.appendingPathComponent(".git"))
    XCTAssertTrue(NativeWorkspace.checkoutPathIsGitWorktree(root))
  }

  func testIncompleteAssistantTurnSurvivesPersistenceAndLegacyDecode() throws {
    let message = ChatMessage(role: "assistant", text: "Still running", incomplete: true)
    let data = try JSONEncoder().encode(message)
    let restored = try JSONDecoder().decode(ChatMessage.self, from: data)
    XCTAssertEqual(restored.incomplete, true)

    var previous = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    previous.removeValue(forKey: "incomplete")
    let oldData = try JSONSerialization.data(withJSONObject: previous)
    XCTAssertNil(try JSONDecoder().decode(ChatMessage.self, from: oldData).incomplete)
  }

  func testProjectScheduleRowsDecodeCanonicalSchedulerProjection() {
    let rows = NativeWorkspace.projectScheduleRows([
      "schedules": [
        [
          "scheduleId": "schedule-1",
          "name": "Watch release",
          "enabled": true,
          "trigger": ["type": "interval", "everyMinutes": 10],
          "operation": "browser_observation",
          "updatedAt": "2026-11-09T00:00:00Z",
          "nextEligibleAt": "2026-11-09T00:10:00Z",
        ]
      ]
    ])
    XCTAssertEqual(rows.count, 1)
    XCTAssertEqual(rows[0].scheduleId, "schedule-1")
    XCTAssertEqual(rows[0].trigger, "每 10 分钟")
    XCTAssertEqual(rows[0].operation, "browser_observation")
    XCTAssertTrue(rows[0].enabled)
  }

  func testScheduleEffectsRequireVerifiedCanonicalOutcome() {
    let active = NativeWorkspace.projectScheduleRows([
      "schedules": [["scheduleId": "s1", "enabled": true, "operation": "browser_observation"]]
    ])
    let paused = NativeWorkspace.projectScheduleRows([
      "schedules": [["scheduleId": "s1", "enabled": false, "operation": "browser_observation"]]
    ])
    XCTAssertNil(
      NativeWorkspace.scheduleOutcomeWarning(
        action: .pause, receipt: ["schedule": ["enabled": false]], refreshed: paused,
        scheduleId: "s1"))
    XCTAssertNil(
      NativeWorkspace.scheduleOutcomeWarning(
        action: .resume, receipt: ["schedule": ["enabled": true]], refreshed: active,
        scheduleId: "s1"))
    XCTAssertNotNil(
      NativeWorkspace.scheduleOutcomeWarning(
        action: .pause, receipt: ["schedule": ["enabled": false]], refreshed: active,
        scheduleId: "s1"))
    XCTAssertNotNil(
      NativeWorkspace.scheduleOutcomeWarning(
        action: .resume, receipt: ["schedule": ["enabled": true]], refreshed: paused,
        scheduleId: "s1"))
    XCTAssertNotNil(
      NativeWorkspace.scheduleOutcomeWarning(
        action: .pause, receipt: [:], refreshed: [], scheduleId: "s1"))
    XCTAssertNotNil(
      NativeWorkspace.scheduleOutcomeWarning(
        action: .trigger, receipt: ["occurrence": NSNull()], refreshed: active, scheduleId: "s1"))
    XCTAssertNil(
      NativeWorkspace.scheduleOutcomeWarning(
        action: .trigger, receipt: ["occurrence": ["occurrenceId": "o1"]], refreshed: active,
        scheduleId: "s1"))
  }

  func testPluginManagementRowsDecodeOfficialCatalogProjection() {
    let rows = NativeWorkspace.pluginManagementRows([
      "plugins": [
        [
          "pluginId": "figma",
          "name": "Forge Figma Bridge",
          "version": "0.3.0",
          "description": "Direct Figma bridge",
          "compatible": true,
          "installedVersion": "0.2.0",
          "enabled": true,
          "authorizationCount": 2,
          "authorizationExpiresAt": "2026-12-01T00:00:00Z",
        ]
      ]
    ])
    XCTAssertEqual(rows.count, 1)
    XCTAssertEqual(rows[0].pluginId, "figma")
    XCTAssertEqual(rows[0].installedVersion, "0.2.0")
    XCTAssertTrue(rows[0].compatible)
    XCTAssertEqual(rows[0].authorizationCount, 2)
    XCTAssertEqual(rows[0].authorizationExpiresAt, "2026-12-01T00:00:00Z")
  }

  func testPluginManagementMissingCatalogUsesActionableErrorCopy() {
    XCTAssertEqual(NativeWorkspace.pluginManagementLoadErrorMessage("ENOENT"), "插件列表无法加载，请重试。")
    XCTAssertEqual(
      NativeWorkspace.pluginManagementLoadErrorMessage("network unavailable"), "network unavailable"
    )
  }

  func testToolSurfaceDetailDecodesCanonicalControllerCapabilitiesProjection() {
    let detail = NativeWorkspace.toolSurfaceDetail([
      "toolSurface": "forge",
      "version": "1.8.2",
      "toolSurfaceFingerprint": "a49ea0cf84a8d20c",
      "staleConnector": false,
      "toolArchitecture": ["capabilityDescriptorCount": 13],
      "toolExposure": ["exposedToolCount": 123],
    ])
    XCTAssertEqual(detail?.toolSurface, "forge")
    XCTAssertEqual(detail?.version, "1.8.2")
    XCTAssertEqual(detail?.fingerprint, "a49ea0cf84a8d20c")
    XCTAssertEqual(detail?.capabilityCount, 13)
    XCTAssertEqual(detail?.exposedToolCount, 123)
    XCTAssertFalse(detail?.staleConnector ?? true)
    XCTAssertNil(NativeWorkspace.toolSurfaceDetail(["version": "1.8.2"]))
  }

  func testPluginAuthorizationSnapshotDecodesOnlyRequestedPluginRows() {
    let snapshot = NativeWorkspace.pluginAuthorizationSnapshot(
      [
        "result": [
          "authorizations": [
            [
              "grantId": "grant-1", "pluginId": "figma", "capabilityId": "figma.read",
              "target": ["kind": "workspace", "id": "project-1"],
              "scopes": ["figma.files.read"], "riskCeiling": "readonly",
              "expiresAt": "2026-12-01T00:00:00Z",
            ]
          ],
          "totalCount": 1, "truncated": false,
        ]
      ], pluginId: "figma")
    XCTAssertEqual(snapshot?.items.map(\.grantId), ["grant-1"])
    XCTAssertEqual(snapshot?.items.first?.targetId, "project-1")
    XCTAssertEqual(snapshot?.items.first?.scopes, ["figma.files.read"])
    XCTAssertEqual(snapshot?.totalCount, 1)
    XCTAssertFalse(snapshot?.truncated ?? true)
    XCTAssertNil(
      NativeWorkspace.pluginAuthorizationSnapshot(
        [
          "authorizations": [["grantId": "other", "pluginId": "gmail"]]
        ], pluginId: "figma"))
  }

  func testPluginAuthorizationRevocationRequiresCompleteRefreshedAbsence() {
    let item = PluginAuthorizationItem(
      grantId: "grant-1", pluginId: "figma", capabilityId: "figma.read",
      targetKind: "workspace", targetId: "project-1", scopes: ["figma.files.read"],
      riskCeiling: "readonly", expiresAt: "2026-12-01T00:00:00Z"
    )
    let stillPresent = PluginAuthorizationSnapshot(
      pluginId: "figma", items: [item], totalCount: 1, truncated: false)
    let revoked = PluginAuthorizationSnapshot(
      pluginId: "figma", items: [], totalCount: 0, truncated: false)
    let truncatedMissing = PluginAuthorizationSnapshot(
      pluginId: "figma", items: [], totalCount: 1, truncated: true)
    let countMismatch = PluginAuthorizationSnapshot(
      pluginId: "figma", items: [], totalCount: 1, truncated: false)

    XCTAssertEqual(
      NativeWorkspace.pluginAuthorizationRevocationWarning(
        grantId: "grant-1", refreshed: stillPresent),
      "授权仍然有效，请刷新核对后再操作。"
    )
    XCTAssertNil(
      NativeWorkspace.pluginAuthorizationRevocationWarning(grantId: "grant-1", refreshed: revoked))
    XCTAssertEqual(
      NativeWorkspace.pluginAuthorizationRevocationWarning(
        grantId: "grant-1", refreshed: truncatedMissing),
      "授权列表不完整，无法确认撤销结果；请刷新后核对。"
    )
    XCTAssertEqual(
      NativeWorkspace.pluginAuthorizationRevocationWarning(
        grantId: "grant-1", refreshed: countMismatch),
      "授权列表不完整，无法确认撤销结果；请刷新后核对。"
    )
  }

  func testPluginInstallationRequiresConfirmedVersionFromAuthority() {
    let target = NativeWorkspace.pluginManagementRows([
      "plugins": [
        [
          "pluginId": "figma", "name": "Figma", "version": "0.3.0", "description": "Bridge",
          "compatible": true, "installedVersion": "0.2.0",
        ]
      ]
    ]).first!
    let current = NativeWorkspace.pluginManagementRows([
      "plugins": [
        [
          "pluginId": "figma", "name": "Figma", "version": "0.3.0", "description": "Bridge",
          "compatible": true, "installedVersion": "0.3.0",
        ]
      ]
    ])
    XCTAssertNil(NativeWorkspace.pluginInstallationWarning(target: target, refreshed: current))
    XCTAssertNotNil(NativeWorkspace.pluginInstallationWarning(target: target, refreshed: [target]))
    XCTAssertNotNil(NativeWorkspace.pluginInstallationWarning(target: target, refreshed: []))
  }

  func testUserRequestCountProjectionDistinguishesExactFromBoundedFallback() {
    let exact: [String: Any] = [
      "items": [],
      "totalCount": 7,
      "countExact": true,
      "possiblyTruncated": false,
    ]
    XCTAssertEqual(NativeWorkspace.userRequestsTotalCount(exact), 7)
    XCTAssertFalse(NativeWorkspace.userRequestsPossiblyTruncated(exact))

    let fallback: [String: Any] = [
      "items": [],
      "totalCount": 6,
      "countExact": false,
      "possiblyTruncated": true,
    ]
    XCTAssertNil(NativeWorkspace.userRequestsTotalCount(fallback))
    XCTAssertTrue(NativeWorkspace.userRequestsPossiblyTruncated(fallback))
  }

  func testUserRequestFeedbackRequiresMatchingTerminalAuthorityReceipt() {
    XCTAssertTrue(
      NativeWorkspace.userRequestResolutionConfirmed(
        [
          "data": ["item": ["requestId": "request-1", "status": "resolved"]]
        ], requestId: "request-1"))
    XCTAssertFalse(
      NativeWorkspace.userRequestResolutionConfirmed(
        [
          "data": ["item": ["requestId": "request-1", "status": "pending"]]
        ], requestId: "request-1"))
    XCTAssertFalse(
      NativeWorkspace.userRequestResolutionConfirmed(
        [
          "data": ["item": ["requestId": "request-2", "status": "resolved"]]
        ], requestId: "request-1"))
    XCTAssertFalse(
      NativeWorkspace.userRequestResolutionConfirmed(
        [
          "data": ["status": "ok"]
        ], requestId: "request-1"))
  }

  func testUserRequestProjectionFiltersCurrentProjectAndGlobalOnly() {
    let rows = NativeWorkspace.userRequestRows([
      "data": [
        "data": [
          "items": [
            [
              "requestId": "global-1",
              "kind": "user_action_request",
              "title": "Login",
              "summary": "Complete login",
              "actionRequired": "login",
              "status": "pending",
            ],
            [
              "requestId": "repo-1",
              "kind": "user_decision_request",
              "title": "Approve",
              "summary": "Approve current project",
              "actionRequired": "product_decision",
              "status": "pending",
              "targetScope": ["repoId": "repo-a"],
            ],
            [
              "requestId": "repo-2",
              "kind": "user_decision_request",
              "title": "Other",
              "summary": "Other repository",
              "actionRequired": "product_decision",
              "status": "pending",
              "targetScope": ["repoId": "repo-b"],
            ],
            [
              "requestId": "legacy-work-no-repo",
              "kind": "user_decision_request",
              "title": "Legacy scoped",
              "summary": "Scoped work without repository identity",
              "actionRequired": "product_decision",
              "status": "pending",
              "targetScope": ["scopeKind": "work", "scopeId": "legacy-work"],
            ],
            [
              "requestId": "done",
              "kind": "user_action_request",
              "title": "Done",
              "summary": "Already done",
              "actionRequired": "login",
              "status": "resolved",
            ],
          ]
        ]
      ]
    ])
    XCTAssertEqual(rows.count, 5)
    XCTAssertEqual(
      NativeWorkspace.relevantUserRequestRows(rows, repoId: "repo-a").map(\.requestId),
      ["global-1", "repo-1"]
    )
    XCTAssertEqual(
      NativeWorkspace.relevantUserRequestRows(rows, repoId: nil).map(\.requestId),
      ["global-1"]
    )
  }

  func testProjectScopedAsyncResultsRequireMatchingProjectAndGeneration() {
    XCTAssertTrue(
      NativeWorkspace.projectScopedRequestIsCurrent(
        requestRepoId: "repo-a", currentRepoId: "repo-a",
        requestGeneration: 2, currentGeneration: 2
      ))
    XCTAssertFalse(
      NativeWorkspace.projectScopedRequestIsCurrent(
        requestRepoId: "repo-a", currentRepoId: "repo-b",
        requestGeneration: 2, currentGeneration: 2
      ))
    XCTAssertFalse(
      NativeWorkspace.projectScopedRequestIsCurrent(
        requestRepoId: "repo-a", currentRepoId: "repo-a",
        requestGeneration: 2, currentGeneration: 3
      ))
    XCTAssertTrue(
      NativeWorkspace.projectScopedRequestIsCurrent(
        requestRepoId: nil, currentRepoId: nil,
        requestGeneration: 4, currentGeneration: 4
      ))
  }

  func testProjectPluginRowsDecodeBoundedPluginProjection() {
    let rows = NativeWorkspace.projectPluginRows([
      "plugins": [
        [
          "pluginId": "browser",
          "displayName": "Browser",
          "pluginVersion": "1.2.3",
          "provider": "forge",
          "enabled": true,
          "lifecycle": "enabled",
          "health": "ready",
          "ready": true,
          "capabilities": ["Navigate", "Read page"],
          "actionCount": 4,
        ],
        [
          "pluginId": "browser",
          "displayName": "Browser duplicate scope",
          "enabled": true,
          "lifecycle": "enabled",
          "health": "ready",
          "ready": true,
          "capabilities": ["Duplicate"],
          "actionCount": 2,
        ],
      ]
    ])
    XCTAssertEqual(rows.count, 1)
    XCTAssertEqual(rows[0].pluginId, "browser")
    XCTAssertEqual(rows[0].displayName, "Browser")
    XCTAssertEqual(rows[0].capabilities, ["Navigate", "Read page"])
    XCTAssertEqual(rows[0].actionCount, 4)
    XCTAssertTrue(rows[0].ready)
  }

  func testRegistryProjectLabelDoesNotFabricateRepository() {
    let item = ForgeProject(
      repoId: "r", displayName: "Forge", localRoot: nil, checkoutId: nil,
      remoteUrl: "https://github.com/moretea-labs/forge.git", defaultBranch: "main")
    XCTAssertEqual(item.label, "moretea-labs/forge")
  }
}

extension NativeWorkspaceTests {
  func testLiveActivityRefreshRequiresExactConversationTurnGeneration() {
    XCTAssertTrue(
      NativeWorkspace.liveActivityRequestIsCurrent(
        requestConversationId: "conversation-a", currentConversationId: "conversation-a",
        requestGeneration: 7, currentGeneration: 7
      ))
    XCTAssertFalse(
      NativeWorkspace.liveActivityRequestIsCurrent(
        requestConversationId: "conversation-a", currentConversationId: "conversation-a",
        requestGeneration: 6, currentGeneration: 7
      ))
    XCTAssertFalse(
      NativeWorkspace.liveActivityRequestIsCurrent(
        requestConversationId: "conversation-a", currentConversationId: "conversation-b",
        requestGeneration: 7, currentGeneration: 7
      ))
    XCTAssertFalse(
      NativeWorkspace.liveActivityRequestIsCurrent(
        requestConversationId: "conversation-a", currentConversationId: nil,
        requestGeneration: 7, currentGeneration: 7
      ))
  }

  func testLiveActivityTimelineDecodesAndRemainsBackwardCompatible() throws {
    let current = Data(
      """
      {"conversationId":"c1","status":"running","phase":"tool","toolActivityCount":1,"lastActivity":"正在使用 forge.rh_status","events":[{"phase":"thinking","label":"正在推理","status":"completed","startedAt":"2026-11-07T00:00:00.000Z","completedAt":"2026-11-07T00:00:01.000Z"},{"phase":"tool","label":"正在使用 forge.rh_status","status":"active","startedAt":"2026-11-07T00:00:01.000Z"}]}
      """.utf8)
    let activity = try JSONDecoder().decode(AgentLiveActivity.self, from: current)
    XCTAssertEqual(activity.events?.count, 2)
    XCTAssertEqual(activity.priorEvents.map(\.label), ["正在推理"])
    XCTAssertEqual(activity.recentPriorEvents.map(\.label), ["正在推理"])

    let legacy = Data(
      """
      {"conversationId":"c2","status":"running","phase":"thinking","toolActivityCount":0,"lastActivity":"正在推理"}
      """.utf8)
    let legacyActivity = try JSONDecoder().decode(AgentLiveActivity.self, from: legacy)
    XCTAssertNil(legacyActivity.events)
    XCTAssertTrue(legacyActivity.recentPriorEvents.isEmpty)
  }
}

extension NativeWorkspaceTests {
  func testAgentActivityPresentationSeparatesWaitingFromReasoningAndTools() {
    XCTAssertEqual(
      NativeWorkspace.agentActivityTitle(
        phase: "starting", lastActivity: "正在连接 API Provider",
        hasStreamedAnswer: false, hasStreamedReasoning: false
      ),
      "正在连接 API Provider"
    )
    XCTAssertEqual(
      NativeWorkspace.agentActivityTitle(
        phase: "waiting", lastActivity: "等待模型响应",
        hasStreamedAnswer: false, hasStreamedReasoning: false
      ),
      "等待模型响应"
    )
    XCTAssertEqual(
      NativeWorkspace.agentActivityTitle(
        phase: "thinking", lastActivity: "正在等待模型响应",
        hasStreamedAnswer: false, hasStreamedReasoning: false
      ),
      "模型处理中"
    )
    XCTAssertEqual(
      NativeWorkspace.agentActivityTitle(
        phase: "thinking", lastActivity: nil,
        hasStreamedAnswer: false, hasStreamedReasoning: true
      ),
      "正在接收 Provider 推理内容"
    )
    XCTAssertEqual(
      NativeWorkspace.agentActivityTitle(
        phase: "tool", lastActivity: "run_command",
        hasStreamedAnswer: false, hasStreamedReasoning: false
      ),
      "正在执行工具"
    )
    XCTAssertEqual(
      NativeWorkspace.agentActivityTitle(
        phase: "responding", lastActivity: nil,
        hasStreamedAnswer: true, hasStreamedReasoning: false
      ),
      "正在生成回复"
    )
  }

  func testProviderProcessNarrationDoesNotBecomeToolCompletionAuthority() {
    XCTAssertNil(NativeWorkspace.modelNarrativeEvent(" \n ", now: "start"))
    let narrative = NativeWorkspace.modelNarrativeEvent(
      String(repeating: "A", count: 1300), now: "now"
    )
    XCTAssertEqual(narrative?.phase, "message")
    XCTAssertEqual(narrative?.detail?.count, 800)
    let tool = AgentLiveActivityEvent(
      phase: "tool", label: "read_file", detail: nil, status: "running",
      startedAt: "start", completedAt: nil, toolCallId: "call-1"
    )
    let canonical = AgentLiveActivityEvent(
      phase: "tool", label: "read_file", detail: "AGENTS.md", status: "completed",
      startedAt: "start", completedAt: "end", toolCallId: "call-1"
    )
    let merged = NativeWorkspace.mergeActivityReceipts(
      [narrative!, tool], receipts: [canonical]
    )
    XCTAssertEqual(merged.map(\.phase), ["message", "tool"])
    XCTAssertEqual(merged[1].status, "completed")
    XCTAssertEqual(merged[1].detail, "AGENTS.md")
    let unknown = NativeWorkspace.mergeActivityReceipts([tool], receipts: [])
    XCTAssertEqual(unknown[0].status, "unknown")
    XCTAssertEqual(unknown[0].toolCallId, "call-1")
  }

  func testAgentRichResponseParsesMarkdownTablesAndTasks() {
    let input = """
      # Overview

      A **bold** detail with [link](https://example.com).

      - [ ] Inspect source
      - [x] Verify tests
        1. Record evidence

      | Item | Status |
      | :--- | ---: |
      | Build | PASS |
      | Tests | 71 |

      > Actual check result.

      ---

      ~~~bash
      echo hello
      ~~~
      """
    let result = AgentMessageBlock.parse(input)
    XCTAssertEqual(result[0], .heading(level: 1, text: "Overview"))
    XCTAssertEqual(result[1], .markdown("A **bold** detail with [link](https://example.com)."))
    XCTAssertEqual(
      result[2],
      .list([
        AgentListItem(marker: "", text: "Inspect source", indent: 0, checked: false),
        AgentListItem(marker: "", text: "Verify tests", indent: 0, checked: true),
        AgentListItem(marker: "1.", text: "Record evidence", indent: 1, checked: nil),
      ]))
    XCTAssertEqual(
      result[3],
      .table(
        headers: ["Item", "Status"],
        rows: [
          ["Build", "PASS"], ["Tests", "71"],
        ]))
    XCTAssertEqual(result[4], .quote("Actual check result."))
    XCTAssertEqual(result[5], .divider)
    XCTAssertEqual(result[6], .code(language: "bash", text: "echo hello"))
  }

  func testAgentRichResponseDeclarativeChoicesNeverInvokeNativeExecution() {
    let valid = """
      ~~~forge-options
      {"prompt":"Choose","options":[{"label":"Run tests","value":"Run focused tests"},{"label":"Inspect","value":"Review diff"}]}
      ~~~
      """
    XCTAssertEqual(
      AgentMessageBlock.parse(valid),
      [
        .choices(
          prompt: "Choose",
          options: [
            AgentResponseChoice(label: "Run tests", value: "Run focused tests"),
            AgentResponseChoice(label: "Inspect", value: "Review diff"),
          ])
      ])
    let invalid = """
      ~~~forge-options
      {"prompt":"Single","options":[{"label":"one","value":"one"}]}
      ~~~
      """
    guard case .code(let lang, _) = AgentMessageBlock.parse(invalid).first else {
      return XCTFail("invalid choice payload must stay inert code")
    }
    XCTAssertEqual(lang, "forge-options")
    XCTAssertEqual(AgentMessageBlock.parse("{\"z\":2,\"a\":1}").count, 1)
    XCTAssertTrue(AgentMessageBlock.isShellLanguage("BASH"))
    XCTAssertFalse(AgentMessageBlock.isShellLanguage("json"))
    XCTAssertFalse(AgentMessageBlock.isShellLanguage(nil))
    let prompt = AgentMessageBlock.commandExecutionPrompt("git status")
    XCTAssertTrue(prompt.contains("git status"))
    XCTAssertTrue(prompt.contains("Repository AccessPolicy"))
    XCTAssertTrue(prompt.contains("Process"))
  }

  func testAgentMessageBlocksSeparateMarkdownAndFencedCodeWithoutDuplicatingContent() {
    let text = "**Done**\n\n```swift\nlet answer = 42\nprint(answer)\n```\n\nNext step."
    XCTAssertEqual(
      AgentMessageBlock.parse(text),
      [
        .markdown("**Done**"),
        .code(language: "swift", text: "let answer = 42\nprint(answer)"),
        .markdown("Next step."),
      ])
  }

  func testAgentMessageBlocksKeepUnclosedFenceAsCode() {
    XCTAssertEqual(
      AgentMessageBlock.parse("Before\n```\nline 1\nline 2"),
      [.markdown("Before"), .code(language: nil, text: "line 1\nline 2")]
    )
  }
}

extension NativeWorkspaceTests {
  @MainActor
  func testPendingImageDraftIsRejectedWithoutLosingExistingConversationHistory() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let store = folder.appendingPathComponent("conversations.json")
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: store)

    let images = (0..<5).map { URL(fileURLWithPath: "/tmp/image-\($0).png") }
    model.addPendingImages(images)
    XCTAssertTrue(model.pendingImageURLs.isEmpty)
    XCTAssertTrue(model.error?.contains("Forge Native Agent 暂不支持图片输入") == true)
    XCTAssertTrue(model.threads[0].messages.isEmpty)
  }
}

extension NativeWorkspaceTests {
  func testRemoteImageRedirectPolicyRejectsCredentialsAndHttpsDowngrades() throws {
    let secureSource = try XCTUnwrap(URL(string: "https://example.com/image.png"))
    let secureCDN = try XCTUnwrap(URL(string: "https://cdn.example.com/image.png"))
    let downgrade = try XCTUnwrap(URL(string: "http://example.com/image.png"))
    let credentialed = try XCTUnwrap(URL(string: "https://user:secret@example.com/image.png"))
    let insecureSource = try XCTUnwrap(URL(string: "http://example.com/image.png"))

    XCTAssertTrue(canFollowRemoteImageRedirect(from: secureSource, to: secureCDN))
    XCTAssertFalse(canFollowRemoteImageRedirect(from: secureSource, to: downgrade))
    XCTAssertFalse(canFollowRemoteImageRedirect(from: secureSource, to: credentialed))
    XCTAssertTrue(canFollowRemoteImageRedirect(from: insecureSource, to: secureCDN))
    XCTAssertFalse(canFollowRemoteImageRedirect(from: secureCDN, to: downgrade))
  }

  func testRemoteImageSessionDoesNotReuseAmbientCredentialsAndHasBoundedTimeouts() {
    let configuration = makeRemoteImageSessionConfiguration()

    XCTAssertNil(configuration.httpCookieStorage)
    XCTAssertFalse(configuration.httpShouldSetCookies)
    XCTAssertNil(configuration.urlCredentialStorage)
    XCTAssertNil(configuration.urlCache)
    XCTAssertEqual(configuration.requestCachePolicy, .reloadIgnoringLocalCacheData)
    XCTAssertEqual(configuration.timeoutIntervalForRequest, 20)
    XCTAssertEqual(configuration.timeoutIntervalForResource, 60)
  }

  func testRemoteImageStreamingSaveEnforcesExactByteLimit() throws {
    var data = Data()
    try appendRemoteImageByte(0x89, to: &data, maximumBytes: 2)
    try appendRemoteImageByte(0x50, to: &data, maximumBytes: 2)
    XCTAssertEqual(data, Data([0x89, 0x50]))

    XCTAssertThrowsError(try appendRemoteImageByte(0x4E, to: &data, maximumBytes: 2)) { error in
      guard case RemoteImageSaveError.tooLarge = error else {
        return XCTFail("Expected the bounded-download size error")
      }
    }
    XCTAssertEqual(data, Data([0x89, 0x50]))
  }

  func testRemoteImageResponseRequiresCompleteSuccessfulImage() throws {
    try validateRemoteImageResponse(
      statusCode: 200, mimeType: "IMAGE/PNG", expectedContentLength: 2, maximumBytes: 2
    )
    try validateRemoteImageResponse(
      statusCode: 200, mimeType: "image/jpeg", expectedContentLength: -1, maximumBytes: 2
    )

    for statusCode in [204, 206, 302, 404] {
      XCTAssertThrowsError(
        try validateRemoteImageResponse(
          statusCode: statusCode, mimeType: "image/png",
          expectedContentLength: 2, maximumBytes: 2
        )
      ) { error in
        guard case RemoteImageSaveError.invalidImage = error else {
          return XCTFail("Expected non-200 responses to be rejected")
        }
      }
    }

    XCTAssertThrowsError(
      try validateRemoteImageResponse(
        statusCode: 200, mimeType: "text/html", expectedContentLength: 2, maximumBytes: 2
      )
    ) { error in
      guard case RemoteImageSaveError.invalidImage = error else {
        return XCTFail("Expected non-image MIME types to be rejected")
      }
    }
    XCTAssertThrowsError(
      try validateRemoteImageResponse(
        statusCode: 200, mimeType: "image/png", expectedContentLength: 0, maximumBytes: 2
      )
    ) { error in
      guard case RemoteImageSaveError.invalidImage = error else {
        return XCTFail("Expected empty responses to be rejected")
      }
    }
    XCTAssertThrowsError(
      try validateRemoteImageResponse(
        statusCode: 200, mimeType: "image/png", expectedContentLength: 3, maximumBytes: 2
      )
    ) { error in
      guard case RemoteImageSaveError.tooLarge = error else {
        return XCTFail("Expected oversized responses to be rejected")
      }
    }
  }

  func testRemoteImageResourceParsingRequiresExplicitSafeMarkdown() {
    let text = "Before\\n![Report](https://example.com/chart.png)\\nAfter"
      .replacingOccurrences(of: "\\n", with: "\n")
    XCTAssertEqual(
      AgentMessageBlock.parse(text),
      [
        .markdown("Before"),
        .image(label: "Report", url: "https://example.com/chart.png"),
        .markdown("After"),
      ])
    let localImage = AgentMessageBlock.parse("![secret](file:///Users/test/private.png)")
    XCTAssertEqual(localImage, [.markdown("![secret](file:///Users/test/private.png)")])
    let credentialedImage = AgentMessageBlock.parse(
      "![secret](https://user:secret@example.com/private.png)")
    XCTAssertEqual(
      credentialedImage, [.markdown("![secret](https://user:secret@example.com/private.png)")])
    let emptyUserInfo = AgentMessageBlock.parse("![secret](https://@example.com/private.png)")
    XCTAssertEqual(emptyUserInfo, [.markdown("![secret](https://@example.com/private.png)")])
    XCTAssertNil(validatedRemoteImageURL("https://user:secret@example.com/private.png"))
    XCTAssertEqual(validatedRemoteImageURL("https://example.com/chart.png")?.host, "example.com")
    let fenced = AgentMessageBlock.parse("~~~md\n![chart](https://example.com/image.png)\n~~~")
    XCTAssertEqual(fenced, [.code(language: "md", text: "![chart](https://example.com/image.png)")])
  }

  func testProviderUsageReceiptRejectsInvalidTokenTotalsAndCoverage() {
    let valid: [String: Any] = [
      "inputTokens": 100, "outputTokens": 78, "totalTokens": 178,
      "reportedRounds": 2, "totalRounds": 3,
    ]
    XCTAssertEqual(
      AgentTokenUsage.fromProviderReceipt(valid),
      AgentTokenUsage(
        inputTokens: 100, outputTokens: 78, totalTokens: 178, reportedRounds: 2, totalRounds: 3)
    )
    for key in ["inputTokens", "outputTokens", "totalTokens"] {
      var invalid = valid
      invalid[key] = -1
      XCTAssertNil(AgentTokenUsage.fromProviderReceipt(invalid))
    }
    var inconsistent = valid
    inconsistent["totalTokens"] = 179
    XCTAssertNil(AgentTokenUsage.fromProviderReceipt(inconsistent))
    var overflowing = valid
    overflowing["inputTokens"] = Int.max
    overflowing["outputTokens"] = 1
    overflowing["totalTokens"] = Int.max
    XCTAssertNil(AgentTokenUsage.fromProviderReceipt(overflowing))
    var invalidCoverage = valid
    invalidCoverage["reportedRounds"] = 4
    XCTAssertNil(AgentTokenUsage.fromProviderReceipt(invalidCoverage))
  }

  func testUsageReceiptPreservesProviderTotalAndIdentity() throws {
    let usage = AgentTokenUsage(
      inputTokens: 120, outputTokens: 30, totalTokens: 178,
      reportedRounds: 2, totalRounds: 2)
    let message = ChatMessage(
      role: "assistant", text: "done", usage: usage,
      providerUsed: "api:primary", modelUsed: "model-a")
    let decoded = try JSONDecoder().decode(
      ChatMessage.self,
      from: JSONEncoder().encode(message)
    )
    XCTAssertEqual(decoded.usage?.totalTokens, 178)
    XCTAssertEqual(decoded.providerUsed, "api:primary")
    XCTAssertEqual(decoded.modelUsed, "model-a")
  }

  func testUsageReceiptPersistsAndLegacyMessageRemainsUnknown() throws {
    let usage = AgentTokenUsage(
      inputTokens: 300, outputTokens: 120, totalTokens: 420,
      reportedRounds: 2, totalRounds: 3)
    let message = ChatMessage(
      role: "assistant", text: "done", usage: usage,
      providerUsed: "api:test", modelUsed: "test-model")
    let decoded = try JSONDecoder().decode(ChatMessage.self, from: JSONEncoder().encode(message))
    XCTAssertEqual(decoded.usage, usage)
    XCTAssertEqual(decoded.modelUsed, "test-model")
    XCTAssertFalse(decoded.usage!.complete)
    let legacy = try JSONDecoder().decode(
      ChatMessage.self,
      from: Data(#"{"id":"1","role":"assistant","text":"old","createdAt":0}"#.utf8)
    )
    XCTAssertNil(legacy.usage)
  }
}

extension NativeWorkspaceTests {
  func testLocalAndRemoteImageThumbnailsAreBoundedAndRejectInvalidData() async throws {
    let bitmap = try XCTUnwrap(
      NSBitmapImageRep(
        bitmapDataPlanes: nil,
        pixelsWide: 4_800,
        pixelsHigh: 2,
        bitsPerSample: 8,
        samplesPerPixel: 4,
        hasAlpha: true,
        isPlanar: false,
        colorSpaceName: .deviceRGB,
        bytesPerRow: 0,
        bitsPerPixel: 0
      ))
    let data = try XCTUnwrap(bitmap.representation(using: .png, properties: [:]))
    let remoteResult = try await makeRemoteImageThumbnail(data)
    let remoteThumbnail = try XCTUnwrap(remoteResult)

    XCTAssertLessThanOrEqual(remoteThumbnail.width, 2_400)
    XCTAssertLessThanOrEqual(remoteThumbnail.height, 2_400)
    let invalidData = Data("not an image".utf8)
    let invalidThumbnail = try await makeRemoteImageThumbnail(invalidData)
    XCTAssertNil(invalidThumbnail)
    let validatedData = try await validatedRemoteImageDataForSaving(data)
    XCTAssertEqual(validatedData, data)
    do {
      _ = try await validatedRemoteImageDataForSaving(invalidData)
      XCTFail("Expected direct Save to reject malformed image bytes")
    } catch {
      guard case RemoteImageSaveError.invalidImage = error else {
        return XCTFail("Expected invalid-image error for malformed bytes")
      }
    }

    let localURL = FileManager.default.temporaryDirectory
      .appendingPathComponent(UUID().uuidString).appendingPathExtension("png")
    defer { try? FileManager.default.removeItem(at: localURL) }
    try data.write(to: localURL)
    let localResult = try await makeLocalImageThumbnail(at: localURL.path)
    let localThumbnail = try XCTUnwrap(localResult)
    XCTAssertLessThanOrEqual(localThumbnail.width, 2_400)
    XCTAssertLessThanOrEqual(localThumbnail.height, 2_400)

    let invalidLocalURL = FileManager.default.temporaryDirectory
      .appendingPathComponent(UUID().uuidString).appendingPathExtension("png")
    defer { try? FileManager.default.removeItem(at: invalidLocalURL) }
    try Data("not an image".utf8).write(to: invalidLocalURL)
    let invalidLocalThumbnail = try await makeLocalImageThumbnail(at: invalidLocalURL.path)
    XCTAssertNil(invalidLocalThumbnail)
  }
}

extension NativeWorkspaceTests {
  func testLocalImageSaveCopiesSourceAndReplacesExistingDestination() async throws {
    let folder = FileManager.default.temporaryDirectory
      .appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(
      at: folder, withIntermediateDirectories: true, attributes: nil)
    defer { try? FileManager.default.removeItem(at: folder) }

    let source = folder.appendingPathComponent("source.img")
    let destination = folder.appendingPathComponent("saved.img")
    let sourceData = Data([0x89, 0x50, 0x4E, 0x47])
    try sourceData.write(to: source)
    try Data([0x00, 0x01, 0x02]).write(to: destination)

    try await copyLocalFileAtomically(from: source, to: destination)

    XCTAssertEqual(try Data(contentsOf: source), sourceData)
    XCTAssertEqual(try Data(contentsOf: destination), sourceData)
  }
}

extension NativeWorkspaceTests {
  func testUsageProjectionIncludesIncompleteAssistantTurns() {
    let cutoff = Date(timeIntervalSince1970: 100)
    let completeWithoutReceipt = ChatMessage(role: "assistant", text: "done", createdAt: cutoff)
    let recordedUsage = AgentTokenUsage(
      inputTokens: 1, outputTokens: 1, totalTokens: 2,
      reportedRounds: 1, totalRounds: 1
    )
    let interruptedWithoutReceipt = ChatMessage(
      role: "assistant", text: "interrupted", incomplete: true, createdAt: cutoff
    )
    let interruptedWithReceipt = ChatMessage(
      role: "assistant", text: "interrupted", incomplete: true,
      usage: recordedUsage, createdAt: cutoff
    )
    let userMessage = ChatMessage(role: "user", text: "request", createdAt: cutoff)
    let oldReply = ChatMessage(
      role: "assistant", text: "old", createdAt: cutoff.addingTimeInterval(-1))

    XCTAssertTrue(
      AgentUsageDashboard.isUsageEligibleAssistantMessage(completeWithoutReceipt, since: cutoff))
    XCTAssertTrue(
      AgentUsageDashboard.isUsageEligibleAssistantMessage(interruptedWithoutReceipt, since: cutoff))
    XCTAssertTrue(
      AgentUsageDashboard.isUsageEligibleAssistantMessage(interruptedWithReceipt, since: cutoff))
    XCTAssertFalse(AgentUsageDashboard.isUsageEligibleAssistantMessage(userMessage, since: cutoff))
    XCTAssertFalse(AgentUsageDashboard.isUsageEligibleAssistantMessage(oldReply, since: cutoff))
  }

  func testUsageDistributionAggregatesRemainingCategoriesWithoutLosingTotals() {
    let values = [
      ("Model A", 90), ("Model B", 80), ("Model C", 70), ("Model D", 60),
      ("Model E", 50), ("Model F", 40), ("Model G", 30), ("Model H", 20),
      ("Model I", 10), ("Model J", 10), ("Model K", 10), ("Model L", 10),
    ]

    let displayed = AgentUsageDashboard.distributionRows(
      values, remainderLabel: "其他模型"
    )

    XCTAssertEqual(displayed.count, 6)
    XCTAssertEqual(
      displayed.map(\.0),
      [
        "Model A", "Model B", "Model C", "Model D", "Model E", "其他模型",
      ])
    XCTAssertEqual(displayed.last?.1, 130)
    XCTAssertGreaterThan(displayed.last?.1 ?? 0, displayed.first?.1 ?? 0)
    XCTAssertEqual(displayed.reduce(0) { $0 + $1.1 }, values.reduce(0) { $0 + $1.1 })
    XCTAssertEqual(
      AgentUsageDashboard.distributionRows(Array(values.prefix(6)), remainderLabel: "其他模型").count,
      6
    )
    XCTAssertTrue(AgentUsageDashboard.distributionRows([], remainderLabel: "其他模型").isEmpty)
  }

  func testUsageCoverageCaptionSeparatesMissingAndPartialReceipts() {
    XCTAssertEqual(
      AgentUsageDashboard.usageCoverageCaption(unreportedMessages: 2, partiallyReportedMessages: 1),
      "无用量记录 2 条 · 用量不完整 1 条"
    )
  }
}

extension NativeWorkspaceTests {
  func testAssetAccessibilityIdentifiersAreUniquePerResource() {
    let first = AgentAssetsDashboard.accessibilityIdentifier(
      for: "thread-a:message-a:remote:0", control: "source-thread"
    )
    let second = AgentAssetsDashboard.accessibilityIdentifier(
      for: "thread-a:message-a:remote:1", control: "source-thread"
    )

    XCTAssertEqual(first, "agent.assets.resource.thread-a:message-a:remote:0.source-thread")
    XCTAssertNotEqual(first, second)
    XCTAssertEqual(
      AgentAssetsDashboard.accessibilityIdentifier(for: "thread-a:message-a:remote:0"),
      "agent.assets.resource.thread-a:message-a:remote:0"
    )
  }
}

extension NativeWorkspaceTests {
  func testRemoteImageSaveReusesPreviewOnlyForMatchingSource() {
    let data = Data([0x89, 0x50, 0x4E, 0x47])
    let source = "https://example.com/first.png"

    XCTAssertEqual(
      reusableRemoteImagePreviewData(data, previewSource: source, currentSource: source),
      data
    )
    XCTAssertNil(
      reusableRemoteImagePreviewData(
        data, previewSource: source, currentSource: "https://example.com/second.png"
      ))
    XCTAssertNil(reusableRemoteImagePreviewData(data, previewSource: nil, currentSource: source))
  }
}

extension NativeWorkspaceTests {
  func testActiveTurnAllowsNavigationOnlyWithinItsSelectedConversation() {
    XCTAssertTrue(
      NativeWorkspace.canNavigateToActiveConversation(
        requestedThreadId: "thread-a", selectedThreadId: "thread-a",
        activeConversationId: "thread-a"
      ))
    XCTAssertFalse(
      NativeWorkspace.canNavigateToActiveConversation(
        requestedThreadId: "thread-b", selectedThreadId: "thread-a",
        activeConversationId: "thread-a"
      ))
    XCTAssertFalse(
      NativeWorkspace.canNavigateToActiveConversation(
        requestedThreadId: "thread-a", selectedThreadId: "thread-b",
        activeConversationId: "thread-a"
      ))
    XCTAssertFalse(
      NativeWorkspace.canNavigateToActiveConversation(
        requestedThreadId: "thread-a", selectedThreadId: "thread-a", activeConversationId: nil
      ))
  }

  @MainActor
  func testAssetSourceSelectionRequestsExactMessageScrollAndCanReturnToAssets() throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: folder) }
    let model = NativeWorkspace(store: folder.appendingPathComponent("conversations.json"))
    let originalThreadId = model.selectedThreadId
    let imageMessage = ChatMessage(
      role: "assistant", text: "![chart](https://example.com/chart.png)")
    var sourceThread = ChatThread()
    sourceThread.messages = [ChatMessage(role: "user", text: "before"), imageMessage]
    model.threads.append(sourceThread)
    model.page = .assets

    model.selectThread(sourceThread.id, messageId: imageMessage.id)
    let first = try XCTUnwrap(model.conversationScrollRequest)
    XCTAssertEqual(model.selectedThreadId, sourceThread.id)
    XCTAssertEqual(first.threadId, sourceThread.id)
    XCTAssertEqual(first.messageId, imageMessage.id)
    XCTAssertTrue(model.canNavigateBack)
    XCTAssertEqual(model.navigationBackLabel, NativePage.assets.rawValue)

    model.consumeConversationScrollRequest(first)
    XCTAssertNil(model.conversationScrollRequest)
    model.selectThread(sourceThread.id, messageId: imageMessage.id)
    let second = try XCTUnwrap(model.conversationScrollRequest)
    XCTAssertNotEqual(second.revision, first.revision)
    XCTAssertEqual(second.messageId, imageMessage.id)

    model.selectThread(sourceThread.id, messageId: "missing-message")
    XCTAssertNil(model.conversationScrollRequest?.messageId)

    model.goBack()
    XCTAssertEqual(model.page, .assets)
    XCTAssertEqual(model.selectedThreadId, originalThreadId)
    XCTAssertFalse(model.canNavigateBack)
  }
}

extension NativeWorkspaceTests {
  func testImagePreviewIdentityMatchesOnlyCurrentSource() {
    XCTAssertTrue(imagePreviewMatchesSource("/tmp/first.png", currentSource: "/tmp/first.png"))
    XCTAssertFalse(imagePreviewMatchesSource("/tmp/first.png", currentSource: "/tmp/second.png"))
    XCTAssertFalse(imagePreviewMatchesSource(nil, currentSource: "/tmp/first.png"))
  }
}

extension NativeWorkspaceTests {
  func testAssistantMessageAccessibilityPrefixScopesMessageAndBlockControls() {
    let first = AgentAssistantMessageBody.accessibilityPrefix(for: "message-a")
    let second = AgentAssistantMessageBody.accessibilityPrefix(for: "message-b")
    XCTAssertEqual(first, "agent.message.message-a")
    XCTAssertNotEqual(first, second)
    XCTAssertNotEqual("\(first).code.0.copy", "\(first).code.1.copy")
    XCTAssertNotEqual("\(first).code.0.copy", "\(second).code.0.copy")
    XCTAssertNotEqual("\(first).image.0.resource", "\(first).image.1.resource")
  }
}

extension NativeWorkspaceTests {
  @MainActor
  func testProviderUsageReceiptPersistsAndProjectsIntoUsageDashboard() throws {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let store = folder.appendingPathComponent("conversations.json")
    defer { try? FileManager.default.removeItem(at: folder) }

    let completeUsage = try XCTUnwrap(
      AgentTokenUsage.fromProviderReceipt([
        "inputTokens": 100, "outputTokens": 78, "totalTokens": 178,
        "reportedRounds": 2, "totalRounds": 2,
      ]))
    let partialUsage = try XCTUnwrap(
      AgentTokenUsage.fromProviderReceipt([
        "inputTokens": 20, "outputTokens": 10, "totalTokens": 30,
        "reportedRounds": 1, "totalRounds": 2,
      ]))
    let cutoff = Date(timeIntervalSince1970: 90)
    let completeMessage = ChatMessage(
      role: "assistant", text: "complete", usage: completeUsage,
      providerUsed: "api:openai", modelUsed: "gpt-6",
      createdAt: Date(timeIntervalSince1970: 100)
    )
    let partialMessage = ChatMessage(
      role: "assistant", text: "partial", usage: partialUsage,
      providerUsed: "api:anthropic", modelUsed: "claude-sonnet",
      createdAt: Date(timeIntervalSince1970: 200)
    )
    let unreportedMessage = ChatMessage(
      role: "assistant", text: "missing receipt", incomplete: true,
      providerUsed: "api:openai", modelUsed: "gpt-6",
      createdAt: Date(timeIntervalSince1970: 300)
    )
    let oldMessage = ChatMessage(
      role: "assistant", text: "outside range", usage: completeUsage,
      createdAt: cutoff.addingTimeInterval(-1)
    )
    let userMessage = ChatMessage(
      role: "user", text: "not an assistant receipt", usage: completeUsage,
      createdAt: Date(timeIntervalSince1970: 400)
    )
    var thread = ChatThread()
    thread.title = "Usage source conversation"
    thread.repoId = "repo-usage"
    thread.messages = [completeMessage, partialMessage, unreportedMessage, oldMessage, userMessage]

    let model = NativeWorkspace(store: store)
    model.threads = [thread]
    model.persist()

    let restored = NativeWorkspace(store: store)
    let snapshot = AgentUsageDashboard.makeUsageSnapshot(
      from: restored.threads,
      projectLabels: [:], repositoryLabels: ["repo-usage": "Usage repository"],
      since: cutoff
    )

    XCTAssertEqual(snapshot.entries.count, 2)
    XCTAssertEqual(
      snapshot.entries.map(\.id),
      ["\(thread.id):\(partialMessage.id)", "\(thread.id):\(completeMessage.id)"])
    XCTAssertEqual(snapshot.unreportedEntries.map(\.id), ["\(thread.id):\(unreportedMessage.id)"])
    XCTAssertEqual(snapshot.unreportedEntries.first?.threadTitle, "Usage source conversation")
    XCTAssertEqual(snapshot.unreportedEntries.first?.model, "gpt-6")
    XCTAssertEqual(snapshot.unreportedEntries.first?.provider, "api:openai")
    XCTAssertEqual(snapshot.unreportedEntries.first?.incomplete, true)
    XCTAssertEqual(snapshot.entries.first?.threadId, thread.id)
    XCTAssertEqual(snapshot.entries.first?.messageId, partialMessage.id)
    XCTAssertEqual(snapshot.entries.first?.threadTitle, "Usage source conversation")
    XCTAssertEqual(snapshot.unreportedEntries.count, 1)
    XCTAssertEqual(snapshot.partiallyReported, 1)
    XCTAssertEqual(snapshot.inputTotal, 120)
    XCTAssertEqual(snapshot.outputTotal, 88)
    XCTAssertEqual(snapshot.total, 208)
    XCTAssertEqual(snapshot.entries.first?.project, "未绑定项目 · Usage repository")
    XCTAssertEqual(snapshot.entries.first?.provider, "api:anthropic")
    XCTAssertEqual(snapshot.entries.first?.model, "claude-sonnet")
    XCTAssertEqual(snapshot.entries.first?.usage.reportedRounds, 1)
    XCTAssertEqual(snapshot.entries.first?.usage.totalRounds, 2)

    XCTAssertEqual(
      AgentUsageDashboard.availableProviderIds(from: restored.threads),
      ["api:anthropic", "api:openai", "未知"]
    )
    let unknown = AgentUsageDashboard.makeUsageSnapshot(
      from: restored.threads, projectLabels: [:],
      since: cutoff, providerId: "未知"
    )
    XCTAssertTrue(unknown.entries.isEmpty)
    XCTAssertTrue(unknown.unreportedEntries.isEmpty)
    XCTAssertEqual(unknown.total, 0)
    let openai = AgentUsageDashboard.makeUsageSnapshot(
      from: restored.threads, projectLabels: [:],
      since: cutoff, providerId: "api:openai"
    )
    XCTAssertEqual(openai.entries.map(\.messageId), [completeMessage.id])
    XCTAssertEqual(openai.unreportedEntries.map(\.messageId), [unreportedMessage.id])
    XCTAssertEqual(openai.total, completeUsage.totalTokens)
    XCTAssertEqual(openai.partiallyReported, 0)
    let anthropic = AgentUsageDashboard.makeUsageSnapshot(
      from: restored.threads, projectLabels: [:],
      since: cutoff, providerId: "api:anthropic"
    )
    XCTAssertEqual(anthropic.entries.map(\.messageId), [partialMessage.id])
    XCTAssertTrue(anthropic.unreportedEntries.isEmpty)
    XCTAssertEqual(anthropic.total, partialUsage.totalTokens)
    XCTAssertEqual(anthropic.partiallyReported, 1)

    restored.page = .usage
    let source = try XCTUnwrap(snapshot.entries.first)
    restored.selectThread(source.threadId, messageId: source.messageId)
    XCTAssertEqual(restored.page, .agent)
    XCTAssertEqual(restored.selectedThreadId, thread.id)
    XCTAssertEqual(restored.conversationScrollRequest?.threadId, thread.id)
    XCTAssertEqual(restored.conversationScrollRequest?.messageId, partialMessage.id)
    XCTAssertTrue(restored.canNavigateBack)
    restored.goBack()
    XCTAssertEqual(restored.page, .usage)
    XCTAssertFalse(restored.canNavigateBack)

    let unreported = try XCTUnwrap(snapshot.unreportedEntries.first)
    restored.selectThread(unreported.threadId, messageId: unreported.messageId)
    XCTAssertEqual(restored.page, .agent)
    XCTAssertEqual(restored.selectedThreadId, thread.id)
    XCTAssertEqual(restored.conversationScrollRequest?.threadId, thread.id)
    XCTAssertEqual(restored.conversationScrollRequest?.messageId, unreportedMessage.id)
    XCTAssertTrue(restored.canNavigateBack)
    restored.goBack()
    XCTAssertEqual(restored.page, .usage)
    XCTAssertFalse(restored.canNavigateBack)
  }
}

extension NativeWorkspaceTests {
  func testUsageDashboardAttributesAndFiltersBySemanticProjectIdentity() {
    let cutoff = Date(timeIntervalSince1970: 0)
    let usage = AgentTokenUsage(
      inputTokens: 10, outputTokens: 5, totalTokens: 15,
      reportedRounds: 1, totalRounds: 1
    )
    func thread(_ title: String, projectId: String?, repoId: String?, timestamp: TimeInterval)
      -> ChatThread
    {
      var value = ChatThread()
      value.title = title
      value.projectId = projectId
      value.repoId = repoId
      value.messages = [
        ChatMessage(
          role: "assistant", text: title, usage: usage,
          createdAt: Date(timeIntervalSince1970: timestamp)
        )
      ]
      return value
    }

    let projectA = thread(
      "Project A conversation", projectId: "project-a", repoId: "repo-shared", timestamp: 10)
    let projectB = thread(
      "Project B conversation", projectId: "project-b", repoId: "repo-shared", timestamp: 20)
    let standalone = thread(
      "Standalone conversation", projectId: "project-c", repoId: nil, timestamp: 30)
    let legacyRepository = thread(
      "Legacy repository conversation", projectId: nil, repoId: "repo-legacy", timestamp: 40)
    let unbound = thread("Unbound conversation", projectId: nil, repoId: nil, timestamp: 50)
    let threads = [projectA, projectB, standalone, legacyRepository, unbound]
    let projectLabels = [
      "project-a": "Project A", "project-b": "Project B", "project-c": "Standalone Project",
    ]
    let repositoryLabels = ["repo-shared": "Shared Repository", "repo-legacy": "Legacy Repository"]

    let all = AgentUsageDashboard.makeUsageSnapshot(
      from: threads, projectLabels: projectLabels, repositoryLabels: repositoryLabels, since: cutoff
    )
    XCTAssertEqual(all.entries.count, 5)
    XCTAssertEqual(all.entries.first(where: { $0.threadId == projectA.id })?.project, "Project A")
    XCTAssertEqual(all.entries.first(where: { $0.threadId == projectB.id })?.project, "Project B")
    XCTAssertNotEqual(
      all.entries.first(where: { $0.threadId == projectA.id })?.projectGroupId,
      all.entries.first(where: { $0.threadId == projectB.id })?.projectGroupId
    )
    XCTAssertEqual(
      all.entries.first(where: { $0.threadId == standalone.id })?.project, "Standalone Project")
    XCTAssertEqual(
      all.entries.first(where: { $0.threadId == legacyRepository.id })?.project,
      "未绑定项目 · Legacy Repository")
    XCTAssertEqual(all.entries.first(where: { $0.threadId == unbound.id })?.project, "未关联项目")

    let projectAOnly = AgentUsageDashboard.makeUsageSnapshot(
      from: threads, projectLabels: projectLabels, repositoryLabels: repositoryLabels,
      since: cutoff, projectFilter: "project-a"
    )
    XCTAssertEqual(projectAOnly.entries.map(\.threadId), [projectA.id])

    let unassignedOnly = AgentUsageDashboard.makeUsageSnapshot(
      from: threads, projectLabels: projectLabels, repositoryLabels: repositoryLabels,
      since: cutoff, projectFilter: AgentUsageDashboard.unassignedProjectFilter
    )
    XCTAssertEqual(
      Set(unassignedOnly.entries.map(\.threadId)), Set([legacyRepository.id, unbound.id]))

    let options = AgentUsageDashboard.projectOptions(
      from: [
        ForgeSemanticProject(
          projectId: "project-a", workspaceId: nil, displayName: "Project A",
          status: "active", revision: 1, placements: [], requirementCount: 1
        ),
        ForgeSemanticProject(
          projectId: "project-b", workspaceId: nil, displayName: "Project B",
          status: "active", revision: 1, placements: [], requirementCount: 1
        ),
      ], threads: threads)
    XCTAssertEqual(Set(options.map(\.id)), Set(["project-a", "project-b", "project-c"]))
    XCTAssertEqual(options.first(where: { $0.id == "project-a" })?.label, "Project A")
    XCTAssertEqual(options.first(where: { $0.id == "project-c" })?.label, "project-c")
  }

  func testAssetsProjectionIndexesOnlyExplicitAssistantRemoteAndUserSelectedLocalImages() {
    var projectA = ChatThread()
    projectA.title = "Project A"
    projectA.repoId = "repo-a"
    let assistantRemoteA = ChatMessage(
      role: "assistant", text: "![Chart](https://example.com/chart.png)",
      createdAt: Date(timeIntervalSince1970: 300)
    )
    var userLocalA = ChatMessage(
      role: "user", text: "Attached", createdAt: Date(timeIntervalSince1970: 200)
    )
    userLocalA.attachmentPaths = ["/tmp/local-a.png", "/tmp/local-b.png"]
    let userMarkdownA = ChatMessage(
      role: "user", text: "![Not an assistant resource](https://example.com/user.png)"
    )
    var assistantLocalA = ChatMessage(role: "assistant", text: "No user attachment")
    assistantLocalA.attachmentPaths = ["/tmp/not-user-selected.png"]
    projectA.messages = [assistantRemoteA, userLocalA, userMarkdownA, assistantLocalA]

    var projectB = ChatThread()
    projectB.title = "Project B"
    projectB.repoId = "repo-b"
    let assistantRemoteB = ChatMessage(
      role: "assistant", text: "![Diagram](https://example.com/diagram.png)",
      createdAt: Date(timeIntervalSince1970: 250)
    )
    var userLocalB = ChatMessage(
      role: "user", text: "Attached", createdAt: Date(timeIntervalSince1970: 150)
    )
    userLocalB.attachmentPaths = ["/tmp/local-c.png"]
    projectB.messages = [assistantRemoteB, userLocalB]

    let all = AgentAssetsDashboard.makeResources(
      from: [projectA, projectB], projects: [], selectedRepoId: "",
      showLocalResources: true, showRemoteImages: true
    )
    XCTAssertEqual(all.count, 5)
    XCTAssertEqual(all.map(\.date), all.map(\.date).sorted(by: >))
    XCTAssertEqual(
      all.map(\.source),
      [
        "https://example.com/chart.png",
        "https://example.com/diagram.png",
        "/tmp/local-a.png", "/tmp/local-b.png", "/tmp/local-c.png",
      ])
    XCTAssertEqual(all.filter(\.remote).count, 2)
    XCTAssertEqual(all.filter { !$0.remote }.count, 3)
    XCTAssertEqual(all.first?.title, "Chart")
    XCTAssertEqual(all.first?.threadTitle, "Project A")
    XCTAssertEqual(Set(all.map(\.threadTitle)), Set(["Project A", "Project B"]))
    XCTAssertEqual(all.first?.threadId, projectA.id)
    XCTAssertEqual(all.first?.messageId, assistantRemoteA.id)
    XCTAssertEqual(all.first?.id, "\(projectA.id):\(assistantRemoteA.id):remote:0")

    let projectAOnly = AgentAssetsDashboard.makeResources(
      from: [projectA, projectB], projects: [], selectedRepoId: "repo-a",
      showLocalResources: true, showRemoteImages: true
    )
    XCTAssertEqual(projectAOnly.count, 3)
    XCTAssertTrue(projectAOnly.allSatisfy { $0.threadId == projectA.id })
    XCTAssertEqual(projectAOnly.first?.id, all.first?.id)

    let localOnly = AgentAssetsDashboard.makeResources(
      from: [projectA, projectB], projects: [], selectedRepoId: "",
      showLocalResources: true, showRemoteImages: false
    )
    XCTAssertEqual(localOnly.count, 3)
    XCTAssertTrue(localOnly.allSatisfy { !$0.remote })

    let remoteOnly = AgentAssetsDashboard.makeResources(
      from: [projectA, projectB], projects: [], selectedRepoId: "",
      showLocalResources: false, showRemoteImages: true
    )
    XCTAssertEqual(remoteOnly.count, 2)
    XCTAssertTrue(remoteOnly.allSatisfy(\.remote))
  }
}

extension NativeWorkspaceTests {
  func testAssetsProjectionIncludesContextFilesForExactCheckout() {
    let project = ForgeProject(
      repoId: "repo-a",
      displayName: "Project A",
      localRoot: "/tmp/forge-assets-project-a",
      checkoutId: "checkout-a",
      remoteUrl: nil,
      defaultBranch: nil
    )
    var matching = ChatThread()
    matching.title = "Project A"
    matching.repoId = "repo-a"
    matching.checkoutId = "checkout-a"
    var matchingMessage = ChatMessage(
      role: "user", text: "Use this file",
      createdAt: Date(timeIntervalSince1970: 200)
    )
    matchingMessage.contextPaths = ["Docs/guide.pdf"]
    matching.messages = [matchingMessage]

    var stale = ChatThread()
    stale.repoId = "repo-a"
    stale.checkoutId = "checkout-old"
    var staleMessage = ChatMessage(
      role: "user", text: "Old context",
      createdAt: Date(timeIntervalSince1970: 100)
    )
    staleMessage.contextPaths = ["Docs/old.pdf"]
    stale.messages = [staleMessage]

    let resources = AgentAssetsDashboard.makeResources(
      from: [matching, stale],
      projects: [project],
      selectedRepoId: "",
      showLocalResources: true,
      showRemoteImages: false
    )

    XCTAssertEqual(resources.count, 2)
    XCTAssertEqual(resources.map(\.title), ["guide.pdf", "old.pdf"])
    XCTAssertEqual(resources[0].kind, .file)
    XCTAssertEqual(resources[0].localRoot, project.localRoot)
    XCTAssertEqual(resources[0].repoId, "repo-a")
    XCTAssertEqual(resources[0].checkoutId, "checkout-a")
    XCTAssertNil(resources[1].localRoot)
    XCTAssertEqual(resources[1].repoId, "repo-a")
    XCTAssertEqual(resources[1].checkoutId, "checkout-old")
    XCTAssertEqual(resources[1].source, "Docs/old.pdf")

    let hidden = AgentAssetsDashboard.makeResources(
      from: [matching, stale],
      projects: [project],
      selectedRepoId: "",
      showLocalResources: false,
      showRemoteImages: false
    )
    XCTAssertTrue(hidden.isEmpty)
  }

  func testAssetsProjectFilterIncludesAllCheckoutsWithinRepository() {
    var primaryCheckout = ChatThread()
    primaryCheckout.repoId = "repo-a"
    primaryCheckout.checkoutId = "checkout-primary"
    primaryCheckout.messages = [
      ChatMessage(role: "assistant", text: "![Primary](https://example.com/primary.png)")
    ]

    var worktree = ChatThread()
    worktree.repoId = "repo-a"
    worktree.checkoutId = "checkout-worktree"
    worktree.messages = [
      ChatMessage(role: "assistant", text: "![Worktree](https://example.com/worktree.png)")
    ]

    var otherProject = ChatThread()
    otherProject.repoId = "repo-b"
    otherProject.checkoutId = "checkout-other"
    otherProject.messages = [
      ChatMessage(role: "assistant", text: "![Other](https://example.com/other.png)")
    ]

    let resources = AgentAssetsDashboard.makeResources(
      from: [primaryCheckout, worktree, otherProject],
      projects: [],
      selectedRepoId: "repo-a",
      showLocalResources: false,
      showRemoteImages: true
    )

    XCTAssertEqual(resources.count, 2)
    XCTAssertEqual(Set(resources.map(\.threadId)), Set([primaryCheckout.id, worktree.id]))
    XCTAssertTrue(resources.allSatisfy { $0.repoId == "repo-a" })
    XCTAssertEqual(
      resources.first(where: { $0.threadId == primaryCheckout.id })?.checkoutId,
      "checkout-primary"
    )
    XCTAssertEqual(
      resources.first(where: { $0.threadId == worktree.id })?.checkoutId,
      "checkout-worktree"
    )
    XCTAssertEqual(
      Set(resources.map(\.source)),
      Set([
        "https://example.com/primary.png",
        "https://example.com/worktree.png",
      ]))
  }

  func testAssetsSearchMatchesResourceNameSourceAndConversationWithoutBreakingProjectFilters() {
    var thread = ChatThread()
    thread.title = "Release review"
    thread.repoId = "repo-a"
    thread.checkoutId = "checkout-a"
    let assistant = ChatMessage(
      role: "assistant",
      text: "![Architecture diagram](https://cdn.example.com/forge/architecture.png)",
      createdAt: Date(timeIntervalSince1970: 300))
    var user = ChatMessage(
      role: "user", text: "Attached release notes", createdAt: Date(timeIntervalSince1970: 200))
    user.attachmentPaths = ["/tmp/release-screenshot.png"]
    user.contextPaths = ["Docs/ReleaseChecklist.pdf"]
    thread.messages = [assistant, user]

    let all = AgentAssetsDashboard.makeResources(
      from: [thread], projects: [], selectedRepoId: "", showLocalResources: true,
      showRemoteImages: true
    )
    XCTAssertEqual(all.count, 3)
    XCTAssertEqual(
      AgentAssetsDashboard.makeResources(
        from: [thread], projects: [], selectedRepoId: "", showLocalResources: true,
        showRemoteImages: true,
        searchQuery: "release-screenshot"
      ).map { $0.title }, ["release-screenshot.png"])
    XCTAssertEqual(
      AgentAssetsDashboard.makeResources(
        from: [thread], projects: [], selectedRepoId: "", showLocalResources: true,
        showRemoteImages: true,
        searchQuery: "architecture diagram"
      ).map { $0.title }, ["Architecture diagram"])
    XCTAssertEqual(
      AgentAssetsDashboard.makeResources(
        from: [thread], projects: [], selectedRepoId: "", showLocalResources: true,
        showRemoteImages: true,
        searchQuery: "ReleaseChecklist.pdf"
      ).map { $0.title }, ["ReleaseChecklist.pdf"])
    XCTAssertEqual(
      AgentAssetsDashboard.makeResources(
        from: [thread], projects: [], selectedRepoId: "", showLocalResources: true,
        showRemoteImages: true,
        searchQuery: "cdn.example.com"
      ).map { $0.title }, ["Architecture diagram"])
    XCTAssertEqual(
      AgentAssetsDashboard.makeResources(
        from: [thread], projects: [], selectedRepoId: "", showLocalResources: true,
        showRemoteImages: true,
        searchQuery: "RELEASE REVIEW"
      ).count, 3)
    XCTAssertEqual(
      AgentAssetsDashboard.makeResources(
        from: [thread], projects: [], selectedRepoId: "repo-other", showLocalResources: true,
        showRemoteImages: true,
        searchQuery: "release"
      ).count, 0)
    XCTAssertEqual(
      AgentAssetsDashboard.makeResources(
        from: [thread], projects: [], selectedRepoId: "repo-a", showLocalResources: false,
        showRemoteImages: true,
        searchQuery: "release-screenshot"
      ).count, 0)
  }

  func testContextFileResolutionRejectsCheckoutEscapeAndSymlinkEscape() throws {
    let folder = FileManager.default.temporaryDirectory
      .appendingPathComponent(UUID().uuidString, isDirectory: true)
    let checkout = folder.appendingPathComponent("checkout", isDirectory: true)
    let docs = checkout.appendingPathComponent("Docs", isDirectory: true)
    let outside = folder.appendingPathComponent("outside.txt")
    try FileManager.default.createDirectory(at: docs, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }

    let source = docs.appendingPathComponent("guide.pdf")
    try Data("guide".utf8).write(to: source)
    try Data("outside".utf8).write(to: outside)
    let link = checkout.appendingPathComponent("outside-link")
    try FileManager.default.createSymbolicLink(
      atPath: link.path,
      withDestinationPath: outside.path
    )

    XCTAssertEqual(
      resolveLocalContextFileURL(rootPath: checkout.path, relativePath: "Docs/guide.pdf"),
      source.resolvingSymlinksInPath().standardizedFileURL
    )
    XCTAssertNil(
      resolveLocalContextFileURL(rootPath: checkout.path, relativePath: "../outside.txt"))
    XCTAssertNil(resolveLocalContextFileURL(rootPath: checkout.path, relativePath: "outside-link"))
    XCTAssertNil(resolveLocalContextFileURL(rootPath: nil, relativePath: "Docs/guide.pdf"))
  }

  func testCopyLocalContextFileCopiesAndAtomicallyReplacesDestination() async throws {
    let folder = FileManager.default.temporaryDirectory
      .appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }

    let source = folder.appendingPathComponent("source.txt")
    let destination = folder.appendingPathComponent("exported.txt")
    let bytes = Data("local context file".utf8)
    try bytes.write(to: source)

    try await copyLocalFileAtomically(from: source, to: destination)
    XCTAssertEqual(try Data(contentsOf: destination), bytes)

    try Data("previous destination".utf8).write(to: destination)
    try await copyLocalFileAtomically(from: source, to: destination)
    XCTAssertEqual(try Data(contentsOf: destination), bytes)

    let remainingFiles = try FileManager.default.contentsOfDirectory(atPath: folder.path)
    XCTAssertEqual(Set(remainingFiles), Set(["source.txt", "exported.txt"]))
  }
}

extension NativeWorkspaceTests {
  func testPlanningRecordsPreserveCanonicalRequirementTaskMetadata() {
    let rows: [[String: Any]] = [
      [
        "requirementId": "REQ-TASK-1",
        "title": "完善项目任务",
        "state": "open",
        "status": "waiting_for_user",
        "priority": "urgent",
        "assignee": "Greyson",
      ]
    ]
    let records = NativeWorkspace.planningRecords(requirementRows: rows, planRows: [])
    XCTAssertEqual(records.count, 1)
    XCTAssertEqual(records[0].taskStatus, "waiting_for_user")
    XCTAssertEqual(records[0].priority, "urgent")
    XCTAssertEqual(records[0].assignee, "Greyson")
  }

  func testRequirementDetailParsesCanonicalTaskMetadata() {
    let detail = NativeWorkspace.requirementDetail([
      "data": [
        "requirement": [
          "requirementId": "REQ-TASK-2",
          "revision": 4,
          "title": "修正任务编辑",
          "outcomeStatement": "可以管理任务属性",
          "state": "open",
          "status": "active",
          "priority": "high",
          "assignee": "Greyson",
          "acceptanceCriteria": [],
          "progressSummary": "",
          "remainingWork": [],
          "acceptedEvidenceRefs": [],
        ]
      ]
    ])
    XCTAssertEqual(detail?.taskStatus, "active")
    XCTAssertEqual(detail?.priority, "high")
    XCTAssertEqual(detail?.assignee, "Greyson")
  }
}

extension NativeWorkspaceTests {
  func testCanonicalTaskStatusSeparatesPlanningFromLiveExecution() {
    XCTAssertEqual(
      ZenBoardBucket.classify(
        requirementState: "open", taskStatus: "planned", runtimeActive: false), .planned)
    XCTAssertEqual(
      ZenBoardBucket.classify(requirementState: "open", taskStatus: "active", runtimeActive: false),
      .active)
    XCTAssertEqual(
      ZenBoardBucket.classify(requirementState: "open", taskStatus: "active", runtimeActive: true),
      .running)
    XCTAssertEqual(
      ZenBoardBucket.classify(
        requirementState: "open", taskStatus: "waiting_for_user", runtimeActive: false),
      .waitingForUser)
    XCTAssertEqual(
      ZenWorkspacePane.editableTaskStatuses(from: nil),
      ["unset", "planned", "active", "waiting_for_user"])
    XCTAssertEqual(
      ZenWorkspacePane.editableTaskStatuses(from: "planned"),
      ["planned", "active", "waiting_for_user"])
    XCTAssertEqual(
      ZenWorkspacePane.editableTaskStatuses(from: "active"), ["active", "waiting_for_user"])
    XCTAssertEqual(
      ZenWorkspacePane.editableTaskStatuses(from: "waiting_for_user"),
      ["waiting_for_user", "planned", "active"])
    XCTAssertEqual(ZenWorkspacePane.editableTaskStatuses(from: "done"), ["done"])
  }
}

extension NativeWorkspaceTests {
  func testAgentToolActivityDurationAndLocalizedDisplay() {
    let started = NativeWorkspace.apiToolProgressEvents(
      [],
      payload: ["name": "execute_command", "phase": "started", "toolCallId": "call-duration"],
      now: "2026-11-25T00:00:00.000Z"
    )
    let completed = NativeWorkspace.apiToolProgressEvents(
      started,
      payload: ["name": "execute_command", "phase": "completed", "toolCallId": "call-duration"],
      now: "2026-11-25T00:00:01.250Z"
    )

    XCTAssertEqual(completed.first?.durationMs ?? -1, 1_250, accuracy: 0.001)
    XCTAssertEqual(completed.first?.durationLabel, "1.3 s")
    XCTAssertEqual(completed.first?.displayTitle, "执行命令")
    XCTAssertEqual(completed.first?.statusLabel, "已完成")
  }

  func testAgentToolActivityCountTracksNewStartsNotOutputUpdates() {
    let start = ["name": "run_command", "phase": "started", "toolCallId": "call-1"]
    let firstEvents = NativeWorkspace.apiToolProgressEvents([], payload: start, now: "start")
    let firstCount = NativeWorkspace.toolActivityCountAfterProgress(
      previousCount: 0, existingEvents: [], payload: start
    )
    let output = ["name": "run_command", "phase": "output", "toolCallId": "call-1"]
    let outputCount = NativeWorkspace.toolActivityCountAfterProgress(
      previousCount: firstCount, existingEvents: firstEvents, payload: output
    )
    let secondStart = ["name": "run_command", "phase": "started", "toolCallId": "call-2"]
    let secondCount = NativeWorkspace.toolActivityCountAfterProgress(
      previousCount: outputCount, existingEvents: firstEvents, payload: secondStart
    )

    XCTAssertEqual(firstCount, 1)
    XCTAssertEqual(outputCount, 1)
    XCTAssertEqual(secondCount, 2)
  }

  func testAgentToolActivityRetentionKeepsActiveCallsAndBoundsHistory() {
    let completed = (0..<50).map { index in
      AgentLiveActivityEvent(
        phase: "tool", label: "read_repository_file", detail: nil,
        status: "completed", startedAt: "start-\(index)", completedAt: "end-\(index)",
        toolCallId: "call-\(index)", eventId: nil
      )
    }
    let running = AgentLiveActivityEvent(
      phase: "tool", label: "execute_command", detail: nil,
      status: "running", startedAt: "running", completedAt: nil,
      toolCallId: "call-running", eventId: nil
    )

    let bounded = NativeWorkspace.boundedActivityEvents(completed + [running])

    XCTAssertEqual(bounded.count, 40)
    XCTAssertEqual(bounded.first?.toolCallId, "call-11")
    XCTAssertTrue(bounded.contains { $0.toolCallId == "call-running" })
  }

  func testAgentLiveActivityEventPersistsEventSequence() throws {
    let event = AgentLiveActivityEvent(
      phase: "tool", label: "run_command", detail: "proc_fixture",
      status: "completed", startedAt: "2026-11-25T12:00:00Z",
      completedAt: "2026-11-25T12:00:01Z", toolCallId: "call-fixture",
      eventSeq: 17
    )
    let data = try JSONEncoder().encode(event)
    let decoded = try JSONDecoder().decode(AgentLiveActivityEvent.self, from: data)
    XCTAssertEqual(decoded.eventSeq, 17)
    XCTAssertEqual(decoded.toolCallId, "call-fixture")
  }

  func testApiToolProgressEventsRejectStaleSequenceAndPreserveGlobalOrder() {
    let second = NativeWorkspace.apiToolProgressEvents(
      [],
      payload: [
        "name": "read_file", "phase": "started", "toolCallId": "call-2",
        "eventSeq": 2,
      ],
      now: "second-start"
    )
    let ordered = NativeWorkspace.apiToolProgressEvents(
      second,
      payload: [
        "name": "git_status", "phase": "started", "toolCallId": "call-1",
        "eventSeq": 1,
      ],
      now: "first-start"
    )
    XCTAssertEqual(ordered.compactMap(\.toolCallId), ["call-1", "call-2"])
    XCTAssertEqual(ordered.compactMap(\.eventSeq), [1, 2])

    let outputFirst = NativeWorkspace.apiToolProgressEvents(
      [],
      payload: [
        "name": "run_command", "phase": "output", "toolCallId": "call-3",
        "eventSeq": 4, "output": "finished command output",
      ],
      now: "output-at"
    )
    let staleStart = NativeWorkspace.apiToolProgressEvents(
      outputFirst,
      payload: [
        "name": "run_command", "phase": "started", "toolCallId": "call-3",
        "eventSeq": 3,
      ],
      now: "late-start"
    )
    XCTAssertEqual(staleStart.first?.status, "output")
    XCTAssertEqual(staleStart.first?.eventSeq, 4)
    XCTAssertEqual(staleStart.first?.output, "finished command output")

    let unsequencedLegacyUpdate = NativeWorkspace.apiToolProgressEvents(
      outputFirst,
      payload: [
        "name": "run_command", "phase": "started", "toolCallId": "call-3",
      ],
      now: "legacy-start"
    )
    XCTAssertEqual(unsequencedLegacyUpdate.first?.status, "output")
    XCTAssertEqual(unsequencedLegacyUpdate.first?.eventSeq, 4)

    let completed = NativeWorkspace.apiToolProgressEvents(
      staleStart,
      payload: [
        "name": "run_command", "phase": "completed", "toolCallId": "call-3",
        "eventSeq": 5,
      ],
      now: "completed-at"
    )
    XCTAssertEqual(completed.first?.status, "completed")
    XCTAssertEqual(completed.first?.eventSeq, 5)

    let duplicate = NativeWorkspace.apiToolProgressEvents(
      completed,
      payload: [
        "name": "run_command", "phase": "failed", "toolCallId": "call-3",
        "eventSeq": 5,
      ],
      now: "duplicate-at"
    )
    XCTAssertEqual(duplicate.first?.status, "completed")
    XCTAssertEqual(duplicate.first?.eventSeq, 5)

    let outOfOrder: [AgentLiveActivityEvent] = (1...41).reversed().map {
      (eventNumber: Int) -> AgentLiveActivityEvent in
      AgentLiveActivityEvent(
        phase: "tool", label: "read_file", detail: nil,
        status: "completed", startedAt: "start-\(eventNumber)", completedAt: "end-\(eventNumber)",
        toolCallId: "retained-\(eventNumber)", eventSeq: eventNumber
      )
    }
    let bounded = NativeWorkspace.boundedActivityEvents(outOfOrder)
    XCTAssertEqual(bounded.count, 40)
    XCTAssertEqual(bounded.first?.eventSeq, 2)
    XCTAssertEqual(bounded.last?.eventSeq, 41)
  }

  func testAgentToolProgressWithoutCallIdDoesNotMergeAmbiguousSameNameCalls() {
    let first = NativeWorkspace.apiToolProgressEvents(
      [],
      payload: ["name": "git_status", "phase": "started"],
      now: "start-1"
    )
    let second = NativeWorkspace.apiToolProgressEvents(
      first,
      payload: ["name": "git_status", "phase": "started"],
      now: "start-2"
    )
    let ambiguous = NativeWorkspace.apiToolProgressEvents(
      second,
      payload: ["name": "git_status", "phase": "completed"],
      now: "finish"
    )

    XCTAssertEqual(ambiguous.count, 3)
    XCTAssertEqual(ambiguous[0].status, "running")
    XCTAssertEqual(ambiguous[1].status, "running")
    XCTAssertEqual(ambiguous[2].status, "unknown")
    XCTAssertNotNil(ambiguous[2].eventId)
  }

  func testAgentToolReceiptFallbackRequiresUniqueUncorrelatedName() {
    let start = "2026-11-25T00:00:00.000Z"
    let end = "2026-11-25T00:00:01.250Z"
    let uniqueEvent = AgentLiveActivityEvent(
      phase: "tool", label: "git_status", detail: nil,
      status: "running", startedAt: start, completedAt: nil,
      toolCallId: nil, eventId: "event-1"
    )
    let uniqueReceipt = AgentLiveActivityEvent(
      phase: "tool", label: "git_status", detail: nil,
      status: "completed", startedAt: start, completedAt: end,
      toolCallId: nil, eventId: "receipt-1"
    )
    let uniqueMerge = NativeWorkspace.mergeActivityReceipts(
      [uniqueEvent], receipts: [uniqueReceipt])
    XCTAssertEqual(uniqueMerge.count, 1)
    XCTAssertEqual(uniqueMerge.first?.status, "completed")
    XCTAssertEqual(uniqueMerge.first?.durationMs ?? -1, 1_250, accuracy: 0.001)

    let ambiguousEvents = [
      uniqueEvent,
      AgentLiveActivityEvent(
        phase: "tool", label: "git_status", detail: nil,
        status: "running", startedAt: start, completedAt: nil,
        toolCallId: nil, eventId: "event-2"
      ),
    ]
    let ambiguousMerge = NativeWorkspace.mergeActivityReceipts(
      ambiguousEvents,
      receipts: [uniqueReceipt]
    )
    XCTAssertEqual(Array(ambiguousMerge.prefix(2)).map(\.status), ["unknown", "unknown"])
    XCTAssertEqual(ambiguousMerge.last?.eventId, "receipt-1")
  }
}

extension NativeWorkspaceTests {
  func testAgentActivitySummaryPrioritizesRunningAndTracksSlowestKnownCall() {
    let events = [
      AgentLiveActivityEvent(
        phase: "tool", label: "read_repository_file", detail: nil,
        status: "completed", startedAt: "2026-11-25T00:00:00.000Z",
        completedAt: "2026-11-25T00:00:00.250Z", toolCallId: "read"
      ),
      AgentLiveActivityEvent(
        phase: "tool", label: "execute_command", detail: nil,
        status: "completed", startedAt: "2026-11-25T00:00:01.000Z",
        completedAt: "2026-11-25T00:00:02.250Z", toolCallId: "command"
      ),
      AgentLiveActivityEvent(
        phase: "tool", label: "process_get", detail: nil,
        status: "unknown", startedAt: "2026-11-25T00:00:03.000Z",
        completedAt: "2026-11-25T00:00:03.400Z", toolCallId: "unknown"
      ),
      AgentLiveActivityEvent(
        phase: "tool", label: "process_wait", detail: nil,
        status: "running", startedAt: "2026-11-25T00:00:04.000Z",
        completedAt: nil, toolCallId: "running"
      ),
    ]

    let summary = NativeWorkspace.activitySummary(events: events, reportedCount: 6)

    XCTAssertEqual(summary.totalCount, 6)
    XCTAssertEqual(summary.retainedCount, 4)
    XCTAssertEqual(summary.runningCount, 1)
    XCTAssertEqual(summary.issueCount, 1)
    XCTAssertEqual(summary.slowestDurationMs ?? -1, 1_250, accuracy: 0.001)
    XCTAssertEqual(summary.compactLabel, "调用 6 · 1 运行中")
    XCTAssertTrue(summary.accessibilityLabel.contains("最慢已知调用 1.3 s"))
    XCTAssertTrue(summary.accessibilityLabel.contains("保留最近 4 条调用记录"))
  }

  func testAgentActivitySummaryFallsBackToIssueSlowestAndExecutionProcessLabels() {
    let issue = AgentLiveActivityEvent(
      phase: "tool", label: "execute_command", detail: nil,
      status: "failed", startedAt: "2026-11-25T00:00:00.000Z",
      completedAt: "2026-11-25T00:00:00.600Z", toolCallId: "failed"
    )
    let issueSummary = NativeWorkspace.activitySummary(events: [issue], reportedCount: 1)
    XCTAssertEqual(issueSummary.compactLabel, "调用 1 · 1 异常")

    let completed = AgentLiveActivityEvent(
      phase: "tool", label: "execute_command", detail: nil,
      status: "completed", startedAt: "2026-11-25T00:00:00.000Z",
      completedAt: "2026-11-25T00:00:00.600Z", toolCallId: "completed"
    )
    let completedSummary = NativeWorkspace.activitySummary(events: [completed], reportedCount: 1)
    XCTAssertEqual(completedSummary.compactLabel, "调用 1 · 最慢 600 ms")

    let narrativeOnly = AgentLiveActivityEvent(
      phase: "message", label: "模型过程说明", detail: "checking",
      status: "completed", startedAt: "2026-11-25T00:00:00.000Z",
      completedAt: "2026-11-25T00:00:00.100Z", toolCallId: nil,
      eventId: "message"
    )
    let narrativeSummary = NativeWorkspace.activitySummary(
      events: [narrativeOnly], reportedCount: nil)
    XCTAssertEqual(narrativeSummary.compactLabel, "执行过程")
    XCTAssertEqual(narrativeSummary.accessibilityLabel, "有执行记录")
  }
}

extension NativeWorkspaceTests {
  func testAgentToolRuntimeTimingBreakdownFormatsKernelAndForwarding() {
    let gatewayEvent = AgentLiveActivityEvent(
      phase: "tool", label: "rh_status", detail: nil,
      status: "completed", startedAt: "2026-11-25T00:00:00.000Z",
      completedAt: "2026-11-25T00:00:00.030Z", toolCallId: "gateway",
      serverDurationMs: 25.5, canonicalDurationMs: 20
    )
    XCTAssertEqual(gatewayEvent.runtimeTimingLabel, "内核 20 ms · 转发 6 ms")

    let directEvent = AgentLiveActivityEvent(
      phase: "tool", label: "execute_command", detail: nil,
      status: "completed", startedAt: "2026-11-25T00:00:00.000Z",
      completedAt: "2026-11-25T00:00:00.020Z", toolCallId: "direct",
      serverDurationMs: 12.5
    )
    XCTAssertEqual(directEvent.runtimeTimingLabel, "内核 13 ms")
  }

  func testAgentToolTimingProjectionSurvivesProgressAndReceiptMerge() {
    let started = NativeWorkspace.apiToolProgressEvents(
      [],
      payload: ["name": "rh_status", "phase": "started", "toolCallId": "timed"],
      now: "2026-11-25T00:00:00.000Z"
    )
    let output = NativeWorkspace.apiToolProgressEvents(
      started,
      payload: [
        "name": "rh_status", "phase": "output", "toolCallId": "timed",
        "serverDurationMs": 18.5, "canonicalDurationMs": 12.0,
      ],
      now: "2026-11-25T00:00:00.020Z"
    )
    let completed = NativeWorkspace.apiToolProgressEvents(
      output,
      payload: ["name": "rh_status", "phase": "completed", "toolCallId": "timed"],
      now: "2026-11-25T00:00:00.025Z"
    )

    XCTAssertEqual(completed.first?.serverDurationMs ?? -1, 18.5, accuracy: 0.001)
    XCTAssertEqual(completed.first?.canonicalDurationMs ?? -1, 12, accuracy: 0.001)

    let receipts = NativeWorkspace.apiActivityEvents([
      [
        "name": "rh_status", "ok": true, "toolCallId": "timed",
        "serverDurationMs": 18.5, "canonicalDurationMs": 12.0,
      ]
    ])
    XCTAssertEqual(receipts?.first?.runtimeTimingLabel, "内核 12 ms · 转发 7 ms")

    let merged = NativeWorkspace.mergeActivityReceipts(completed, receipts: receipts ?? [])
    XCTAssertEqual(merged.first?.serverDurationMs ?? -1, 18.5, accuracy: 0.001)
    XCTAssertEqual(merged.first?.canonicalDurationMs ?? -1, 12, accuracy: 0.001)
    XCTAssertEqual(merged.first?.runtimeTimingLabel, "内核 12 ms · 转发 7 ms")
  }
}

extension NativeWorkspaceTests {
  func testAgentProviderTimingReceiptFormatsFinalTTFTAndMultiRoundDuration() {
    let timing = AgentProviderTiming.fromProviderReceipt([
      "totalRounds": 3,
      "totalDurationMs": 2_450.0,
      "firstTokenReportedRounds": 2,
      "finalRoundTimeToFirstTokenMs": 420.0,
      "finalRoundDurationMs": 1_100.0,
      "slowestTimeToFirstTokenMs": 620.0,
    ])

    XCTAssertEqual(timing?.totalRounds, 3)
    XCTAssertEqual(timing?.finalRoundTimeToFirstTokenMs ?? -1, 420, accuracy: 0.001)
    XCTAssertEqual(timing?.compactLabel, "首 token 420 ms · 3 轮 2.5 s")
    XCTAssertTrue(timing?.accessibilityLabel.contains("最终回复首 token 420 ms") == true)
    XCTAssertTrue(timing?.accessibilityLabel.contains("2 轮报告了可见首 token") == true)
  }

  func testAgentProviderTimingProgressLabelDoesNotCallProviderLatencyThinkingTime() {
    let label = AgentProviderTiming.progressLabel([
      "round": 2,
      "timeToFirstTokenMs": 375.0,
      "roundDurationMs": 1_625.0,
      "firstContentKind": "text",
    ])

    XCTAssertEqual(label, "模型第 2 轮 · 首 token 375 ms · 本轮 1.6 s")
    XCTAssertFalse(label?.contains("思考") == true)
  }

  func testAgentProviderTimingRejectsInvalidAggregateReceipt() {
    XCTAssertNil(
      AgentProviderTiming.fromProviderReceipt([
        "totalRounds": 0,
        "totalDurationMs": 10.0,
        "firstTokenReportedRounds": 0,
      ]))
    XCTAssertNil(
      AgentProviderTiming.fromProviderReceipt([
        "totalRounds": 2,
        "totalDurationMs": 10.0,
        "firstTokenReportedRounds": 3,
      ]))
  }

  func testAgentOnboardingStateAvoidsStartupAndCheckoutFlashes() {
    let startup = AgentOnboardingState.resolve(
      initialRefreshCompleted: false,
      settingsLoading: false,
      checkoutContextLoading: false,
      registeringProject: false,
      registrationError: nil,
      providerReady: false,
      checkoutIsAvailable: false,
      isProjectOnlyConversation: false,
      hasBoundRepo: false,
      hasRegisteredProjects: false
    )
    XCTAssertTrue(startup.isLoading)
    XCTAssertFalse(startup.isReady)

    let registering = AgentOnboardingState.resolve(
      initialRefreshCompleted: true,
      settingsLoading: false,
      checkoutContextLoading: false,
      registeringProject: true,
      registrationError: nil,
      providerReady: true,
      checkoutIsAvailable: false,
      isProjectOnlyConversation: false,
      hasBoundRepo: false,
      hasRegisteredProjects: false
    )
    XCTAssertTrue(registering.isLoading)
    XCTAssertEqual(registering.loadingLabel, "正在添加本地项目并初始化工作区…")

    let checkoutValidating = AgentOnboardingState.resolve(
      initialRefreshCompleted: true,
      settingsLoading: false,
      checkoutContextLoading: true,
      registeringProject: false,
      registrationError: nil,
      providerReady: true,
      checkoutIsAvailable: false,
      isProjectOnlyConversation: false,
      hasBoundRepo: true,
      hasRegisteredProjects: true
    )
    XCTAssertTrue(checkoutValidating.isLoading)
    XCTAssertEqual(checkoutValidating.loadingLabel, "正在验证当前工作区…")

    let needsBoth = AgentOnboardingState.resolve(
      initialRefreshCompleted: true,
      settingsLoading: false,
      checkoutContextLoading: false,
      registeringProject: false,
      registrationError: "目录不是有效的 Git 仓库",
      providerReady: false,
      checkoutIsAvailable: false,
      isProjectOnlyConversation: false,
      hasBoundRepo: false,
      hasRegisteredProjects: false
    )
    XCTAssertFalse(needsBoth.isLoading)
    XCTAssertFalse(needsBoth.isReady)
    XCTAssertEqual(needsBoth.completedStepCount, 0)
    XCTAssertEqual(needsBoth.totalStepCount, 2)
    XCTAssertEqual(needsBoth.registrationError, "目录不是有效的 Git 仓库")

    let ready = AgentOnboardingState.resolve(
      initialRefreshCompleted: true,
      settingsLoading: false,
      checkoutContextLoading: false,
      registeringProject: false,
      registrationError: nil,
      providerReady: true,
      checkoutIsAvailable: true,
      isProjectOnlyConversation: false,
      hasBoundRepo: true,
      hasRegisteredProjects: true
    )
    XCTAssertFalse(ready.isLoading)
    XCTAssertTrue(ready.isReady)
    XCTAssertEqual(ready.completedStepCount, 2)
}

  func testSettingsDraftSyncPolicyPreservesUnsavedDraftAcrossAsyncRefresh() {
    XCTAssertTrue(
      SettingsDraftSyncPolicy.shouldApplyServerSync(
        hasUnsavedDraft: false,
        force: false,
        lastSyncedSignature: nil,
        incomingSignature: "sig-1"
      )
    )
    XCTAssertFalse(
      SettingsDraftSyncPolicy.shouldApplyServerSync(
        hasUnsavedDraft: true,
        force: false,
        lastSyncedSignature: "sig-1",
        incomingSignature: "sig-2"
      )
    )
    XCTAssertTrue(
      SettingsDraftSyncPolicy.shouldApplyServerSync(
        hasUnsavedDraft: true,
        force: true,
        lastSyncedSignature: "sig-1",
        incomingSignature: "sig-2"
      )
    )
    XCTAssertTrue(
      SettingsDraftSyncPolicy.shouldApplyServerSync(
        hasUnsavedDraft: false,
        force: false,
        lastSyncedSignature: "sig-1",
        incomingSignature: "sig-2"
      )
    )
  }

  func testConnectionSetupGuidanceFallsBackWhenSetupSummaryMissing() {
    let statusWithoutSetup = ControllerConnectionDetail(
      configured: true,
      ready: false,
      controller: ConnectionComponentDetail(ready: true, title: "Controller", detail: "ok"),
      tunnel: ConnectionComponentDetail(ready: false, title: "Tunnel", detail: "offline"),
      repairAvailable: false,
      repairLabel: "重新连接",
      setup: nil
    )
    let fallback = ConnectionSetupGuidance.resolve(status: statusWithoutSetup)
    XCTAssertNotNil(fallback)
    XCTAssertEqual(fallback?.isFallback, true)
    XCTAssertTrue(fallback?.summary.contains("远程连接") == true)

    let readyStatus = ControllerConnectionDetail(
      configured: true,
      ready: true,
      controller: ConnectionComponentDetail(ready: true, title: "Controller", detail: "ok"),
      tunnel: ConnectionComponentDetail(ready: true, title: "Tunnel", detail: "ok"),
      repairAvailable: false,
      repairLabel: "重新连接",
      setup: nil
    )
    XCTAssertNil(ConnectionSetupGuidance.resolve(status: readyStatus))
  }

}
