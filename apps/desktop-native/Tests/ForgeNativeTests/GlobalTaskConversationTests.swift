import XCTest

@testable import ForgeNative

final class GlobalTaskConversationTests: XCTestCase {
  func testStandaloneTaskNeverInheritsCurrentProjectOrCheckout() throws {
    let binding = try XCTUnwrap(
      NativeWorkspace.taskConversationBinding(
        requirementId: "req", requirement: ["requirementId": "req", "status": "planned"],
        checkoutId: nil
      ))
    XCTAssertNil(binding.projectId)
    XCTAssertNil(binding.repositoryId)
    XCTAssertNil(binding.checkoutId)
    XCTAssertTrue(binding.matches(ChatThread(requirementId: "req")))
    XCTAssertFalse(
      binding.matches(ChatThread(repoId: "other", checkoutId: "checkout", requirementId: "req")))
    XCTAssertFalse(binding.matches(ChatThread(projectId: "other", requirementId: "req")))
  }

  func testRepositoryTaskNeedsExactCanonicalBinding() throws {
    let detail: [String: Any] = [
      "requirementId": "req", "status": "active", "projectId": "p", "repoId": "r",
    ]
    XCTAssertNil(
      NativeWorkspace.taskConversationBinding(
        requirementId: "other", requirement: detail, checkoutId: "c"))
    XCTAssertNil(
      NativeWorkspace.taskConversationBinding(
        requirementId: "req", requirement: detail, checkoutId: nil))
    let binding = try XCTUnwrap(
      NativeWorkspace.taskConversationBinding(
        requirementId: "req", requirement: detail, checkoutId: "c"
      ))
    XCTAssertTrue(
      binding.matches(
        ChatThread(repoId: "r", checkoutId: "c", projectId: "p", requirementId: "req")))
    XCTAssertFalse(
      binding.matches(
        ChatThread(repoId: "r", checkoutId: "stale", projectId: "p", requirementId: "req")))
    XCTAssertFalse(
      binding.matches(
        ChatThread(
          repoId: "r", checkoutId: "c", projectId: "p", requirementId: "req", planId: "other")))
    XCTAssertFalse(
      binding.matches(
        ChatThread(
          repoId: "r", checkoutId: "c", projectId: "p", requirementId: "req", readOnly: true)))
    var done = detail
    done["status"] = "done"
    XCTAssertNil(
      NativeWorkspace.taskConversationBinding(
        requirementId: "req", requirement: done, checkoutId: "c"))
  }
}
