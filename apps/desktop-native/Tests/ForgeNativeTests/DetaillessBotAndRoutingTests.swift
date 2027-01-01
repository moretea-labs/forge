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
    let expectedAuto = L10n.t("expertise.mode.auto")
    XCTAssertEqual(
      DetaillessRoutingPolicy.precedenceOrder,
      [
        L10n.t("routing.policy.hardConstraint"),
        L10n.t("routing.policy.oneTimeOverride"),
        L10n.t("routing.policy.taskPreference"),
        L10n.t("routing.policy.projectPreference"),
        L10n.t("routing.policy.workType"),
        L10n.t("routing.policy.globalPreference"),
        expectedAuto,
      ]
    )

    let autoPolicy = DetaillessRoutingPolicy()
    let autoResolved = autoPolicy.resolveEffectiveSelection(availableModelIds: ["gpt-5-mini", "claude-sonnet"])
    XCTAssertEqual(autoResolved.modelId, "gpt-5-mini")
    XCTAssertEqual(autoResolved.precedence, expectedAuto)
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

  func testReconcileAfterDeletingModelsClearsDanglingPinsAndPreservesSharedModels() {
    // Strict pin to exclusively deleted model resets pin and returns mode to auto.
    var strictPolicy = DetaillessRoutingPolicy(
      selectionMode: .strictPin,
      optimizeFor: .quality,
      preferredModelId: "deepseek-chat",
      fallbackModelId: "deepseek-reasoner"
    )
    let changedStrict = strictPolicy.reconcileAfterDeletingModels(
      ["deepseek-chat", "deepseek-reasoner"],
      remainingAvailableModelIds: ["gpt-4o"]
    )
    XCTAssertTrue(changedStrict)
    XCTAssertNil(strictPolicy.preferredModelId)
    XCTAssertNil(strictPolicy.fallbackModelId)
    XCTAssertEqual(strictPolicy.selectionMode, .auto)

    // Preference mode preserves shared model still offered by another remaining profile.
    var sharedPolicy = DetaillessRoutingPolicy(
      selectionMode: .preference,
      optimizeFor: .balanced,
      preferredModelId: "gpt-4o",
      fallbackModelId: "deleted-only-model"
    )
    let changedShared = sharedPolicy.reconcileAfterDeletingModels(
      ["gpt-4o", "deleted-only-model"],
      remainingAvailableModelIds: ["gpt-4o", "claude-sonnet-4"]
    )
    XCTAssertTrue(changedShared)
    XCTAssertEqual(sharedPolicy.preferredModelId, "gpt-4o")
    XCTAssertNil(sharedPolicy.fallbackModelId)
    XCTAssertEqual(sharedPolicy.selectionMode, .preference)
  }
}
