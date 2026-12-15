import Combine
import ForgeExtensionHost
import Foundation
import SwiftUI

@MainActor
extension NativeWorkspace {
  @discardableResult
  func refreshExtensionCatalog() async -> Bool? {
    guard !extensionCatalogLoading else { return nil }
    extensionCatalogLoading = true
    defer { extensionCatalogLoading = false }
    do {
      let raw = try await ForgeBridge.request("ext_catalog", [:])
      let data = try JSONSerialization.data(withJSONObject: raw)
      struct CatalogResponse: Decodable {
        let entries: [ForgeExtensionRegistryEntry]?
        let components: [ForgeComponentManifest]?
        let subsystems: [ForgeSubsystemManifest]?
      }
      let decoded = try JSONDecoder().decode(CatalogResponse.self, from: data)
      guard let entries = decoded.entries,
        let components = decoded.components,
        let subsystems = decoded.subsystems
      else { return false }
      extensionHost.applyCatalog(
        entries: entries,
        components: components,
        subsystems: subsystems
      )
      return true
    } catch {
      // Preserve the last catalog but let callers distinguish failure from an empty result.
      return false
    }
  }

  func fetchSubsystemUI(id: String, relativePath: String? = nil) async throws -> String {
    var args: [String: Any] = ["id": id]
    if let relativePath, !relativePath.isEmpty { args["relativePath"] = relativePath }
    let raw = try await ForgeBridge.request("ext_subsystem_ui", args)
    guard let content = raw["content"] as? String else {
      throw ForgeBridgeError.invalidResponse
    }
    return content
  }

  func invokeSubsystemAction(id: String, actionName: String, params: Any?) async throws -> Any? {
    var args: [String: Any] = [
      "id": id,
      "actionName": actionName,
    ]
    if let params {
      args["params"] = params
    }
    return try await ForgeBridge.request("ext_invoke", args)
  }

  func handleExtensionAction(sourceSubsystemID: String? = nil, action: String, payload: Any?) {
    let normalized = action.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let dict = payload as? [String: Any]

    switch normalized {
    case "__forge_ask_bot", "ask_bot":
      let rawPrompt =
        (dict?["prompt"] as? String)
        ?? (payload as? String)
        ?? ""
      let prompt = rawPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !prompt.isEmpty else { return }
      let prefix: String
      if let sourceSubsystemID, !sourceSubsystemID.isEmpty,
        !prompt.localizedCaseInsensitiveContains(sourceSubsystemID)
      {
        prefix = "[子系统 \(sourceSubsystemID)] "
      } else {
        prefix = ""
      }
      draft = "\(prefix)\(prompt)"
      NotificationCenter.default.post(
        name: .forgeNavigateDestination, object: DetaillessDestination.bot)

    case "__forge_open_subsystem", "open_subsystem":
      let targetId =
        ((dict?["id"] as? String) ?? (dict?["subsystemId"] as? String) ?? (payload as? String) ?? "")
        .trimmingCharacters(in: .whitespacesAndNewlines)
      guard !targetId.isEmpty else { return }
      NotificationCenter.default.post(name: .forgeOpenSubsystem, object: targetId)

    case "__forge_emit_decision", "emit_decision":
      let title = ((dict?["title"] as? String) ?? "子系统待确认事项")
        .trimmingCharacters(in: .whitespacesAndNewlines)
      let summary = ((dict?["summary"] as? String) ?? (dict?["body"] as? String) ?? "")
        .trimmingCharacters(in: .whitespacesAndNewlines)
      let sourceLabel = sourceSubsystemID ?? "extension"
      let reqId = "subsystem:\(sourceLabel):\(UUID().uuidString.prefix(8))"
      let detail = UserRequestDetail(
        requestId: reqId,
        kind: "subsystem_decision",
        title: title.isEmpty ? "子系统待确认事项" : title,
        summary: summary.isEmpty ? "来自子系统 \(sourceLabel) 的待确认决策。" : summary,
        actionRequired: "请在下方输入或选择处理决定",
        status: "pending",
        targetRepoId: repoId,
        targetScopeKind: "subsystem",
        updatedAt: ForgeISO8601.nowString()
      )
      userRequests.insert(detail, at: 0)

    default:
      break
    }
  }

  func invokeExtensionHostBridge(
    sourceSubsystemID: String? = nil,
    actionName: String,
    params: Any?
  ) async throws -> Any? {
    if actionName == "__forge_syscall" {
      guard let dict = params as? [String: Any],
        let capability = (dict["capability"] as? String)?
          .trimmingCharacters(in: .whitespacesAndNewlines),
        !capability.isEmpty
      else {
        throw ForgeExtensionDispatchError.invalidPayload("缺少能力标识 capability")
      }
      let subAction = ((dict["action"] as? String) ?? "")
        .trimmingCharacters(in: .whitespacesAndNewlines)
      let syscallParams = dict["params"]

      if let sourceSubsystemID, !sourceSubsystemID.isEmpty,
        let subsystem = extensionHost.subsystemsByID[sourceSubsystemID]
      {
        let allowed = subsystem.permissions?.allowedCapabilities ?? []
        guard allowed.contains(capability) else {
          throw ForgeExtensionDispatchError.extensionDisabled(
            "子系统 \(sourceSubsystemID) 未获授权访问能力：\(capability)"
          )
        }
      }

      switch capability {
      case "bot.ask":
        handleExtensionAction(
          sourceSubsystemID: sourceSubsystemID,
          action: "__forge_ask_bot",
          payload: syscallParams
        )
        return ["ok": true, "capability": capability]

      case "bot.decision":
        handleExtensionAction(
          sourceSubsystemID: sourceSubsystemID,
          action: "__forge_emit_decision",
          payload: syscallParams
        )
        return ["ok": true, "capability": capability]

      case "controller.extensions":
        switch subAction {
        case "catalog":
          return try await ForgeBridge.request("ext_catalog", [:])
        case "query_subsystem", "invoke_subsystem":
          let pDict = syscallParams as? [String: Any] ?? [:]
          let targetId = (pDict["id"] as? String) ?? (pDict["subsystemId"] as? String) ?? ""
          let targetAction = (pDict["actionName"] as? String) ?? (pDict["action"] as? String) ?? ""
          return try await invokeSubsystemAction(
            id: targetId,
            actionName: targetAction,
            params: pDict["params"]
          )
        default:
          throw ForgeExtensionDispatchError.invalidPayload("不支持的扩展系统调用：\(subAction)")
        }

      default:
        return try await ForgeBridge.request(
          "capability_execute",
          [
            "capability_id": capability,
            "action": subAction,
            "arguments": (syscallParams as? [String: Any]) ?? [:],
            "request_id": "ext-syscall-\(UUID().uuidString)",
          ]
        )
      }
    }

    if let sourceSubsystemID, !sourceSubsystemID.isEmpty {
      return try await invokeSubsystemAction(
        id: sourceSubsystemID,
        actionName: actionName,
        params: params
      )
    }

    if let dict = params as? [String: Any],
      let targetSubsystemId = (dict["subsystemId"] as? String)?
        .trimmingCharacters(in: .whitespacesAndNewlines),
      !targetSubsystemId.isEmpty
    {
      return try await invokeSubsystemAction(
        id: targetSubsystemId,
        actionName: actionName,
        params: dict["params"] ?? params
      )
    }

    throw ForgeExtensionDispatchError.invalidPayload("缺少目标子系统 ID")
  }

  func cancel() async {
    if zenRefinementActive { zenRefinementCancelRequested = true }
    guard busy, activeConversationId != nil else { return }
    if knowledgeRecallPending {
      cancelRequestedBeforeTurn = true
      activeKnowledgeRecall?.cancel()
      return
    }
    activeApiTurn?.cancel()
  }

}
