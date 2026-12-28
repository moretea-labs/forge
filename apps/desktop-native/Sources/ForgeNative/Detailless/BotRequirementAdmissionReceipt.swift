import Foundation
import OSLog

/// Validates data returned by a trusted canonical Requirement mutation, never raw model output.
/// The origin message ID is captured by the caller before dispatch; it is not inferred
/// from the active thread, and this receipt does not authorize or schedule execution.
struct BotRequirementAdmissionReceipt: Equatable, Sendable {
  private static let logger = Logger(
    subsystem: "com.forge.desktop", category: "BotRequirementAdmissionReceipt"
  )

  enum Operation: Equatable, Sendable {
    case createOrReuse
    case revise(expectedRevision: Int)
  }

  enum Outcome: Equatable, Sendable {
    case created, reused, revised
  }

  let originMessageId: String
  let requirementId: String
  let projectId: String
  let revision: Int
  let outcome: Outcome

  private struct BridgeData: Decodable {
    struct Requirement: Decodable {
      let requirementId: String
      let projectId: String
      let revision: Int
    }

    let requirement: Requirement
    let requirementCreated: Bool?
    let admissionDecision: String?
    let expectedRevision: Int?
    let semanticRevision: Int?
  }

  static func validate(
    trustedBridgeData: Data,
    originMessageId: String,
    expectedRequirementId: String,
    expectedProjectId: String,
    operation: Operation
  ) -> Self? {
    guard !originMessageId.isEmpty, !expectedRequirementId.isEmpty, !expectedProjectId.isEmpty,
      trustedBridgeData.count <= 256_000
    else { return nil }
    let data: BridgeData
    do {
      data = try JSONDecoder().decode(BridgeData.self, from: trustedBridgeData)
    } catch {
      logger.error(
        "Failed to decode BotRequirementAdmissionReceipt payload: \(error.localizedDescription, privacy: .public)"
      )
      return nil
    }
    guard
      data.requirement.requirementId == expectedRequirementId,
      data.requirement.projectId == expectedProjectId,
      data.requirement.revision > 0
    else { return nil }

    let outcome: Outcome
    switch operation {
    case .createOrReuse:
      switch (data.admissionDecision, data.requirementCreated) {
      case ("created"?, true?): outcome = .created
      case ("reuse_existing"?, false?): outcome = .reused
      default: return nil
      }
    case .revise(let expectedRevision):
      guard expectedRevision > 0, expectedRevision < Int.max,
        data.admissionDecision == nil, data.requirementCreated == nil,
        data.expectedRevision == expectedRevision,
        data.semanticRevision == expectedRevision + 1,
        data.requirement.revision == data.semanticRevision
      else { return nil }
      outcome = .revised
    }

    return Self(
      originMessageId: originMessageId,
      requirementId: data.requirement.requirementId,
      projectId: data.requirement.projectId,
      revision: data.requirement.revision,
      outcome: outcome
    )
  }
}
