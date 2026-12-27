import XCTest
@testable import ForgeNative

final class ProjectAutopilotPolicyStoreTests: XCTestCase {
  private var suiteName: String!
  private var defaults: UserDefaults!

  override func setUp() {
    super.setUp()
    suiteName = "forge.tests.projectAutopilotPolicy.\(UUID().uuidString)"
    defaults = UserDefaults(suiteName: suiteName)!
  }

  override func tearDown() {
    defaults.removePersistentDomain(forName: suiteName)
    defaults = nil
    suiteName = nil
    super.tearDown()
  }

  func testClampedBoundsAndBlankModelNormalization() {
    let raw = ProjectAutopilotPolicy(
      enabled: true,
      defaultModel: "   ",
      maxTurns: 999,
      maxToolCalls: 0,
      maxTotalTokens: 5_000_000,
      minPriority: "unknown"
    )
    let clamped = raw.clamped
    XCTAssertNil(clamped.defaultModel)
    XCTAssertEqual(clamped.maxTurns, 120)
    XCTAssertEqual(clamped.maxToolCalls, 1)
    XCTAssertEqual(clamped.maxTotalTokens, 2_000_000)
    XCTAssertEqual(clamped.minPriority, "all")
  }

  func testPriorityFilterMatchesExpectedLevels() {
    var policy = ProjectAutopilotPolicy(minPriority: "all")
    XCTAssertTrue(policy.matchesPriority(nil))
    XCTAssertTrue(policy.matchesPriority("low"))
    XCTAssertTrue(policy.matchesPriority("normal"))
    XCTAssertTrue(policy.matchesPriority("high"))
    XCTAssertTrue(policy.matchesPriority("urgent"))

    policy.minPriority = "high"
    XCTAssertFalse(policy.matchesPriority("normal"))
    XCTAssertTrue(policy.matchesPriority("high"))
    XCTAssertTrue(policy.matchesPriority("URGENT"))

    policy.minPriority = "urgent"
    XCTAssertFalse(policy.matchesPriority("high"))
    XCTAssertTrue(policy.matchesPriority("urgent"))
  }

  @MainActor
  func testPersistenceEffectiveOverrideAndRemoval() {
    let store = ProjectAutopilotPolicyStore(userDefaults: defaults)
    let projectId = "proj-autopilot-test"
    XCTAssertNil(store.effectiveOverride(for: projectId))

    let disabledPolicy = ProjectAutopilotPolicy(
      enabled: false,
      defaultModel: "deepseek-v4.1-flash",
      maxTurns: 20,
      maxToolCalls: 48,
      maxTotalTokens: 120_000,
      minPriority: "high"
    )
    store.save(disabledPolicy, for: projectId, userDefaults: defaults)
    XCTAssertNil(store.effectiveOverride(for: projectId))
    XCTAssertEqual(store.policy(for: projectId)?.defaultModel, "deepseek-v4.1-flash")

    var enabledPolicy = disabledPolicy
    enabledPolicy.enabled = true
    store.save(enabledPolicy, for: projectId, userDefaults: defaults)

    let reloaded = ProjectAutopilotPolicyStore(userDefaults: defaults)
    let override = reloaded.effectiveOverride(for: projectId)
    XCTAssertNotNil(override)
    XCTAssertEqual(override?.model, "deepseek-v4.1-flash")
    XCTAssertEqual(override?.maxTurns, 20)
    XCTAssertEqual(override?.maxToolCalls, 48)
    XCTAssertEqual(override?.maxTotalTokens, 120_000)
    XCTAssertEqual(override?.checkpointPlanIds, [])

    reloaded.remove(for: projectId, userDefaults: defaults)
    XCTAssertNil(ProjectAutopilotPolicyStore(userDefaults: defaults).policy(for: projectId))
  }

  func testBillingOrAuthErrorClassifierMatches402AndQuotaTokens() {
    XCTAssertTrue(ModelStabilityRouter.isBillingOrAuthError("FORGE_DESKTOP_API_HTTP_402"))
    XCTAssertTrue(ModelStabilityRouter.isBillingOrAuthError("Payment Required"))
    XCTAssertTrue(ModelStabilityRouter.isBillingOrAuthError("insufficient balance on account"))
    XCTAssertTrue(ModelStabilityRouter.isBillingOrAuthError("insufficient_quota"))
    XCTAssertTrue(ModelStabilityRouter.isBillingOrAuthError("quota exceeded"))
    XCTAssertFalse(ModelStabilityRouter.isBillingOrAuthError("429 rate limit exceeded"))
    XCTAssertFalse(ModelStabilityRouter.isRecoverableError("FORGE_DESKTOP_API_HTTP_402"))
    XCTAssertTrue(ModelStabilityRouter.isRecoverableError("429 rate limit exceeded"))
  }

  func testSemanticProjectDecodesOptionalDefaultRequirementPriority() throws {
    let withPriority = #"{"projectId":"p1","displayName":"Forge","status":"active","revision":2,"defaultRequirementPriority":"high"}"#.data(using: .utf8)!
    let decodedWith = try JSONDecoder().decode(ForgeSemanticProject.self, from: withPriority)
    XCTAssertEqual(decodedWith.defaultRequirementPriority, "high")

    let withoutPriority = #"{"projectId":"p2","displayName":"Leafspan","status":"active","revision":1}"#.data(using: .utf8)!
    let decodedWithout = try JSONDecoder().decode(ForgeSemanticProject.self, from: withoutPriority)
    XCTAssertNil(decodedWithout.defaultRequirementPriority)
  }

  func testDismissedProcessIdsSuppressesReinjectionInApiTurnMessages() {
    let staleMsg = ChatMessage(
      role: "assistant",
      text: "Unconfirmed result. Process ID: lightweight:11111111-2222-3333-4444-555555555555.",
      incomplete: true
    )
    var thread = ChatThread(repoId: "repo-1", checkoutId: "chk-1", messages: [staleMsg])
    let before = NativeWorkspace.apiTurnMessages(thread, prompt: "continue", contextPaths: [])
    XCTAssertTrue(before.last?["content"]?.contains("lightweight:11111111-2222-3333-4444-555555555555") == true)

    thread.dismissedProcessIds = ["lightweight:11111111-2222-3333-4444-555555555555"]
    let after = NativeWorkspace.apiTurnMessages(thread, prompt: "continue", contextPaths: [])
    XCTAssertFalse(after.last?["content"]?.contains("lightweight:11111111-2222-3333-4444-555555555555") == true)
  }

  @MainActor
  func testAutopilotPolicyStoreSurfacesCorruptDataAndGuardsOverwrite() {
    let corrupt = Data("{not valid json".utf8)
    defaults.set(corrupt, forKey: ProjectAutopilotPolicyStore.defaultStorageKey)

    let store = ProjectAutopilotPolicyStore(userDefaults: defaults)
    XCTAssertTrue(store.policiesByProjectId.isEmpty)
    XCTAssertNotNil(store.lastPersistenceError)
    XCTAssertThrowsError(try ProjectAutopilotPolicyStore.loadPolicies(from: defaults))

    let candidate = ProjectAutopilotPolicy(enabled: true, defaultModel: "test-model")
    store.save(candidate, for: "proj-guard", userDefaults: defaults)
    XCTAssertNil(store.policy(for: "proj-guard"))
    XCTAssertEqual(defaults.data(forKey: ProjectAutopilotPolicyStore.defaultStorageKey), corrupt)
    XCTAssertTrue(store.lastPersistenceError?.contains("avoid overwriting") == true)
  }

  @MainActor
  func testAutopilotPolicyStoreTreatsMissingKeyAsNilWithoutError() throws {
    XCTAssertNil(try ProjectAutopilotPolicyStore.loadPolicies(from: defaults))
    let store = ProjectAutopilotPolicyStore(userDefaults: defaults)
    XCTAssertNil(store.lastPersistenceError)
    XCTAssertTrue(store.policiesByProjectId.isEmpty)
  }

  @MainActor
  func testRoutingPolicyStoreSurfacesCorruptDataAndGuardsOverwrite() throws {
    XCTAssertNil(try DetaillessRoutingPolicyStore.loadPolicy(from: defaults))

    let corrupt = Data("[broken".utf8)
    defaults.set(corrupt, forKey: DetaillessRoutingPolicyStore.storageKey)

    let store = DetaillessRoutingPolicyStore(defaults: defaults)
    XCTAssertEqual(store.policy, DetaillessRoutingPolicy())
    XCTAssertNotNil(store.lastPersistenceError)
    XCTAssertThrowsError(try DetaillessRoutingPolicyStore.loadPolicy(from: defaults))

    store.policy.selectionMode = .strictPin
    XCTAssertEqual(defaults.data(forKey: DetaillessRoutingPolicyStore.storageKey), corrupt)
    XCTAssertTrue(store.lastPersistenceError?.contains("avoid overwriting") == true)
  }
}
