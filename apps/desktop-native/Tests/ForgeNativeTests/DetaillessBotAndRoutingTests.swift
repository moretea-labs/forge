import XCTest

@testable import ForgeNative

final class DetaillessBotAndRoutingTests: XCTestCase {
  func testBotDelegationDoesNotForceProjectOrModelSelection() {
    let draft = DetaillessBotDelegationDraft(
      goal: "检查今天未处理的收件箱交付",
      optionalProjectId: nil,
      optionalOneOffModelId: nil
    )
    XCTAssertTrue(draft.isReadyToSubmit)
    XCTAssertFalse(draft.requiresProjectSelection)
    XCTAssertFalse(draft.requiresModelSelection)
    XCTAssertTrue(draft.survivesClientDisconnect)

    let emptyDraft = DetaillessBotDelegationDraft(
      goal: "   ",
      optionalProjectId: nil,
      optionalOneOffModelId: nil
    )
    XCTAssertFalse(emptyDraft.isReadyToSubmit)
  }

  func testRoutingPolicyEnforces743PrecedenceAndStrictPinVsFallback() {
    XCTAssertEqual(
      DetaillessRoutingPolicy.precedenceOrder,
      ["硬约束", "单次指定", "任务偏好", "项目偏好", "工作类型", "全局偏好", "Auto"]
    )

    let autoPolicy = DetaillessRoutingPolicy()
    let autoResolved = autoPolicy.resolveEffectiveSelection(availableModelIds: ["gpt-5-mini", "claude-sonnet"])
    XCTAssertEqual(autoResolved.modelId, "gpt-5-mini")
    XCTAssertEqual(autoResolved.precedence, "Auto")
    XCTAssertFalse(autoResolved.fellBack)

    var prefPolicy = DetaillessRoutingPolicy(
      selectionMode: .preference,
      optimizeFor: .quality,
      preferredModelId: "unavailable-model",
      fallbackModelId: "claude-sonnet"
    )
    let oneOff = prefPolicy.resolveEffectiveSelection(
      oneOffOverrideModelId: "gpt-5-mini",
      availableModelIds: ["gpt-5-mini", "claude-sonnet"]
    )
    XCTAssertEqual(oneOff.modelId, "gpt-5-mini")
    XCTAssertEqual(oneOff.precedence, "单次指定")

    let fallback = prefPolicy.resolveEffectiveSelection(availableModelIds: ["gpt-5-mini", "claude-sonnet"])
    XCTAssertEqual(fallback.modelId, "claude-sonnet")
    XCTAssertTrue(fallback.fellBack)

    prefPolicy.selectionMode = .strictPin
    let strict = prefPolicy.resolveEffectiveSelection(availableModelIds: ["gpt-5-mini", "claude-sonnet"])
    XCTAssertNil(strict.modelId)
    XCTAssertFalse(strict.fellBack)
  }
}
