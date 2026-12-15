import Foundation
import XCTest

@testable import ForgeNative

final class BotRequirementAdmissionReceiptTests: XCTestCase {
  func testCanonicalCreateAndReuseBindOnlyExplicitOrigin() {
    let created = validate(
      #"{"requirement":{"requirementId":"req-1","projectId":"project-1","revision":1},"requirementCreated":true,"admissionDecision":"created"}"#
    )
    XCTAssertEqual(created?.originMessageId, "message-1")
    XCTAssertEqual(created?.outcome, .created)
    let reused = validate(
      #"{"requirement":{"requirementId":"req-1","projectId":"project-1","revision":4},"requirementCreated":false,"admissionDecision":"reuse_existing"}"#
    )
    XCTAssertEqual(reused?.revision, 4)
    XCTAssertEqual(reused?.outcome, .reused)
  }

  func testBlocksBareRequirementIDWrongScopesAndUnknownOutcome() {
    XCTAssertNil(validate(#"{"requirementId":"req-1"}"#))
    XCTAssertNil(
      validate(
        #"{"requirement":{"requirementId":"req-2","projectId":"project-1","revision":1},"requirementCreated":true,"admissionDecision":"created"}"#
      ))
    XCTAssertNil(
      validate(
        #"{"requirement":{"requirementId":"req-1","projectId":"project-2","revision":1},"requirementCreated":true,"admissionDecision":"created"}"#
      ))
    XCTAssertNil(
      validate(
        #"{"requirement":{"requirementId":"req-1","projectId":"project-1","revision":1},"requirementCreated":false,"admissionDecision":"existing_conflict"}"#
      ))
  }

  func testRevisionRequiresExactNextRevisionOnSameProject() {
    let reply =
      #"{"requirement":{"requirementId":"req-1","projectId":"project-1","revision":3},"expectedRevision":2,"semanticRevision":3}"#
    XCTAssertEqual(validate(reply, .revise(expectedRevision: 2))?.outcome, .revised)
    XCTAssertNil(validate(reply, .revise(expectedRevision: 1)))
    XCTAssertNil(validate(reply))
  }

  private func validate(
    _ value: String, _ operation: BotRequirementAdmissionReceipt.Operation = .createOrReuse
  ) -> BotRequirementAdmissionReceipt? {
    BotRequirementAdmissionReceipt.validate(
      trustedBridgeData: Data(value.utf8),
      originMessageId: "message-1",
      expectedRequirementId: "req-1",
      expectedProjectId: "project-1",
      operation: operation
    )
  }
}
