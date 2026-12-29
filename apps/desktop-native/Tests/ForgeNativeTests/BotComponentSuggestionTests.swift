import ForgeExtensionHost
import XCTest

@testable import ForgeNative

final class BotComponentSuggestionTests: XCTestCase {
  @MainActor
  func testCandidateBlocksDetectsUninstalledStructuredComponentOnly() {
    let text = """
      汇总结果如下：

      ```forge-component
      {"componentId":"expense_summary","payload":{"total":420,"currency":"CNY"}}
      ```

      ```forge-component
      {"componentId":"already_installed","payload":{"total":100}}
      ```

      ```forge-component
      {"componentId":"declarative_json","blocks":[{"type":"text","text":"inline"}]}
      ```

      ```forge-component
      {"componentId":"empty_payload","payload":{}}
      ```
      """

    let candidates = BotComponentSuggestionSection.candidateBlocks(
      in: text,
      resolvedComponentIds: ["already_installed"]
    )
    XCTAssertEqual(candidates.count, 1)
    XCTAssertEqual(candidates.first?.componentId, "expense_summary")
  }

  @MainActor
  func testSyntheticPreviewUsesFormalSDUIRendererWithoutRealData() throws {
    let suggestion = NativePrivateComponentSuggestion(
      kind: "private-component-suggestion",
      origin: .init(messageId: "msg-1", blockIndex: 1),
      componentId: "expense_summary",
      action: "prepare-private-component",
      consentRequired: true,
      syntheticPreview: .init(
        kind: "synthetic",
        fields: [
          .init(title: "Example field", example: "Example value"),
          .init(title: "Example count", example: "3"),
        ]
      )
    )

    let preview = try XCTUnwrap(
      BotComponentSuggestionSection.syntheticPreviewPayload(for: suggestion))
    XCTAssertEqual(preview.payload.componentId, "expense_summary")
    XCTAssertEqual(preview.manifest.renderer, .declarativeJSON)
    XCTAssertTrue(preview.manifest.enabled)

    let document = try XCTUnwrap(
      ForgeSDUIDocument.parse(
        payloadJSON: preview.payload.payloadJSON,
        manifestTemplate: preview.manifest.template
      )
    )
    XCTAssertEqual(document.title, "expense_summary")
    XCTAssertEqual(document.nodes.count, 2)
    XCTAssertEqual(
      document.nodes[0],
      .text(
        L10n.t("botComponentSuggestion.fieldLine", "Example field", "Example value"), style: "body",
        tone: .neutral))
    XCTAssertEqual(
      document.nodes[1],
      .text(
        L10n.t("botComponentSuggestion.fieldLine", "Example count", "3"), style: "body",
        tone: .neutral))
  }

  @MainActor
  func testTurnMayHaveUpdatedExtensionsDetectsExtensionCallsAndComponentBlocks() {
    let saveEvent = AgentLiveActivityEvent(
      phase: "tool", label: "controller.extensions.save_component", detail: nil,
      status: "completed", startedAt: "2026-12-13T06:00:00Z", completedAt: "2026-12-13T06:00:01Z",
      toolCallId: "tc-1"
    )
    let readEvent = AgentLiveActivityEvent(
      phase: "tool", label: "read_repository_file", detail: nil,
      status: "completed", startedAt: "2026-12-13T06:00:00Z", completedAt: "2026-12-13T06:00:01Z",
      toolCallId: "tc-2"
    )
    XCTAssertTrue(
      NativeWorkspace.turnMayHaveUpdatedExtensions(activityEvents: [saveEvent], answer: "已保存")
    )
    XCTAssertTrue(
      NativeWorkspace.turnMayHaveUpdatedExtensions(
        activityEvents: [readEvent],
        answer: "```forge-component\n{\"componentId\":\"demo\",\"payload\":{\"a\":1}}\n```"
      )
    )
    XCTAssertFalse(
      NativeWorkspace.turnMayHaveUpdatedExtensions(activityEvents: [readEvent], answer: "普通回复")
    )
  }

  func testActivityOpenRequestPreservesOriginMessageId() {
    let req = ForgeActivityOpenRequest(itemId: "req-42", sourceMessageId: "msg-99")
    XCTAssertEqual(req.itemId, "req-42")
    XCTAssertEqual(req.sourceMessageId, "msg-99")
  }

  func testMergedDraftPreservesUnsentComposerTextAndAvoidsDuplicates() {
    let prompt = "Confirm creating component `demo`."
    XCTAssertEqual(BotComponentSuggestionSection.mergedDraft(existing: "", prompt: prompt), prompt)
    XCTAssertEqual(
      BotComponentSuggestionSection.mergedDraft(existing: "   \n ", prompt: prompt), prompt)
    XCTAssertEqual(
      BotComponentSuggestionSection.mergedDraft(existing: "Unsent note", prompt: prompt),
      "Unsent note\n\n\(prompt)"
    )
    XCTAssertEqual(
      BotComponentSuggestionSection.mergedDraft(
        existing: "Unsent note\n\n\(prompt)", prompt: prompt),
      "Unsent note\n\n\(prompt)"
    )
  }
}
