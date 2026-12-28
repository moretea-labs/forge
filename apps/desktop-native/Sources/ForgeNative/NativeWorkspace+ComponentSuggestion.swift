import ForgeExtensionHost
import Foundation
import OSLog

/// Read-only advice for a finalized message already owned by the selected conversation.
struct NativePrivateComponentSuggestion: Decodable, Equatable, Sendable {
  struct Origin: Decodable, Equatable, Sendable {
    let messageId: String
    let blockIndex: Int
  }

  struct Preview: Decodable, Equatable, Sendable {
    struct Field: Decodable, Equatable, Sendable {
      let title: String
      let example: String
    }
    let kind: String
    let fields: [Field]
  }

  let kind: String
  let origin: Origin
  let componentId: String
  let action: String
  let consentRequired: Bool
  let syntheticPreview: Preview
}

@MainActor
extension NativeWorkspace {
  private nonisolated static let componentSuggestionLogger = Logger(
    subsystem: "com.forge.desktop", category: "ComponentSuggestion"
  )

  static func isExplicitDeclarativePayload(_ props: [String: Any]) -> Bool {
    let sduiKeys: Set<String> = ["blocks", "sections", "nodes", "children", "type", "kind"]
    return !sduiKeys.isDisjoint(with: props.keys)
  }

  func requestPrivateComponentSuggestion(
    threadID: String, messageID: String, blockIndex: Int
  ) async -> NativePrivateComponentSuggestion? {
    guard
      let origin = thread,
      origin.id == threadID,
      let message = origin.messages.first(where: { $0.id == messageID }),
      message.role == "assistant",
      message.incomplete != true
    else { return nil }

    let blocks = ForgeContentBlock.parse(message.text)
    guard
      blocks.indices.contains(blockIndex),
      case .forgeComponent(let block) = blocks[blockIndex],
      block.componentId != "declarative_json",
      extensionHost.resolveActiveComponent(id: block.componentId) == nil,
      let props = try? JSONSerialization.jsonObject(with: Data(block.payloadJSON.utf8))
        as? [String: Any],
      !props.isEmpty,
      !Self.isExplicitDeclarativePayload(props)
    else { return nil }

    // No result fields cross the bridge. The metadata was derived from the original message above.
    let request: [String: Any] = [
      "messageId": message.id,
      "blockIndex": blockIndex,
      "componentId": block.componentId,
      "structuredBlockKind": "forge-component-object",
    ]
    guard
      let result = try? await ForgeBridge.request(
        "ext_catalog", ["componentPreviewRequest": request]),
      let raw = result["componentSuggestion"] as? [String: Any]
    else { return nil }
    let proposal: NativePrivateComponentSuggestion
    do {
      let data = try JSONSerialization.data(withJSONObject: raw)
      proposal = try JSONDecoder().decode(NativePrivateComponentSuggestion.self, from: data)
    } catch {
      Self.componentSuggestionLogger.error(
        "Failed to decode NativePrivateComponentSuggestion: \(error.localizedDescription, privacy: .public)"
      )
      return nil
    }
    guard
      thread?.id == threadID,
      thread?.messages.first(where: { $0.id == messageID })?.text == message.text,
      proposal.kind == "private-component-suggestion",
      proposal.origin.messageId == messageID,
      proposal.origin.blockIndex == blockIndex,
      proposal.componentId == block.componentId,
      proposal.action == "prepare-private-component",
      proposal.consentRequired,
      proposal.syntheticPreview.kind == "synthetic"
    else { return nil }
    return proposal
  }
}
